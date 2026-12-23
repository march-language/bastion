// compare.mjs — checks that the service worker does what the reference does.
//
//   npm run test:sw                       compare priv/js/bastion-sw.js
//   node sw-compare/compare.mjs FILE      compare another build
//   ONLY=text npm run test:sw             only scenarios with this in their name
//
// Runs priv/js/bastion-sw.js, compiled from March, and reference-sw.js, the
// hand-written worker it replaced, through the same scenarios in a fake browser,
// and compares the answers and when they came, the fetches and their options, and
// what the caches hold and in what order. Exits 1 if any scenario differs.
//
// reference-sw.js is the reference for behaviour, not old code to tidy or keep
// in step. Change it only together with a deliberate change to a rule.

import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const MAX_AGE = 1000; // seconds
const local = (path) => new URL(path, import.meta.url);
const load = (path) => new vm.Script(
  `self.__BASTION_PWA = { version: "v2", offline: "/off", maxAge: ${MAX_AGE}, precache: ["/p.css", "/p.html", "/bad.css"] };\n`
  + readFileSync(path, 'utf8'));
const REFERENCE = load(local('reference-sw.js'));
const WORKER = load(process.argv[2] ?? local('../../priv/js/bastion-sw.js'));

// The time of day when a scenario starts, in seconds: in the year 2100, and
// not at the start of a second.
const START = 4102444800;
const START_MS = START * 1000 + 250;
const ORIGIN = 'https://a.test';
// The browser takes a URL or a Request.
const absolute = (url) => new URL(url.url ?? url, ORIGIN).href;

// ── The fake browser ────────────────────────────────────────────────

/** Time that jumps to the next timer once nothing else is left to run. */
class Clock {
  now = 0;
  timers = [];
  set(run, ms) { this.timers.push({ at: this.now + ms, run }); }
  sleep(ms) { return new Promise((resolve) => this.set(resolve, ms)); }
  async runUntil(isDone) {
    for (;;) {
      await new Promise(setImmediate); // after every promise that can settle
      if (this.timers.length === 0) {
        if (isDone()) return;
        throw new Error('the worker waits for something that never happens');
      }
      const next = this.timers.reduce((a, b) => (b.at < a.at ? b : a));
      this.timers.splice(this.timers.indexOf(next), 1);
      this.now = next.at;
      next.run();
    }
  }
}

/** What `response.body` is: a stream, which can be read once. */
class FakeBody {
  constructor(data, failBody) { Object.assign(this, { data, failBody }); }
}

class FakeResponse {
  constructor(body, init = {}) {
    const { status = 200, statusText = '', type = 'basic', redirected = false, failBody = false, headers = {} } = init;
    // A body from another response breaks off if it did there.
    const from = body instanceof FakeBody ? body : { data: body, failBody };
    Object.assign(this, { data: from.data, failBody: from.failBody, status, statusText, type, redirected, used: false });
    this.headers = new Headers(headers);
  }
  clone() {
    if (this.used) throw new TypeError('the body is used');
    return new FakeResponse(this.data, this);
  }
  get body() {
    if (this.used) throw new TypeError('the body is used');
    this.used = true;
    return new FakeBody(this.data, this.failBody);
  }
  async text() {
    if (this.used) throw new TypeError('the body is used');
    this.used = true;
    await null;
    if (this.failBody) throw new Error('the body broke off');
    return this.data;
  }
  arrayBuffer() { return this.text(); }
  static error() { return new FakeResponse('', { status: 0, type: 'error' }); }
}

/** A cache as a Map from URL to response; a Map keeps the order of writing. */
function fakeCache(entries, scenario, log) {
  const check = (options) => { if (!options?.ignoreVary) log.push('no ignoreVary'); };
  return {
    async match(url, options) { check(options); return entries.get(absolute(url))?.clone(); },
    async delete(url, options) { check(options); return entries.delete(absolute(url)); },
    async keys() { return [...entries.keys()].map((url) => ({ url })); },
    async put(url, response) {
      const body = await response.text();
      if (scenario.quotaExceeded) throw new Error('quota exceeded');
      entries.set(absolute(url), new FakeResponse(body, { ...response, type: 'basic' }));
    },
  };
}

