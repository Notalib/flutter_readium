/**
 * Page-side half of the zip virtual origin: stores picked archive bytes in
 * IndexedDB and hands out the URL the service worker (`sw.ts`) serves them from.
 */

import { ReadiumWebError, ReadiumWebErrorCode } from "../errors/ReadiumWebError";
import { createLogger } from "./ReadiumPluginLogger";
import {
  putZipBytes,
  deleteZipBytes,
  sweepOldZips,
  getZipRecord,
  zipCacheName,
  ZIP_PATH_SEGMENT,
  SW_FILE_NAME,
} from "./zipVirtual";

const log = createLogger("ZipStore");

/** Registered once; kept so repeat opens don't re-register. */
let _swReady: Promise<void> | undefined;

/**
 * Registers the service worker that serves zip publications. The consumer
 * must serve `readiumZipServiceWorker.js` at the app's base directory (see
 * docs/getting-started); without it, byte-based opens fail with a clear error.
 */
async function ensureServiceWorker(): Promise<void> {
  if (!_swReady) {
    _swReady = (async () => {
      if (!("serviceWorker" in navigator) || !window.isSecureContext) {
        throw new ReadiumWebError(
          "Opening zipped publications requires a service worker on a secure origin",
          ReadiumWebErrorCode.unavailable
        );
      }
      const scriptUrl = new URL(SW_FILE_NAME, document.baseURI).href;
      // The worker intercepts the page's own manifest/resource fetches, so it
      // must control the page: scope is the site root. That also means it
      // would replace an app's existing service worker — refuse instead.
      const existing = await navigator.serviceWorker.getRegistration();
      const existingScript = existing
        ? (existing.active?.scriptURL ?? existing.installing?.scriptURL ?? existing.waiting?.scriptURL)
        : undefined;
      if (existingScript && !existingScript.endsWith(`/${SW_FILE_NAME}`)) {
        throw new ReadiumWebError(
          `Cannot start zip serving: the app already controls this page with the service worker at ${existingScript}. ` +
            `Serve the plugin's readium-zip handler from your own worker, or unregister it, to use openPublicationFromBytes.`,
          ReadiumWebErrorCode.unavailable
        );
      }
      await navigator.serviceWorker.register(scriptUrl);
      // Active is not enough: after clients.claim() the page becomes
      // controlled asynchronously, and a fetch fired right after `ready`
      // still goes to the network. Wait for the controller to appear.
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolve) => {
          navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true });
        });
      }
    })().catch((err) => {
      _swReady = undefined;
      if (err instanceof ReadiumWebError) throw err;
      throw new ReadiumWebError(
        `Failed to register ${SW_FILE_NAME} from ${new URL(SW_FILE_NAME, document.baseURI).href}: ` +
          `${err instanceof Error ? err.message : err}. Serve the plugin's service worker file in the app's base directory.`,
        ReadiumWebErrorCode.unavailable
      );
    });
  }
  await _swReady;
}

/**
 * Stores archive bytes and returns the virtual base URL the service worker
 * serves them at. The worker is confirmed first, so a failed registration
 * leaves no orphan archive behind.
 */
export async function registerZip(bytes: Uint8Array, title?: string): Promise<string> {
  await ensureServiceWorker();
  // Reclaim abandoned archives before writing, so a full IndexedDB quota does
  // not block new picks. Best-effort: a failed sweep must not fail the open.
  await sweepOldZips(ORPHAN_ZIP_MAX_AGE_MS).catch((err) => log.warn("zip sweep failed", err));
  const id = crypto.randomUUID();
  await putZipBytes(id, bytes, title);
  // Reclaim disposable caches after the write, so the new pick (ts = now)
  // always survives the cap. Best-effort: a failed sweep must not fail the open.
  await sweepZipCaches().catch((err) => log.warn("zip cache sweep failed", err));
  return new URL(`${ZIP_PATH_SEGMENT}/${id}/`, document.baseURI).href;
}

/** Unpacked archives to keep on disk; older ones re-unpack from IndexedDB if reopened. */
const ZIP_CACHE_MAX = 3;

/**
 * Zip caches are disposable copies of IndexedDB records: drop caches whose
 * bytes are gone, then keep only the newest `ZIP_CACHE_MAX` by record ts.
 * Deleting one costs a re-unpack on the next fetch, never data.
 */
export async function sweepZipCaches(): Promise<void> {
  const cacheNames = (await caches.keys()).filter((cacheName) => cacheName.startsWith(`${ZIP_PATH_SEGMENT}/`));
  const alive: { id: string; ts: number }[] = [];
  for (const cacheName of cacheNames) {
    const id = cacheName.slice(ZIP_PATH_SEGMENT.length + 1);
    const record = await getZipRecord(id);
    if (record) {
      alive.push({ id, ts: record.ts });
    } else {
      await caches.delete(cacheName);
    }
  }
  alive.sort((a, b) => b.ts - a.ts);
  for (const stale of alive.slice(ZIP_CACHE_MAX)) await caches.delete(zipCacheName(stale.id));
}

/** Archives untouched for this long are assumed abandoned by a closed tab. */
const ORPHAN_ZIP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Extracts the zip id from a virtual base URL, or undefined for served URLs. */
export function zipIdFromVirtualUrl(url: string): string | undefined {
  const match = url.match(new RegExp(`/${ZIP_PATH_SEGMENT}/([^/]+)/`));
  return match ? match[1] : undefined;
}

/** Drops the archive's bytes and its unpacked cache, and tells the service worker to do the same. */
export async function revokeZip(id: string): Promise<void> {
  try {
    await deleteZipBytes(id);
    await caches.delete(zipCacheName(id));
    navigator.serviceWorker?.controller?.postMessage({ type: "revoke-zip", id });
  } catch (err) {
    log.warn("Failed to revoke zip", id, err);
  }
}
