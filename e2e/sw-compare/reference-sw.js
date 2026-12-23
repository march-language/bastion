/**
 * bastion-sw.js — Bastion's service worker for offline support.
 *
 * Served at /sw.js by Bastion.Pwa, after one line that sets
 * self.__BASTION_PWA = { version, offline, maxAge, precache }.
 *
 * The browser may stop and restart the worker at any time, so everything a
 * rule depends on is in the caches:
 *
 *   bastion-shell-<version>  the offline page
 *   bastion-assets           precached URLs, and styles, scripts, fonts, images
 *   bastion-pages            pages the server marked "Bastion-Offline: cache",
 *                            each with the time it was saved
 */
(() => {
  "use strict";

  const { version, offline, maxAge, precache } = self.__BASTION_PWA;

  const SHELL_PREFIX = "bastion-shell-";
  const SHELL = SHELL_PREFIX + version;
  const ASSETS = "bastion-assets";
  const PAGES = "bastion-pages";
  const MAX_ENTRIES = { [SHELL]: 1, [ASSETS]: 200, [PAGES]: 50 };

  const SLOW_NETWORK_MS = 3000;
  const ANY_VARY = { ignoreVary: true };
  const ASSET_DESTINATIONS = ["style", "script", "font", "image"];
  const ASSET_TYPES = /^(text\/css|image\/|font\/|(text|application)\/(x-)?javascript|application\/(x-)?font)/i;

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ── Caches ───────────────────────────────────────────────────────

  /** The saved response, or undefined, also when the caches cannot be read. */
  async function lookup(cacheName, url) {
    try {
      return await (await caches.open(cacheName)).match(url, ANY_VARY);
    } catch {
      return undefined;
    }
  }

  /**
   * Save a response, and drop the least recently written entries over the
   * limit. Deleting first makes keys() list entries in the order written.
   */
  async function store(cacheName, url, response) {
    // A body that fails half way must not cost us the copy we have.
    await response.clone().arrayBuffer();
    const cache = await caches.open(cacheName);
    await cache.delete(url, ANY_VARY);
    await cache.put(url, response);
    const keys = await cache.keys();
    const extra = keys.slice(0, -MAX_ENTRIES[cacheName]);
    await Promise.all(extra.map((key) => cache.delete(key, ANY_VARY)));
  }

  /** store() for a copy we can do without: over quota, or "Vary: *". */
  function tryStore(cacheName, url, response) {
    return store(cacheName, url, response).catch(() => {});
  }

  // ── What may be saved ────────────────────────────────────────────

  const header = (response, name) => response.headers.get(name) || "";

  const isImmutable = (response) => /\bimmutable\b/i.test(header(response, "Cache-Control"));

  const isPlain200 = (response) =>
    response.status === 200 && response.type === "basic" && !response.redirected;

  /** Whether a comma-separated header has one of these values, in any case. */
  const hasAny = (response, name, wanted) =>
    header(response, name).split(",").some((value) => wanted.includes(value.trim().toLowerCase()));

  // Whoever uses this browser next can get a saved asset, and requests carry
  // the visitor's cookies, so the server must say that the answer is for
  // everyone. HTML is saved only as a page, and only when the server marked it.
  const isSavableAsset = (response) =>
    isPlain200(response)
    && hasAny(response, "Cache-Control", ["public", "immutable"])
    && !hasAny(response, "Vary", ["cookie", "authorization", "*"])
    && !/private|no-store/i.test(header(response, "Cache-Control"))
    && !/^\s*text\/html/i.test(header(response, "Content-Type"));

  // ── Pages ────────────────────────────────────────────────────────

  const SAVED_AT = "Bastion-Saved-At";
  const secondsNow = () => Math.floor(Date.now() / 1000);

  /** Whether a saved page is too old to show, or does not say how old it is. */
  function isExpired(response) {
    const stamp = header(response, SAVED_AT);
    if (!/^[+-]?\d+$/.test(stamp)) return true;
    const age = secondsNow() - Number(stamp);
    return age < 0 || age >= maxAge;
  }

  /** The saved copy of a page, unless it has expired. An expired one is deleted. */
  async function lookupPage(url) {
    const saved = await lookup(PAGES, url);
    if (!saved || !isExpired(saved)) return saved;
    await caches.open(PAGES).then((cache) => cache.delete(url, ANY_VARY)).catch(() => {});
    return undefined;
  }

  async function sweepPages() {
    const keys = await (await caches.open(PAGES)).keys();
    for (const { url } of keys) await lookupPage(url);
  }

  function savedNow(response) {
    const { status, statusText } = response;
    const headers = new Headers(response.headers);
    headers.set(SAVED_AT, String(secondsNow()));
    return new Response(response.body, { status, statusText, headers });
  }

  /** Bring the saved copy of a page in line with the server's answer. */
  async function updatePage(url, response) {
    if (isPlain200(response) && header(response, "Bastion-Offline") === "cache") {
      await tryStore(PAGES, url, savedNow(response));
    } else if (response.status < 500) {
      await (await caches.open(PAGES)).delete(url, ANY_VARY);
    }
  }

  async function fetchPage(event) {
    // Undefined when the browser has no navigation preload.
    return (await event.preloadResponse) || fetch(event.request);
  }

  async function answerNavigation(event) {
    const { url } = event.request;
    const network = fetchPage(event);
    const found = lookupPage(url);
    // Attached first, so that it copies the body before the browser reads it.
    // Then it waits for the lookup, which could otherwise delete the new copy
    // in place of the expired one it found.
    const updated = network.then((response) => {
      const copy = response.clone();
      return found.then(() => updatePage(url, copy));
    }).catch(() => {});
    const saved = await found;
    try {
      let response = await (saved ? Promise.race([network, wait(SLOW_NETWORK_MS)]) : network);
      if (!response && isExpired(saved)) {
        // It expired in the meantime. Looking it up again deletes it.
        await lookupPage(url);
        response = await network;
      }
      if (response) {
        event.waitUntil(updated);
        return response;
      }
      event.waitUntil(updateLate(url, updated));
      return await markSaved(saved);
    } catch (error) {
      // Look again: another tab may have changed the copy in the meantime.
      const latest = await lookupPage(url);
      if (latest) return markSaved(latest);
      const page = await lookup(SHELL, offline);
      if (page) return page;
      throw error;
    }
  }

  /**
   * Update a saved copy that was shown because the network was slow. WebKit
   * drops the preload once we answer without it, and its promise then never
   * settles, so ask again if the reply does not come.
   */
  async function updateLate(url, updated) {
    const done = await Promise.race([updated.then(() => true), wait(SLOW_NETWORK_MS)]);
    if (!done) await savePage(url).catch(() => {});
  }

  /** Add data-bastion-page="saved" to the page's <html> tag. */
  async function markSaved(response) {
    if (!/charset\s*=\s*"?utf-?8/i.test(header(response, "Content-Type"))) return response;
    const html = await response.text();
    // Only whitespace, comments and the doctype may come before the tag.
    const marked = html.replace(
      /^(?:\s|<!--(?:(?!-->)[^])*-->|<!doctype[^>]*>)*<html(?=[\s>])/i,
      (start) => start + ' data-bastion-page="saved"',
    );
    const headers = new Headers(response.headers);
    headers.delete("Content-Length"); // the body is longer now
    return new Response(marked, { status: response.status, statusText: response.statusText, headers });
  }

  // ── Everything else ──────────────────────────────────────────────

  async function answerAsset(event) {
    const { request } = event;
    const saved = await lookup(ASSETS, request.url);
    if (saved && isImmutable(saved)) {
      event.waitUntil(renewAsset(request.url, saved));
      return saved;
    }
    const network = fetch(request);
    try {
      const response = await (saved ? Promise.race([network, wait(SLOW_NETWORK_MS)]) : network);
      if (response) {
        event.waitUntil(updateAsset(request, response));
        return response;
      }
      // In this order, so that the late reply is what stays saved.
      const renewed = renewAsset(request.url, saved);
      event.waitUntil(renewed.then(() => network)
        .then((late) => updateAsset(request, late)).catch(() => {}));
      return saved;
    } catch (error) {
      // Look again: another request may have saved it in the meantime.
      const latest = await lookup(ASSETS, request.url);
      if (!latest) throw error;
      event.waitUntil(renewAsset(request.url, latest));
      return latest;
    }
  }

  /** Save the server's answer, if it may be saved. */
  async function updateAsset(request, response) {
    const wanted = isImmutable(response) || ASSET_DESTINATIONS.includes(request.destination);
    if (wanted && isSavableAsset(response)) await tryStore(ASSETS, request.url, response.clone());
  }

  /** Written again on every use, so files in daily use are dropped last. */
  function renewAsset(url, saved) {
    return tryStore(ASSETS, url, saved.clone());
  }

  // ── Fetching on our own ──────────────────────────────────────────

  // Without cookies: whoever uses this browser next will see this page. And past
  // the HTTP cache, which may hold a copy fetched with them.
  async function saveOfflinePage() {
    const response = await fetch(offline, { cache: "reload", credentials: "omit" });
    if (!isPlain200(response)) throw new Error(`${offline} answered ${response.status}`);
    await store(SHELL, offline, response);
  }

  async function precacheAsset(url) {
    const response = await fetch(url, { credentials: "omit" });
    if (!isSavableAsset(response)) {
      const type = header(response, "Content-Type");
      const [cacheControl, vary] = [header(response, "Cache-Control"), header(response, "Vary")];
      throw new Error(`cannot save an answer with status ${response.status}, Content-Type "${type}", `
        + `Cache-Control "${cacheControl}" and Vary "${vary}"`);
    }
    await store(ASSETS, url, response);
  }

  async function savePage(url) {
    await updatePage(url, await fetch(url, { redirect: "manual", headers: { Accept: "text/html" } }));
  }

  async function saveAsset(url) {
    const response = await fetch(url);
    // This request has no destination to go by. A <link> may also be a
    // prefetched page, which must not be saved here.
    const wanted = isImmutable(response) || ASSET_TYPES.test(header(response, "Content-Type"));
    if (wanted && isSavableAsset(response)) await tryStore(ASSETS, url, response);
  }

  // ── Events ───────────────────────────────────────────────────────

  // Once each time the worker starts, the offline page is refetched, so that a
  // changed one reaches installed workers, and expired pages are deleted.
  // Installing counts as a start.
  let offlinePageRequested = false;

  self.addEventListener("install", (event) => {
    offlinePageRequested = true;
    const assets = precache.map((url) =>
      precacheAsset(url).catch((error) => console.warn(`[bastion] ${url} was not saved:`, error)));
    event.waitUntil(Promise.all([saveOfflinePage(), ...assets]).then(() => self.skipWaiting()));
  });

  self.addEventListener("activate", (event) => {
    event.waitUntil((async () => {
      const names = await caches.keys();
      const old = names.filter((name) => name.startsWith(SHELL_PREFIX) && name !== SHELL);
      await Promise.all(old.map((name) => caches.delete(name)));
      if (self.registration.navigationPreload) await self.registration.navigationPreload.enable();
      await self.clients.claim();
    })());
    event.waitUntil(sweepPages().catch(() => {}));
  });

  self.addEventListener("fetch", (event) => {
    const { request } = event;
    if (!offlinePageRequested) {
      offlinePageRequested = true;
      event.waitUntil(saveOfflinePage().catch(() => {}));
      event.waitUntil(sweepPages().catch(() => {}));
    }
    if (request.method !== "GET" || request.headers.has("Range")) return;
    if (new URL(request.url).origin !== self.location.origin) return;

    if (request.mode === "navigate") {
      event.respondWith(answerNavigation(event));
    } else {
      event.respondWith(answerAsset(event));
    }
  });

  // Sent by bastion-pwa.js from a page that loaded before the worker
  // controlled it, whose requests the worker did not see.
  self.addEventListener("message", (event) => {
    const { type, page, assets } = event.data || {};
    if (type !== "bastion-save") return;
    const urls = [page, ...assets];
    if (urls.some((url) => new URL(url).origin !== self.location.origin)) return;
    event.waitUntil(Promise.allSettled([savePage(page), ...assets.map(saveAsset)]));
  });
})();