function startBrowser(script, scenario) {
  const clock = new Clock();
  const log = [];
  const listeners = {};
  const stored = new Map();
  for (const [name, entries] of Object.entries(scenario.saved ?? {})) {
    stored.set(name, new Map(entries.map(([url, init]) =>
      [absolute(url), new FakeResponse(init.body ?? `saved ${url}`, init)])));
  }

  async function network(url, via, options) {
    log.push(`${via} ${url} ${options}`);
    const answer = scenario.server(url, via);
    if (answer.never) await new Promise(() => {});
    if (answer.delay) await clock.sleep(answer.delay);
    if (answer.fail) throw new TypeError('Failed to fetch');
    return new FakeResponse(answer.body ?? `server ${url}`, answer);
  }

  const caches = {
    async open(name) {
      if (scenario.cachesBroken) throw new Error('no caches');
      if (!stored.has(name)) stored.set(name, new Map());
      return fakeCache(stored.get(name), scenario, log);
    },
    async keys() { return [...stored.keys()]; },
    async delete(name) { log.push(`delete cache ${name}`); return stored.delete(name); },
  };
  const hasPreload = scenario.preload !== 'unsupported';
  const self = {
    caches,
    location: { origin: ORIGIN },
    addEventListener: (name, listener) => (listeners[name] ??= []).push(listener),
    skipWaiting: async () => { log.push('skipWaiting'); },
    clients: { claim: async () => { log.push('claim'); } },
    registration: hasPreload
      ? { navigationPreload: { enable: async () => { log.push('enable preload'); } } } : {},
  };
  script.runInNewContext({
    self, caches, Date: { now: () => START_MS + clock.now }, URL, Headers, TextEncoder, TextDecoder, Response: FakeResponse,
    // The error follows the URL in another form in each worker.
    console: { warn: (message) => log.push(`warning: ${message.split(' was not saved')[0]}`) },
    setTimeout: (run, ms, ...args) => clock.set(() => run(...args), ms),
    fetch(request, init = {}) {
      if (typeof request !== 'string') return network(request.url, 'request', '');
      const { cache = 'default', credentials = 'same-origin', redirect = 'follow', headers } = init;
      const accept = new Headers(headers).get('Accept') ?? '*/*';
      return network(absolute(request), 'own', [cache, credentials, redirect, accept].join());
    },
  });

  async function dispatch(name, init) {
    const kept = [];
    let answer;
    let dispatching = true;
    const event = {
      ...init,
      // Only failures: a worker may also keep itself alive for nothing.
      waitUntil(promise) { kept.push(Promise.resolve(promise).then(() => [], () => ['failed'])); },
      respondWith(promise) {
        if (!dispatching) log.push('respondWith called too late');
        answer = Promise.resolve(promise);
      },
    };
    if (init.request?.mode === 'navigate' && hasPreload) {
      event.preloadResponse = scenario.preload === 'on'
        ? network(init.request.url, 'preload', '') : Promise.resolve(undefined);
      event.preloadResponse.catch(() => {});
    }
    // Refusing an event by throwing or by returning is the same to the browser.
    try { for (const listener of listeners[name]) listener(event); } catch {}
    dispatching = false;

    let shown = 'left to the browser';
    if (answer) {
      const response = await answer.catch(() => FakeResponse.error());
      shown = response.type === 'error' ? 'network error' : {
        status: response.status,
        headers: [...response.headers],
        body: await response.text().catch(() => 'broken body'),
      };
    }
    const at = clock.now;
    const failed = [];
    for (let i = 0; i < kept.length; i++) failed.push(...await kept[i]);
    return { name, shown, at, failed };
  }
  return { clock, log, listeners, stored, dispatch };
}

