/**
 * Stubs for the two browser globals `sw.ts` touches at import time: `self`
 * (listener registration) and IndexedDB (zip bytes). Import this BEFORE
 * `./sw` — import statements execute in source order, so the globals are in
 * place when the service worker module loads.
 */

export const listeners = new Map<string, (evt: any) => void>();

export const idbData = new Map<string, unknown>();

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
