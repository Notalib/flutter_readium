import type { UnpackZipReply, UnpackZipRequest } from "../utils/zipVirtual";
import { newZipId, zipCacheName } from "../utils/zipVirtual";

type ZipStore = typeof import("../utils/zipStore");

const BASE_URI = "https://app.example/base/";

interface FakeEnv {
  serviceWorker: {
    controller: { postMessage: jest.Mock } | null;
    getRegistration: jest.Mock;
    register: jest.Mock;
    ready: Promise<unknown>;
    addEventListener: jest.Mock;
    removeEventListener: jest.Mock;
  };
  /** Page-side listeners the store registered, by event type. */
  swListeners: Map<string, Set<() => void>>;
  cacheNames: Set<string>;
  /** Every unpack request the store posted, with its transfer list. */
  posted: { message: UnpackZipRequest; transfer: unknown[] }[];
  reply: { current: UnpackZipReply };
}

interface Options {
  supported?: boolean;
  secure?: boolean;
  registrationScript?: string;
  hasController?: boolean;
}

const saved = new Map<string, PropertyDescriptor | undefined>();

function setGlobal(name: string, value: unknown): void {
  if (!saved.has(name)) saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

/** Installs the browser globals zipStore reads and returns handles to inspect them. */
function installBrowser(options: Options = {}): FakeEnv {
  const { supported = true, secure = true, registrationScript, hasController = true } = options;
  const swListeners = new Map<string, Set<() => void>>();
  const posted: FakeEnv["posted"] = [];
  const reply = { current: { ok: true } as UnpackZipReply };
  const channels: { port1: { onmessage: ((evt: { data: unknown }) => void) | null }; port2: object }[] = [];

  class FakeMessageChannel {
    port1: { onmessage: ((evt: { data: unknown }) => void) | null } = { onmessage: null };
    port2 = { peer: this.port1 };
    constructor() {
      channels.push(this);
    }
  }

  const controller = {
    postMessage: jest.fn((message: UnpackZipRequest, transfer: unknown[]) => {
      posted.push({ message, transfer });
      const channel = channels.find((c) => c.port2 === transfer[0])!;
      void Promise.resolve().then(() => channel.port1.onmessage?.({ data: reply.current }));
    }),
  };

  const serviceWorker: FakeEnv["serviceWorker"] = {
    controller: hasController ? controller : null,
    getRegistration: jest.fn(async () =>
      registrationScript ? { active: { scriptURL: registrationScript } } : undefined
    ),
    register: jest.fn(async () => ({})),
    ready: Promise.resolve({}),
    addEventListener: jest.fn((type: string, listener: () => void) => {
      if (!swListeners.has(type)) swListeners.set(type, new Set());
      swListeners.get(type)!.add(listener);
    }),
    removeEventListener: jest.fn((type: string, listener: () => void) => swListeners.get(type)?.delete(listener)),
  };
  // Handed out later by tests that start without a controller.
  (serviceWorker as any)._controller = controller;

  const cacheNames = new Set<string>();
  setGlobal("navigator", supported ? { serviceWorker } : {});
  setGlobal("window", { isSecureContext: secure });
  setGlobal("document", { baseURI: BASE_URI });
  setGlobal("MessageChannel", FakeMessageChannel);
  setGlobal("caches", {
    keys: async () => [...cacheNames],
    delete: async (name: string) => cacheNames.delete(name),
  });
  return { serviceWorker, swListeners, cacheNames, posted, reply };
}

/** A fresh module instance: `_swReady` is module state, so each test needs its own. */
function loadStore(): ZipStore {
  let store!: ZipStore;
  jest.isolateModules(() => {
    store = require("../utils/zipStore");
  });
  return store;
}

const rejection = async (promise: Promise<unknown>) => promise.then(() => undefined, (err) => err);

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as any)[name];
  }
  saved.clear();
});

describe("zipIdFromVirtualUrl", () => {
  it("extracts the id from a virtual URL", () => {
    const { zipIdFromVirtualUrl } = loadStore();
    expect(zipIdFromVirtualUrl("https://app/base/readium-zip/abc-123/manifest.json")).toBe("abc-123");
  });

  it("returns undefined for served URLs", () => {
    const { zipIdFromVirtualUrl } = loadStore();
    expect(zipIdFromVirtualUrl("https://app/books/dir/manifest.json")).toBeUndefined();
  });
});