/** Everything a worker did in a scenario, as text. */
async function record(script, scenario) {
  const { clock, log, listeners, stored, dispatch } = startBrowser(script, scenario);
  const events = [];
  let done = false;
  const dispatched = (async () => {
    for (const [name, init] of scenario.events) events.push(await dispatch(name, init));
  })().finally(() => { done = true; });
  await clock.runUntil(() => done);
  await dispatched;
  const caches = [...stored].map(([name, entries]) => [name, [...entries].map(([url, response]) =>
    [url, response.status, response.data, [...response.headers]])]);
  return JSON.stringify({
    listeners: Object.keys(listeners).sort(),
    events,
    // Work that runs side by side may start in another order.
    log: scenario.anyOrder ? log.sort() : log,
    caches: caches.sort(([a], [b]) => (a < b ? -1 : 1)),
  }, null, 1);
}

// ── Scenarios ───────────────────────────────────────────────────────

const scenarios = [];
const HTML = 'text/html; charset=utf-8';
const MARKED = {
  headers: { 'Bastion-Offline': 'cache', 'Content-Type': HTML, 'Content-Length': '9' },
  body: '<!doctype html><html lang=en>new',
};
/** The stamp of a page that was saved this many seconds before the start. */
const savedAgo = (secondsAgo) => ({ 'Bastion-Saved-At': String(START - secondsAgo) });
const SAVED_PAGE = ['/x', {
  headers: { ...savedAgo(10), 'Content-Type': HTML, 'Content-Length': '9', Vary: 'Cookie', 'Content-Security-Policy': 'q' },
  body: '<!doctype html>\n<html>old',
}];
const OFFLINE_PAGE = ['/off', { body: '<html>offline', headers: { 'Content-Type': HTML } }];
const CSS = { headers: { 'Content-Type': 'text/css', 'Cache-Control': 'public' } };

const install = ['install', {}];
const activate = ['activate', {}];
const request = (url, mode, destination, more = {}) =>
  ['fetch', { request: { url: absolute(url), method: 'GET', mode, destination, headers: new Headers(), ...more } }];
const navigate = (url) => request(url, 'navigate', 'document');
const subresource = (url, destination = 'style') => request(url, 'no-cors', destination);
const message = (data) => ['message', { data }];

function add(name, scenario) {
  scenarios.push({ name, server: () => MARKED, ...scenario });
}

const ANSWERS = {
  marked: MARKED,
  unmarked: { headers: { 'Content-Type': HTML } },
  'marked Cache': { headers: { 'Bastion-Offline': 'Cache' } },
  redirect: { status: 0, type: 'opaqueredirect' },
  'followed redirect': { ...MARKED, redirected: true },
  'other origin': { ...MARKED, type: 'cors' },
  'broken body': { ...MARKED, failBody: true },
  failure: { fail: true },
  'unmarked 503': { status: 503 },
};
for (const status of [206, 401, 403, 404, 499, 500]) ANSWERS[`marked ${status}`] = { ...MARKED, status };

// Before 3000 ms, after it, and after the 6000 ms at which the worker asks again.
for (const [name, answer] of Object.entries(ANSWERS)) {
  for (const delay of [0, 1000, 4000, 7000]) {
    for (const saved of [true, false]) {
      for (const preload of ['on', 'off']) {
        add(`navigation: ${name}, ${delay} ms, saved ${saved}, preload ${preload}`, {
          preload,
          saved: { 'bastion-shell-v2': [OFFLINE_PAGE], ...(saved && { 'bastion-pages': [SAVED_PAGE] }) },
          events: [install, navigate('/x')],
          server: (url) => (url.endsWith('/x') ? { ...answer, delay } : MARKED),
        });
      }
    }
  }
  // WebKit's preload never settles once the worker has answered without it.
  add(`navigation: preload never answers, own request gets ${name}`, {
    preload: 'on',
    saved: { 'bastion-pages': [SAVED_PAGE] },
    events: [install, navigate('/x')],
    server: (url, via) => (via === 'preload' ? { never: true } : url.endsWith('/x') ? answer : MARKED),
  });
  for (const delay of [0, 4000]) {
    for (const cacheControl of [null, '', 'immutable']) {
      add(`asset: ${name}, ${delay} ms, saved ${cacheControl}`, {
        saved: cacheControl === null ? {}
          : { 'bastion-assets': [['/s.css', { headers: { 'Cache-Control': cacheControl } }], ['/t.css', {}]] },
        events: [install, subresource('/s.css')],
        server: (url) => (url.endsWith('/s.css') ? { ...answer, ...CSS, delay } : MARKED),
      });
    }
  }
}

