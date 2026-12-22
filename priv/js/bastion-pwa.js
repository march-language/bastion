/**
 * bastion-pwa.js — the page side of Bastion's offline support.
 *
 * Served at /_bastion/pwa.js by Bastion.Pwa and linked by
 * Bastion.Pwa.head_tags. Registers the service worker, and asks it to save
 * the first page visited, which loaded before there was a worker to see it.
 */
(() => {
  "use strict";

  if (!("serviceWorker" in navigator)) return;

  const ASSET_INITIATORS = ["link", "script", "css", "img"];
  const wasControlled = navigator.serviceWorker.controller !== null;

  function assetUrls() {
    const urls = performance.getEntriesByType("resource")
      .filter((entry) => ASSET_INITIATORS.includes(entry.initiatorType))
      .map((entry) => entry.name)
      .filter((url) => new URL(url).origin === location.origin);
    return [...new Set(urls)];
  }

  async function start() {
    try {
      await navigator.serviceWorker.register("/sw.js");
    } catch (error) {
      console.warn("[bastion] The service worker was not registered:", error);
      return;
    }
    if (wasControlled) return;
    const { active } = await navigator.serviceWorker.ready;
    active.postMessage({ type: "bastion-save", page: location.href, assets: assetUrls() });
  }

  if (document.readyState === "complete") start();
  else window.addEventListener("load", start);
})();