describe("registerZip service worker policy", () => {
  it("is unavailable without service worker support", async () => {
    installBrowser({ supported: false });
    const err = await rejection(loadStore().registerZip(new Uint8Array(1)));
    expect(err).toMatchObject({ code: "Unavailable" });
  });

  it("is unavailable on an insecure origin", async () => {
    installBrowser({ secure: false });
    const err = await rejection(loadStore().registerZip(new Uint8Array(1)));
    expect(err).toMatchObject({ code: "Unavailable" });
  });

  it("refuses to replace a foreign service worker", async () => {
    const env = installBrowser({ registrationScript: "https://app.example/base/app_sw.js" });
    const err = await rejection(loadStore().registerZip(new Uint8Array(1)));
    expect(err).toMatchObject({ code: "Unavailable" });
    expect(err.message).toContain("app_sw.js");
    expect(env.serviceWorker.register).not.toHaveBeenCalled();
  });

  it("accepts its own already-registered worker", async () => {
    const env = installBrowser({ registrationScript: `${BASE_URI}readiumZipServiceWorker.js` });
    await expect(loadStore().registerZip(new Uint8Array(1))).resolves.toContain("/readium-zip/");
    expect(env.serviceWorker.register).toHaveBeenCalledWith(`${BASE_URI}readiumZipServiceWorker.js`);
  });

  it("waits for the worker to control the page before posting", async () => {
    const env = installBrowser({ hasController: false });
    const pending = loadStore().registerZip(new Uint8Array(1));
    await new Promise((resolve) => setImmediate(resolve));
    expect(env.posted).toHaveLength(0);
    expect(env.swListeners.get("controllerchange")?.size).toBe(1);

    env.serviceWorker.controller = (env.serviceWorker as any)._controller;
    env.swListeners.get("controllerchange")!.forEach((listener) => listener());
    await expect(pending).resolves.toContain("/readium-zip/");
    expect(env.posted).toHaveLength(1);
  });

  it("times out when the worker never takes control, and a later call retries", async () => {
    jest.useFakeTimers();
    const env = installBrowser({ hasController: false });
    const store = loadStore();

    const first = rejection(store.registerZip(new Uint8Array(1)));
    for (let i = 0; i < 20; i++) await Promise.resolve(); // Let registration reach the controller wait.
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(10_000);
    const err = await first;
    expect(err).toMatchObject({ code: "Unavailable" });
    expect(err.message).toContain("did not take control");
    expect(env.swListeners.get("controllerchange")?.size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);

    env.serviceWorker.controller = (env.serviceWorker as any)._controller;
    await expect(store.registerZip(new Uint8Array(1))).resolves.toContain("/readium-zip/");
    expect(env.serviceWorker.register).toHaveBeenCalledTimes(2);
  });
});