add('no navigation preload', { preload: 'unsupported', events: [navigate('/x'), activate] });
add('nothing saved and no network', {
  server: () => ({ fail: true }), events: [navigate('/x'), subresource('/s.css')],
});
add('caches cannot be opened', {
  cachesBroken: true, events: [install, activate, navigate('/x'), subresource('/s.css')],
});
add('over quota', {
  quotaExceeded: true, saved: { 'bastion-pages': [SAVED_PAGE] },
  events: [install, navigate('/x'), subresource('/s.css')],
});

const PAGES = {
  comment: '<!-- <html> --> <HTML\nx>',
  comments: '<!DOCTYPE><!--a--b--><!DoCtYpE x><html>',
  'open comment': '<!-- <html>',
  'abrupt comment': '<!-->\n<html>',
  'element first': '<p><html>',
  'text first': 'text<html>',
  text: 'text',
  empty: '',
  spaces: '\f\v\u00a0\ufeff\u2028<html>',
  'longer name': '<htmlx>',
  'self-closing': '<html/>',
  'cut in the name': '<html',
  'cut in the tag': '<html a',
  'replacement patterns': "<html>$& $1 $'",
  // March reads U+F780 to U+F7FF as bytes; these three would make one character.
  'icon font': '<html>\uF7E2\uF780\uF7A8\uF000😀é',
};
const PAGE_TYPES = ['', 'text/html', HTML, 'text/html;CHARSET = "utf8"', 'text/html; charset=latin1', 'a;charset=x;charset=utf-8'];
for (const [name, body] of Object.entries(PAGES)) {
  for (const type of PAGE_TYPES) {
    add(`marker: ${name}, type ${type}`, {
      server: () => ({ fail: true }),
      saved: { 'bastion-pages': [['/x', { body, headers: { 'Content-Type': type, ...savedAgo(10) } }]] },
      events: [navigate('/x')],
    });
  }
}

const CACHE_CONTROLS = ['', 'max-age=1', 'immutable', 'public, Immutable', 'immutable2', 'x-immutable', '_immutable',
  'immutableimmutable', 'private, immutable', 'No-Store', 'public', 'max-age=1 ,\tPUBLIC', 'public2', 'x-public',
  'public=1', 'public, no-store', 'public, private="x"'];
const TYPES = ['', 'text/css', 'text/html', 'TEXT/HTML; charset=utf-8', 'application/json', 'font/woff2',
  'application/x-font-ttf', 'text/x-javascript', 'image/png'];
for (const cacheControl of CACHE_CONTROLS) {
  for (const type of TYPES) {
    const server = () => ({ headers: { 'Cache-Control': cacheControl, 'Content-Type': type } });
    for (const destination of ['style', 'script', 'font', 'image', '', 'document', 'manifest']) {
      add(`asset: "${cacheControl}", "${type}", for "${destination}"`, {
        server, events: [install, subresource('/s.css', destination)],
      });
    }
    add(`first page: "${cacheControl}", "${type}"`, {
      server,
      anyOrder: true,
      events: [message({ type: 'bastion-save', page: `${ORIGIN}/x`, assets: [`${ORIGIN}/s.css`, `${ORIGIN}/t.css`] })],
    });
  }
}

const VARIES = ['Cookie', 'cookie', 'Accept-Encoding,\tCOOKIE ', 'Authorization', '*', 'Origin, *',
  'Accept-Encoding', 'Cookie2', 'X-Cookie, Origin'];
