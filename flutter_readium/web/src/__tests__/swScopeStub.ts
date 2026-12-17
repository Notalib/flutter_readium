/**
 * Stubs for the browser globals `sw.ts` touches: `self` (listener registration)
 * and Cache Storage (unpacked entries). Import this BEFORE the module under test —
 * import statements execute in source order, so the globals are in place when it loads.
 */

export const listeners = new Map<string, (evt: any) => void>();

/** Cache Storage stub: name → URL key → Response. */
export const cachesStore = new Map<string, Map<string, Response>>();

/** Every cache.put target, so tests can count how many entries were unpacked. */
export const cachePuts: string[] = [];

/** While set, every cache.put rejects, like a full browser quota. */
export const cacheFaults = { failPuts: false };

class FakeCache {
  constructor(private readonly entries: Map<string, Response>) {}

  private urlOf(request: Request | string | URL): URL {
    if (typeof request === "string") return new URL(request);
    if (request instanceof URL) return new URL(request.href);
    return new URL(request.url);
  }

  async match(
    request: Request | string | URL,
    options?: { ignoreSearch?: boolean; ignoreMethod?: boolean }
  ): Promise<Response | undefined> {
    const url = this.urlOf(request);
    if (options?.ignoreSearch) url.search = "";
    // Chrome-checked semantics: a stored GET only answers GET, unless the caller
    // passes ignoreMethod (HEAD would otherwise miss). Range headers are ignored,
    // so the caller gets the whole entry and slices it itself.
    const method = typeof request === "string" || request instanceof URL ? "GET" : request.method;
    if (method !== "GET" && !options?.ignoreMethod) return undefined;
    return this.entries.get(`GET ${url.href}`)?.clone();
  }

  async put(request: Request | string | URL, response: Response): Promise<void> {
    if (cacheFaults.failPuts) throw new Error("QuotaExceededError");
    const url = this.urlOf(request);
    cachePuts.push(url.href);
    this.entries.set(`GET ${url.href}`, response.clone());
  }

  async keys(): Promise<{ url: string }[]> {
    return [...this.entries.keys()].map((key) => ({ url: key.slice("GET ".length) }));
  }

  async delete(request: Request | string | URL): Promise<boolean> {
    return this.entries.delete(`GET ${this.urlOf(request).href}`);
  }
}

(globalThis as any).caches = {
  async open(name: string): Promise<FakeCache> {
    return new FakeCache(cachesStore.get(name) ?? cachesStore.set(name, new Map()).get(name)!);
  },
  async match(request: Request, options: { cacheName: string; ignoreSearch?: boolean; ignoreMethod?: boolean }) {
    const entries = cachesStore.get(options.cacheName);
    return entries ? new FakeCache(entries).match(request, options) : undefined;
  },
  async has(name: string): Promise<boolean> {
    return cachesStore.has(name);
  },
  async keys(): Promise<string[]> {
    return [...cachesStore.keys()];
  },
  async delete(name: string): Promise<boolean> {
    return cachesStore.delete(name);
  },
};

(globalThis as any).self = {
  skipWaiting: () => Promise.resolve(),
  clients: { claim: () => Promise.resolve() },
  addEventListener: (type: string, listener: (evt: any) => void) => listeners.set(type, listener),
};

(globalThis as any).location = { origin: "https://app.example" };

// The stub hands back whole entries like Chrome's Cache API does; the worker's
// own Range/206 slicing is what sw.test.ts asserts on top of it.
