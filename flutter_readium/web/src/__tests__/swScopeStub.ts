/**
 * Stubs for the browser globals `sw.ts` and `zipStore.ts` touch: `self`
 * (listener registration), IndexedDB (zip bytes) and Cache Storage (unpacked
 * entries). Import this BEFORE the module under test — import statements
 * execute in source order, so the globals are in place when it loads.
 */

export const listeners = new Map<string, (evt: any) => void>();

export const idbData = new Map<string, unknown>();

/** Cache Storage stub: name → URL key → Response. */
export const cachesStore = new Map<string, Map<string, Response>>();

/** Every cache.put target, so tests can count how often an archive was unpacked. */
export const cachePuts: string[] = [];

class FakeCache {
  constructor(private readonly entries: Map<string, Response>) {}

  private urlOf(request: Request | string | URL): URL {
    if (typeof request === "string") return new URL(request);
    if (request instanceof URL) return new URL(request.href);
    return new URL(request.url);
  }

  async match(request: Request | string | URL, options?: { ignoreSearch?: boolean }): Promise<Response | undefined> {
    const url = this.urlOf(request);
    if (options?.ignoreSearch) url.search = "";
    // Cache matching follows HTTP semantics: a HEAD request matches a stored GET.
    const method = typeof request === "string" || request instanceof URL ? "GET" : request.method === "HEAD" ? "GET" : request.method;
    return this.entries.get(`${method} ${url.href}`)?.clone();
  }

  async put(request: Request | string | URL, response: Response): Promise<void> {
    const url = this.urlOf(request);
    cachePuts.push(url.href);
    this.entries.set(`GET ${url.href}`, response.clone());
  }

  async delete(request: Request | string | URL): Promise<boolean> {
    return this.entries.delete(`GET ${this.urlOf(request).href}`);
  }
}

(globalThis as any).caches = {
  async open(name: string): Promise<FakeCache> {
    return new FakeCache(cachesStore.get(name) ?? cachesStore.set(name, new Map()).get(name)!);
  },
  async keys(): Promise<string[]> {
    return [...cachesStore.keys()];
  },
  async delete(name: string): Promise<boolean> {
    return cachesStore.delete(name);
  },
};

function fakeIdbRequest<T>(result: T) {
  const request: any = { result, onsuccess: null, onerror: null };
  setTimeout(() => request.onsuccess?.(), 0);
  return request;
}

function fakeTransaction() {
  const tx: any = { oncomplete: null, onabort: null, onerror: null };
  // Real IndexedDB fires oncomplete only after every request's onsuccess.
  // Node rounds 0ms and 1ms timers to the same threshold and fires them in
  // insertion order, so the delay must exceed the request stubs' 0ms by more
  // than 1ms.
  setTimeout(() => tx.oncomplete?.(), 5);
  return tx;
}

(globalThis as any).self = {
  skipWaiting: () => Promise.resolve(),
  clients: { claim: () => Promise.resolve() },
  addEventListener: (type: string, listener: (evt: any) => void) => listeners.set(type, listener),
};

// Range/206 answers are the browser Cache API's job (spec range-match
// algorithm); the stub serves whole entries, so range behavior is verified
// in the browser E2E run, not here.

(globalThis as any).indexedDB = {
  open: () => {
    const request: any = { onupgradeneeded: null, onsuccess: null, onerror: null };
    setTimeout(() => {
      request.result = {
        objectStore: () => ({}),
        transaction: () =>
          Object.assign(fakeTransaction(), {
            objectStore: () => ({
              get: (id: string) => fakeIdbRequest(idbData.get(id)),
              put: (value: unknown, id: string) => {
                idbData.set(id, value);
                return fakeIdbRequest(undefined);
              },
              delete: (id: string) => {
                idbData.delete(id);
                return fakeIdbRequest(undefined);
              },
              openCursor: () => {
                const request: any = { result: null, onsuccess: null, onerror: null };
                const keys = [...idbData.keys()];
                let index = 0;
                const advance = () => {
                  if (index >= keys.length) {
                    request.result = null;
                  } else {
                    const key = keys[index];
                    request.result = {
                      key,
                      value: idbData.get(key),
                      delete: () => idbData.delete(key),
                      continue: () => {
                        index += 1;
                        advance();
                      },
                    };
                  }
                  request.onsuccess?.();
                };
                setTimeout(advance, 0);
                return request;
              },
            }),
          }),
        close: () => {},
      };
      request.onsuccess?.();
    }, 0);
    return request;
  },
};