for (const vary of VARIES) {
  for (const cacheControl of ['', 'public', 'public, immutable']) {
    // The same answer for the precached files, too.
    const server = () => ({ headers: { 'Cache-Control': cacheControl, 'Content-Type': 'text/css', Vary: vary } });
    for (const destination of ['style', 'image', '']) {
      add(`asset: "${cacheControl}", varies by "${vary}", for "${destination}"`, {
        server, events: [install, subresource('/s.css', destination)],
      });
    }
    add(`first page: "${cacheControl}", varies by "${vary}"`, {
      server,
      anyOrder: true,
      events: [message({ type: 'bastion-save', page: `${ORIGIN}/x`, assets: [`${ORIGIN}/s.css`, `${ORIGIN}/t.css`] })],
    });
  }
}

const numbered = (count, prefix, init = {}) => Array.from({ length: count }, (_, i) => [`/${prefix}${i}`, init]);
add('limits', {
  anyOrder: true,
  saved: { 'bastion-pages': [SAVED_PAGE, ...numbered(52, 'page', { headers: savedAgo(10) })], 'bastion-assets': numbered(203, 'asset') },
  server: (url) => (url.endsWith('.css') ? CSS : MARKED),
  events: [install, navigate('/x'), subresource('/asset9'), subresource('/s.css')],
});

for (const mode of ['navigate', 'cors']) {
  const others = {
    POST: request('/x', mode, '', { method: 'POST' }),
    HEAD: request('/x', mode, '', { method: 'HEAD' }),
    Range: request('/x', mode, '', { headers: new Headers({ Range: 'bytes=0-' }) }),
    'other origin': request('https://b.test/x', mode, ''),
  };
  for (const [name, event] of Object.entries(others)) add(`not handled: ${name}, ${mode}`, { events: [event, event] });
}

add('install, use and activate', {
  anyOrder: true,
  saved: { 'bastion-shell-v1': [OFFLINE_PAGE], other: [], 'bastion-pages': [SAVED_PAGE] },
  server: (url) => (url.includes('bad') ? { status: 404 } : url.endsWith('.css') ? CSS : MARKED),
  events: [install, navigate('/x'), activate],
});
for (const answer of [{ status: 404 }, { status: 503 }, { fail: true }, { redirected: true }, { type: 'cors' }, { failBody: true }]) {
  add(`offline page: ${JSON.stringify(answer)}`, {
    anyOrder: true,
    saved: { 'bastion-shell-v2': [OFFLINE_PAGE] },
    server: (url) => (url.endsWith('/off') ? answer : url.endsWith('/y') ? { fail: true } : MARKED),
    events: [install, navigate('/y')],
  });
}

const MESSAGES = {
  null: null,
  undefined,
  text: 'bastion-save',
  'other type': { type: 'other' },
  'page of another origin': { type: 'bastion-save', page: 'https://b.test/', assets: [] },
  'asset of another origin': { type: 'bastion-save', page: `${ORIGIN}/x`, assets: ['https://b.test/a.css'] },
  'invalid page': { type: 'bastion-save', page: 'x', assets: [] },
  'no assets': { type: 'bastion-save', page: `${ORIGIN}/x` },
};
for (const [name, data] of Object.entries(MESSAGES)) add(`message: ${name}`, { events: [message(data)] });

// ── Expiry ──────────────────────────────────────────────────────────