describe("registerZip unpacking", () => {
  it("resolves with the virtual base URL once the worker unpacked the archive", async () => {
    const env = installBrowser();
    const bytes = new Uint8Array([1, 2, 3]);
    const base = await loadStore().registerZip(bytes, "My Book");

    expect(base).toMatch(new RegExp(`^${BASE_URI}readium-zip/[0-9a-z]+-[0-9a-f-]{36}/$`));
    const { message } = env.posted[0];
    expect(message).toMatchObject({ type: "unpack-zip", base, title: "My Book" });
    expect(base).toContain(`/${message.id}/`);
    expect(message.bytes).toBe(bytes);
  });

  it("rejects with the worker's code and message on failure", async () => {
    const env = installBrowser();
    env.reply.current = { ok: false, code: "FormatNotSupported", message: "Zip archive is empty" };
    const err = await rejection(loadStore().registerZip(new Uint8Array(1)));
    expect(err).toMatchObject({ code: "FormatNotSupported", message: "Zip archive is empty" });
  });

  it("transfers only the port, so the caller's bytes stay usable", async () => {
    const env = installBrowser();
    const bytes = new Uint8Array([1, 2, 3]);
    await loadStore().registerZip(bytes);
    expect(env.posted[0].transfer).toHaveLength(1);
    expect(env.posted[0].transfer[0]).not.toBe(bytes.buffer);
    expect(bytes.byteLength).toBe(3);
  });

  it("fails with Unavailable and deletes the cache when the worker never answers", async () => {
    jest.useFakeTimers();
    const env = installBrowser();
    env.serviceWorker.controller!.postMessage.mockImplementation((message: UnpackZipRequest) => {
      env.cacheNames.add(zipCacheName(message.id)); // The worker got as far as creating the cache.
    });
    const pending = rejection(loadStore().registerZip(new Uint8Array(1)));
    for (let i = 0; i < 20; i++) await Promise.resolve(); // Let the open reach the unpack wait.
    await jest.advanceTimersByTimeAsync(60_000);
    const err = await pending;
    expect(err).toMatchObject({ code: "Unavailable" });
    expect(err.message).toContain("did not answer");
    expect(env.cacheNames.size).toBe(0);
  });

  it("deletes the archive again when the worker answers after the timeout", async () => {
    jest.useFakeTimers();
    const env = installBrowser();
    let lateReply!: () => void;
    env.serviceWorker.controller!.postMessage.mockImplementation((message: UnpackZipRequest, transfer: any[]) => {
      lateReply = () => {
        env.cacheNames.add(zipCacheName(message.id)); // The worker finished storing it after all.
        transfer[0].peer.onmessage({ data: { ok: true } });
      };
    });
    const pending = rejection(loadStore().registerZip(new Uint8Array(1)));
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await jest.advanceTimersByTimeAsync(60_000);
    expect(await pending).toMatchObject({ code: "Unavailable" });

    lateReply();
    await jest.advanceTimersByTimeAsync(0);
    expect(env.cacheNames.size).toBe(0);
  });

  it("does not wait on a worker that never becomes ready", async () => {
    const env = installBrowser();
    env.serviceWorker.ready = new Promise(() => {});
    await expect(loadStore().registerZip(new Uint8Array(1))).resolves.toContain("/readium-zip/");
  });

  it("fails with Unavailable when the archive cannot be sent to the worker", async () => {
    const env = installBrowser();
    env.serviceWorker.controller!.postMessage.mockImplementation(() => {
      throw new Error("DataCloneError");
    });
    const err = await rejection(loadStore().registerZip(new Uint8Array(1)));
    expect(err).toMatchObject({ code: "Unavailable" });
    expect(err.message).toContain("DataCloneError");
  });

  it("registers again after the worker stopped controlling the page", async () => {
    const env = installBrowser();
    const store = loadStore();
    await store.registerZip(new Uint8Array(1));
    const controller = env.serviceWorker.controller;
    env.serviceWorker.controller = null;
    env.serviceWorker.addEventListener.mockImplementation((_type: string, listener: () => void) => listener());
    expect(await rejection(store.registerZip(new Uint8Array(1)))).toMatchObject({ code: "Unavailable" });

    env.serviceWorker.controller = controller;
    await expect(store.registerZip(new Uint8Array(1))).resolves.toContain("/readium-zip/");
    expect(env.serviceWorker.register).toHaveBeenCalledTimes(2);
  });

  it("still opens when the orphan sweep fails", async () => {
    installBrowser();
    jest.spyOn(console, "warn").mockImplementation(() => {});
    (globalThis as any).caches.keys = async () => {
      throw new Error("denied");
    };
    await expect(loadStore().registerZip(new Uint8Array(1))).resolves.toContain("/readium-zip/");
  });
});

describe("sweepOrphanZips", () => {
  it("deletes old and malformed archives and keeps fresh ones", async () => {
    const env = installBrowser();
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000).toString(36);
    const old = `${eightDaysAgo}-old`;
    const fresh = newZipId();
    for (const id of [old, fresh, "malformed"]) env.cacheNames.add(zipCacheName(id));
    env.cacheNames.add("someone-elses-cache");

    await loadStore().sweepOrphanZips();

    expect([...env.cacheNames].sort()).toEqual([zipCacheName(fresh), "someone-elses-cache"].sort());
  });
});

describe("releaseZip", () => {
  it("deletes the archive's cache", async () => {
    const env = installBrowser();
    env.cacheNames.add(zipCacheName("abc-1"));
    env.cacheNames.add(zipCacheName("abc-2"));
    await loadStore().releaseZip("abc-1");
    expect([...env.cacheNames]).toEqual([zipCacheName("abc-2")]);
  });

  it("never throws", async () => {
    installBrowser();
    jest.spyOn(console, "warn").mockImplementation(() => {});
    (globalThis as any).caches.delete = async () => {
      throw new Error("denied");
    };
    await expect(loadStore().releaseZip("abc-1")).resolves.toBeUndefined();
  });
});
