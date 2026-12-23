// bastion_sw_host.mjs — the browser operations bastion_sw.march uses.
//
// Each export is one operation and decides nothing; what to do, and when, is in
// bastion_sw.march and lib/pwa/pwa_rules.march. After editing, run
// `python3 scripts/build_march_js.py`.
//
// A March closure is called as f._0(f, ...args). It returns a promise when it
// waits for something. March awaits the exports declared `blocking` in the
// extern block, and turns an exception from one declared `raises` into an Err.

const none = { $: "None" };
const some = (value) => ({ $: "Some", _0: value });
const option = (value) => (value === undefined ? none : some(value));
const list = (values) =>
  Array.from(values).reduceRight((rest, value) => ({ $: "Cons", _0: value, _1: rest }), { $: "Nil" });
const ANY_VARY = { ignoreVary: true };

// ── Settings, set by the first line of /sw.js ──────────────────────

export const version = () => self.__BASTION_PWA.version;
export const offlineUrl = () => self.__BASTION_PWA.offline;
export const maxAge = () => self.__BASTION_PWA.maxAge;
export const precacheUrls = () => list(self.__BASTION_PWA.precache);

// ── Work in the background ─────────────────────────────────────────

// Boxed, because an async March function that returned a bare promise would wait for it.
export const start = (work) => ({ promise: Promise.resolve(work._0(work)) });
export const finish = ({ promise }) => promise;
export const finishWithin = ({ promise }, ms) => Promise.race([
  promise.then(some),
  new Promise((resolve) => setTimeout(resolve, ms, none)),
]);

// ── Events ─────────────────────────────────────────────────────────

export const onEvent = (name, handler) => self.addEventListener(name, (event) => handler._0(handler, event));
export const waitUntil = (event, work) => event.waitUntil(work.promise);
export const respondWith = (event, answer) => event.respondWith(answer._0(answer));
export const fail = (message) => { throw new Error(message); };
export const warn = (message) => console.warn(message);

let started = false;
/** Record that the worker has started; true the first time. */
export const markStarted = (_event) => !started && (started = true);

export const messageType = (event) => String(event.data?.type);
export const messagePage = (event) => event.data.page;
export const messageAssets = (event) => list(event.data.assets);

// ── Requests ───────────────────────────────────────────────────────

export const request = (event) => event.request;
export const requestUrl = (request) => request.url;
export const requestMethod = (request) => request.method;
export const requestMode = (request) => request.mode;
export const requestDestination = (request) => request.destination;
export const requestHasHeader = (request, name) => request.headers.has(name);
export const originOf = (url) => new URL(url).origin;
export const ownOrigin = () => self.location.origin;

// ── Responses ──────────────────────────────────────────────────────

export const preloaded = async (event) => option(await event.preloadResponse);
export const fetchRequest = (request) => fetch(request);
export const fetchUrl = (url, cache, credentials, redirect, accept) =>
  fetch(url, { cache, credentials, redirect, headers: { Accept: accept } });
export const status = (response) => response.status;
export const kind = (response) => response.type;
export const redirected = (response) => response.redirected;
export const header = (response, name) => response.headers.get(name) ?? "";
export const copy = (response) => response.clone();
export const text = (response) => response.text();
export const readBody = (response) => response.arrayBuffer();
/** The response with another body, and without one of its headers. */
export const withBody = (response, body, without) => {
  const { status, statusText } = response;
  const headers = new Headers(response.headers);
  headers.delete(without);
  return new Response(body, { status, statusText, headers });
};
/** The response with one of its headers set. */
export const withHeader = (response, name, value) => {
  const { status, statusText } = response;
  const headers = new Headers(response.headers);
  headers.set(name, value);
  return new Response(response.body, { status, statusText, headers });
};
export const networkError = () => Response.error();

// ── Caches ─────────────────────────────────────────────────────────

export const cacheNames = async (scope) => list(await scope.caches.keys());
export const deleteCache = (name) => caches.delete(name);
export const openCache = (name) => caches.open(name);
export const match = async (cache, url) => option(await cache.match(url, ANY_VARY));
export const put = (cache, url, response) => cache.put(url, response);
export const remove = (cache, url) => cache.delete(url, ANY_VARY);
export const savedUrls = async (cache) => list((await cache.keys()).map(({ url }) => url));

// ── The worker ─────────────────────────────────────────────────────

export const scope = () => self;
/** The time in whole seconds since 1970. */
export const secondsNow = (_scope) => Math.floor(Date.now() / 1000);
export const skipWaiting = (scope) => scope.skipWaiting();
export const claimClients = (scope) => scope.clients.claim();
export const hasPreload = (scope) => scope.registration.navigationPreload !== undefined;
export const enablePreload = (scope) => scope.registration.navigationPreload.enable();