const page = (url, headers) => [url, { ...SAVED_PAGE[1], headers: { 'Content-Type': HTML, ...headers } }];
const STAMPS = {
  'just saved': savedAgo(0),
  'one second left': savedAgo(MAX_AGE - 1),
  // Fresh when the scenario starts, expired two seconds later.
  'two seconds left': savedAgo(MAX_AGE - 2),
  'at the maximum age': savedAgo(MAX_AGE),
  old: savedAgo(100 * MAX_AGE),
  'in the future': savedAgo(-1),
  'no stamp': {},
};
for (const value of ['', 'x', '1.5', '1e9', '0xF4865700', '-1', '99999999999999999999', new Date(START_MS).toUTCString()]) {
  STAMPS[`stamp "${value}"`] = { 'Bastion-Saved-At': value };
}
const REPLIES = {
  'no network': { fail: true },
  'network lost after 2000 ms': { fail: true, delay: 2000 },
  'slow network': { delay: 4000 },
  'very slow network': { delay: 7000 },
  'network': {},
  '503': { status: 503 },
  'slow 503': { status: 503, delay: 4000 },
  '404': { status: 404 },
};
for (const [stamp, headers] of Object.entries(STAMPS)) {
  for (const [reply, answer] of Object.entries(REPLIES)) {
    // Installing counts as a start of the worker, so without it the first
    // request also starts the sweep.
    for (const events of [[install, navigate('/x')], [navigate('/x')], [navigate('/x'), navigate('/x')]]) {
      add(`expiry: ${stamp}, ${reply}, ${events.map(([event]) => event)}`, {
        saved: { 'bastion-shell-v2': [OFFLINE_PAGE], 'bastion-pages': [page('/x', headers)] },
        events,
        server: (url) => (url.endsWith('/x') ? { ...MARKED, ...answer } : { fail: true }),
      });
    }
  }
}
for (const [name, event] of Object.entries({ navigation: navigate('/y'), asset: subresource('/s.css'), activate })) {
  add(`expiry: sweep, started by ${name}`, {
    saved: {
      'bastion-shell-v2': [OFFLINE_PAGE],
      // Saved files do not expire.
      'bastion-assets': [['/old.css', { headers: { ...CSS.headers, ...savedAgo(MAX_AGE) } }], ['/t.css', CSS]],
      'bastion-pages': Object.entries(STAMPS).map(([stamp, headers]) => page(`/${encodeURIComponent(stamp)}`, headers)),
    },
    events: [event],
    server: () => ({ fail: true }),
  });
}
// Expired when the 3000 ms are over, and then not replaced by the answer.
for (const answer of [{ status: 503 }, { status: 404 }, { fail: true }]) {
  add(`expiry: during the wait, then ${JSON.stringify(answer)}`, {
    saved: {
      'bastion-shell-v2': [OFFLINE_PAGE],
      'bastion-pages': [page('/x', savedAgo(MAX_AGE - 2)), page('/kept', savedAgo(0))],
    },
    events: [install, navigate('/x')],
    server: (url) => (url.endsWith('/x') ? { ...MARKED, ...answer, delay: 4000 } : MARKED),
  });
}
add('expiry: sweep only once', {
  saved: { 'bastion-pages': [page('/a', savedAgo(MAX_AGE - 2)), page('/b', savedAgo(MAX_AGE))] },
  events: [navigate('/y'), navigate('/z')],
  server: () => ({ fail: true, delay: 3000 }),
});
add('expiry: sweep of broken caches', { cachesBroken: true, events: [activate, navigate('/x')] });
add('expiry: the first page is stamped', {
  events: [message({ type: 'bastion-save', page: `${ORIGIN}/x`, assets: [] })],
});
add("expiry: the server's own stamp is replaced", {
  server: () => ({ ...MARKED, headers: { ...MARKED.headers, ...savedAgo(-1000) } }), events: [navigate('/x')],
});

// ── Comparison ──────────────────────────────────────────────────────

const chosen = scenarios.filter(({ name }) => name.includes(process.env.ONLY ?? ''));
const SHOWN = 5;
let differing = 0;
for (const scenario of chosen) {
  const expected = await record(REFERENCE, scenario).catch((error) => `reference: ${error.stack}`);
  const actual = await record(WORKER, scenario).catch((error) => `worker: ${error.stack}`);
  if (expected === actual) continue;
  differing += 1;
  console.log(`DIFFERS  ${scenario.name}`);
  if (differing > SHOWN) continue;
  const [left, right] = [expected.split('\n'), actual.split('\n')];
  const at = left.findIndex((line, i) => line !== right[i]);
  const from = Math.max(at, 0);
  console.log(`  reference: ${left.slice(from, from + 4).join('\n             ')}`);
  console.log(`  worker:    ${right.slice(from, from + 4).join('\n             ')}`);
}
console.log(`${chosen.length} scenarios, ${differing} differ`);
if (differing > 0 || chosen.length === 0) process.exitCode = 1;
