// bastion_pwa_host.mjs — the browser operations bastion_pwa.march uses.
//
// Each export is one operation and decides nothing; what to do, and when, is in
// bastion_pwa.march and lib/pwa/pwa_rules.march. After editing, run
// `python3 scripts/build_march_js.py`.
//
// A March closure is called as f._0(f, ...args). It returns a promise when it
// waits for something. March awaits the exports declared `blocking` in the
// extern block.

const list = (values) =>
  Array.from(values).reduceRight((rest, value) => ({ $: "Cons", _0: value, _1: rest }), { $: "Nil" });

export const run = (work) => { work._0(work); };
export const onLoad = (work) => window.addEventListener("load", () => work._0(work));
export const readyState = () => document.readyState;

/** The work's result as Ok, or what it threw as Err. */
export const attempt = async (work) => {
  try {
    return { $: "Ok", _0: await work._0(work) };
  } catch (error) {
    return { $: "Err", _0: error };
  }
};
export const warn = (message, error) => console.warn(message, error);

export const hasWorkers = () => "serviceWorker" in navigator;
export const hasController = () => navigator.serviceWorker.controller !== null;
export const register = (url) => navigator.serviceWorker.register(url);
export const activeWorker = async () => (await navigator.serviceWorker.ready).active;
export const postSave = (worker, type, page, assets) => {
  const urls = [];
  for (let rest = assets; rest.$ === "Cons"; rest = rest._1) urls.push(rest._0);
  worker.postMessage({ type, page, assets: urls });
};

export const hasCaches = () => "caches" in window;
export const allCookies = () => document.cookie;
export const writeCookie = (cookie) => { document.cookie = cookie; };
export const removeCache = (name) => caches.delete(name);
export const pageMarker = () => document.documentElement.dataset.bastionPage ?? "";
export const thisWindow = () => window;
export const reload = (window) => window.location.reload();

export const pageUrl = () => location.href;
export const pageOrigin = () => location.origin;
export const loadedFiles = () => list(performance.getEntriesByType("resource").map(
  ({ initiatorType, name }) => ({ initiator: initiatorType, origin: new URL(name).origin, url: name })));
