/**
 * Page-side half of the zip virtual origin: asks the service worker (`sw.ts`) to
 * unpack a picked archive into Cache Storage and returns the URL it serves it from.
 */

import { ReadiumWebError, ReadiumWebErrorCode } from "../errors/ReadiumWebError";
import { createLogger } from "./ReadiumPluginLogger";
import {
  UnpackZipRequest,
  UnpackZipReply,
  newZipId,
  zipCreatedAt,
  zipCacheName,
  ZIP_PATH_SEGMENT,
  SW_FILE_NAME,
} from "./zipVirtual";

const log = createLogger("ZipStore");

/** Registered once; kept so repeat opens don't re-register. */
let _swReady: Promise<void> | undefined;

/** How long to wait for the registered worker to take control of the page. */
const CONTROLLER_TIMEOUT_MS = 10_000;

/** How long the worker gets to unpack an archive before the open fails. */
const UNPACK_TIMEOUT_MS = 60_000;

/** Archives older than this are assumed abandoned by a closed tab. */
const ORPHAN_ZIP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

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
      if (existingScript && !new URL(existingScript).pathname.endsWith(`/${SW_FILE_NAME}`)) {
        throw new ReadiumWebError(
          `Cannot start zip serving: the app already controls this page with the service worker at ${existingScript}. ` +
            `Serve the plugin's readium-zip handler from your own worker, or unregister it, to use openPublicationFromBytes.`,
          ReadiumWebErrorCode.unavailable
        );
      }
      await navigator.serviceWorker.register(scriptUrl);
      // Registered is not enough: the page is only controlled once the worker has activated and
      // claimed it. Not awaiting `ready`: it never settles for a worker that fails to install.
      if (!navigator.serviceWorker.controller) await waitForController();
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

function waitForController(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onChange = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      reject(
        new ReadiumWebError(
          "Cannot start zip serving: the zip service worker did not take control of the page",
          ReadiumWebErrorCode.unavailable
        )
      );
    }, CONTROLLER_TIMEOUT_MS);
    navigator.serviceWorker.addEventListener("controllerchange", onChange, { once: true });
  });
}

/**
 * Has the service worker unpack the archive and returns the virtual base URL it
 * is served at.
 */
export async function registerZip(bytes: Uint8Array, title?: string): Promise<string> {
  await ensureServiceWorker();
  // Best-effort: a failed sweep must not fail the open.
  await sweepOrphanZips().catch((err) => log.warn("zip sweep failed", err));
  const controller = navigator.serviceWorker.controller;
  if (!controller) {
    _swReady = undefined; // The worker was unregistered since: register again on the next open.
    throw new ReadiumWebError("Cannot start zip serving: no service worker controls the page", ReadiumWebErrorCode.unavailable);
  }
  const id = newZipId();
  const base = new URL(`${ZIP_PATH_SEGMENT}/${id}/`, document.baseURI).href;
  const reply = await requestUnpack(controller, { type: "unpack-zip", id, base, bytes, title });
  if (!reply.ok) throw new ReadiumWebError(reply.message, reply.code);
  return base;
}

function requestUnpack(worker: ServiceWorker, request: UnpackZipRequest): Promise<UnpackZipReply> {
  return new Promise<UnpackZipReply>((resolve) => {
    let failed = false;
    const fail = (message: string) => {
      failed = true;
      void releaseZip(request.id);
      resolve({ ok: false, code: ReadiumWebErrorCode.unavailable, message });
    };
    // A worker the browser kills mid-unpack (out of memory on a huge archive) never replies.
    const timer = setTimeout(
      () => fail("The zip service worker did not answer; the archive may be too large to unpack"),
      UNPACK_TIMEOUT_MS
    );
    const channel = new MessageChannel();
    channel.port1.onmessage = (evt) => {
      clearTimeout(timer);
      // A reply after the timeout means the worker stored the archive for an open that already failed.
      if (failed) void releaseZip(request.id);
      else resolve(evt.data as UnpackZipReply);
    };
    try {
      // Only the port is transferred: transferring the buffer would detach the caller's bytes.
      worker.postMessage(request, [channel.port2]);
    } catch (err) {
      clearTimeout(timer);
      fail(`Could not send the archive to the zip service worker: ${err}`);
    }
  });
}

/** A tab closed while a book is open never runs the close, so its archive is left behind. */
export async function sweepOrphanZips(): Promise<void> {
  const cutoff = Date.now() - ORPHAN_ZIP_MAX_AGE_MS;
  for (const cacheName of await caches.keys()) {
    if (!cacheName.startsWith(`${ZIP_PATH_SEGMENT}/`)) continue;
    const createdAt = zipCreatedAt(cacheName.slice(ZIP_PATH_SEGMENT.length + 1));
    if (Number.isNaN(createdAt) || createdAt < cutoff) await caches.delete(cacheName);
  }
}

/** Extracts the zip id from a virtual base URL, or undefined for served URLs. */
export function zipIdFromVirtualUrl(url: string): string | undefined {
  const match = url.match(new RegExp(`/${ZIP_PATH_SEGMENT}/([^/]+)/`));
  return match ? match[1] : undefined;
}

/** Deletes the archive's unpacked cache. Never throws: a leftover is swept later. */
export async function releaseZip(id: string): Promise<void> {
  try {
    await caches.delete(zipCacheName(id));
  } catch (err) {
    log.warn("Failed to release zip", id, err);
  }
}
