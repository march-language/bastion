# Bastion PWA Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Bastion app can opt in to staying usable in a mobile browser when the connection drops: visited public pages still open, forms keep their input, and islands reconnect promptly.

**Architecture:** A new `Bastion.Pwa` plug serves a web manifest, a service worker, a small registration script and an offline page. The worker saves a page only if the server sent a `Bastion-Offline: cache` header, and only `Bastion.Pwa.seal` ever sends that header, after checking the finished response. Separately, the island runtime and `form-enhance.js` learn to handle a lost connection.

**Tech Stack:** March (toolchain pinned in `.march-version`), plain JavaScript (no build step), Service Worker and Cache APIs, Playwright.

**Spec:** the "Design" section below. There is no separate spec document; Task 7 turns this section into `specs/pwa.md`.

**Revision:** rewritten on 2026-12-22 after an independent review, which tested the first draft's rules in Chromium, WebKit and Firefox. The changes are listed at the end.

## Design

### What the user sees

| Situation | Behavior |
|---|---|
| Opens a public page they visited before, offline | The saved copy, with `<html data-bastion-page="saved">` so CSS can say so |
| Opens a page that was never saved, offline | The app's offline page |
| Connection is up but very slow | The saved copy after 3 seconds, if there is one; otherwise keep waiting for the network |
| Submits an enhanced form, offline | The form stays as typed, with a message; nothing is resent automatically |
| Network returns, or they switch back to the tab | Islands reconnect at once instead of waiting up to 30 s |

### Decisions

1. **Saving a page is opt-in, and safe if a step is forgotten.** A handler calls `Bastion.Pwa.cacheable(conn)`, which only records a request on the conn. Nothing reaches the browser until `Bastion.Pwa.seal(conn)` runs on the finished response and decides to send `Bastion-Offline: cache`. An app that never calls `seal` saves nothing.
2. **`seal` runs automatically under `BastionServer`.** It is the last step of `run_after_send`, after the session hook has written its cookie. An app that calls `HttpServer.listen` directly must call `seal` itself as its last step.
3. **The server decides, because the worker cannot.** Browsers hide `Set-Cookie` from service workers (checked in Chromium and Firefox).
4. **A page rendered with session data is refused by default.** The session cookie is only re-sent when the session changes, so "sets a cookie" alone would refuse a signed-in page on the first visit and allow it on the second. `seal` therefore also refuses when the loaded session is not empty or the URL has a query string. `cacheable_trusted(conn)` skips those two checks, for an app that has its own rule.
5. **Forms are never queued or resent.** CSRF tokens expire, a login or admin action replayed later is wrong, and Safari has no Background Sync.
6. **There is an off switch.** An installed worker outlives the deploy that shipped it. With `with_enabled(cfg, false)`, `/sw.js` serves a worker that deletes Bastion's caches and unregisters itself. Removing the plug does not do this.
7. **Assets survive a deploy.** Saved pages link the previous deploy's CSS and JS, so assets live in one cache that is not tied to the worker's version.

### What `seal` checks

`seal` sends `Bastion-Offline: cache` only when all of these hold. Otherwise it sends nothing.

| Check | Skipped by `cacheable_trusted` |
|---|---|
| The handler asked (`cacheable` or `cacheable_trusted`) | |
| The method is `GET` | |
| The status is 200 or 304 | |
| No `Set-Cookie` header is present | |
| No `Cache-Control` value contains `private` or `no-store` (every value is checked, not only the first) | |
| The loaded session (`_session_data` assign) is absent or empty | yes |
| The request has no query string | yes |

304 counts because browsers merge a 304's headers into the stored 200 before the worker sees it.

### Worker rules

Only same-origin `GET` requests without a `Range` header are handled. Everything else goes to the network untouched.

**Navigations**

1. Ask the network. Use navigation preload where the browser has it.
2. If a saved copy exists and the network has not answered in 3000 ms, show the saved copy. The network reply, when it comes, still updates the saved copy.
3. When the server answers:

| Server response | Saved copy |
|---|---|
| 200 with `Bastion-Offline` exactly `cache` | Replaced |
| 5xx | Kept |
| Anything else, including a redirect, 401, 403, 404 and a 200 without the header | Deleted |

   The server's response is always what the visitor gets, whatever happens to the saved copy.
4. If the network fails: the saved copy, else the offline page.

A saved copy is served with ` data-bastion-page="saved"` inserted into its `<html` tag. Other headers are kept as stored, so a page's CSP still applies. The insert happens only when the `Content-Type` names UTF-8; any other page is served unchanged.

**Everything else**

| Request | Rule |
|---|---|
| A saved copy exists and is `immutable` | Serve it, no network |
| A saved copy exists and is not `immutable` | Network, raced against 3000 ms. No answer in time, or a failure: the saved copy |
| Otherwise | Network |

A network response is saved when it is a 200 of type `basic`, its `Cache-Control` has no `private` or `no-store`, its `Content-Type` is not `text/html`, and either it is `immutable` or the request is for a style, script, font or image. HTML is never stored in `bastion-assets`; an HTML URL in the precache list is skipped with a console warning. The offline page and precache entries are fetched without credentials.

**Caches**

| Cache | Contents | Limit |
|---|---|---|
| `bastion-shell-<version>` | The offline page | Deleted when a new version activates |
| `bastion-assets` | Precached URLs and saved subresources | 200 entries |
| `bastion-pages` | Saved pages | 50 entries |

- Every lookup uses `ignoreVary: true`.
- Every write deletes the entry first and then puts it, so `cache.keys()` lists the least recently written first in every browser. A hit in `bastion-assets` is rewritten the same way, so a stylesheet in daily use is not the first to go.
- A failed write (quota, `Vary: *`) is caught and ignored.
- The offline page is refetched once each time the worker starts, so a changed offline page reaches installed workers.

### Out of scope

- Offline writes, push notifications and Background Sync.
- Saving signed-in pages.
- Refreshing saved pages in the background.
- Client-mode island logic offline, beyond what already works.
- Enabling the PWA in scaffolded apps by default.
- forgepm changes: see `2026-12-22-forgepm-offline.md`.

## Global Constraints

- After every `.march` edit, run `forge check`.
- Module filenames stay unique across `lib/`.
- After editing any embedded file in `priv/js`, run `python3 scripts/gen_island_runtime.py`. The test "bundled island runtime" fails otherwise.
- `forge test --filter=X` matches a substring of the test or describe name, and passes when nothing matches. Every new `describe` in `test/test_pwa.march` starts with `Pwa`. To check the embedded files, use `--filter="bundled island runtime"`.
- No inline scripts or styles in anything Bastion generates here: the default CSP forbids them. No CSP change is needed.
- `/sw.js` is served from the site root with `Cache-Control: no-cache`.
- An app that does not add the plug behaves exactly as before, except for the form and island changes in Tasks 5 and 6.
- Exact names: header `Bastion-Offline`; attributes `data-bastion-page`, `data-bastion-connection`, `data-enhance-message`; events `bastion:connection`, `bastion:form-error`.

## Review Focus

1. **A page rendered for a signed-in visitor, on their second visit**, when no cookie is being set. It must not be saved. (Tests in Tasks 1 and 4.)
2. **A form POST that reached the server but whose reply was lost or came back as a 502** must not be sent twice. (Test in Task 5.)
3. **A deploy while a phone holds saved pages**: those pages must still open styled. (Test in Task 4.)
4. **A second visit to a page with an ETag** must not delete the saved copy. (Tests in Tasks 1 and 4.)
5. **A page that moves behind a login** must stop being available offline. (Test in Task 4.)

## File Structure

| File | Responsibility |
|---|---|
| Create `lib/pwa/pwa.march` | `Bastion.Pwa`: config, manifest, routes, head tags, `cacheable`, `seal` |
| Create `priv/js/bastion-sw.js` | The worker, reading its settings from `self.__BASTION_PWA` |
| Create `priv/js/bastion-pwa.js` | Page side: registers the worker and saves the first page |
| Modify `scripts/gen_island_runtime.py` | Embed the two new files and `form-enhance.js` |
| Modify `lib/http/bastion_server.march` | Call `Bastion.Pwa.seal` last |
| Modify `lib/islands/island_assets.march` | Serve `form-enhance.js` |
| Modify `priv/js/form-enhance.js`, `priv/js/march-islands.js` | Handle a lost connection |
| Create `test/test_pwa.march` | March unit tests |
| Create `e2e/fixtures/pwa_fixture.march`, `e2e/bastion-tests/flaky-proxy.ts`, `e2e/bastion-tests/pwa.spec.ts` | Browser tests against a real Bastion server |

---

### Task 1: `cacheable` and `seal`

**Files:**
- Create: `lib/pwa/pwa.march`, `test/test_pwa.march`
- Modify: `lib/http/bastion_server.march` (`run_after_send`)

**Interfaces:**
- Produces, in `Bastion.Pwa`:

```march
fn cacheable(conn : Conn) : Conn           -- sets the assign "_pwa_offline" to "strict"
fn cacheable_trusted(conn : Conn) : Conn   -- sets it to "trusted"
fn seal(conn : Conn) : Conn                -- adds "bastion-offline: cache" or returns conn unchanged
```

- [ ] **Step 1: Write the failing tests** in `test/test_pwa.march`, `describe "Pwa.seal"`. Build conns with `Bastion.Test.Conn.build_conn` and read `HttpServer.get_resp_header(c, "bastion-offline")`. Before `seal`, the header is always `None`.

| Conn | After `seal` |
|---|---|
| `cacheable`, `GET`, 200 | `Some("cache")` |
| `cacheable`, 304 | `Some("cache")` |
| `cacheable`, with a `set-cookie` header | `None` |
| `cacheable`, `Cache-Control: no-store` | `None` |
| `cacheable`, two `Cache-Control` headers, the older one `private` | `None` |
| `cacheable`, status 302, 404 or 500 | `None` |
| `cacheable`, method `POST` | `None` |
| `cacheable`, path `/p?x=1` | `None` |
| `cacheable`, session loaded with data in it, nothing changed (so no cookie is set) | `None` |
| `cacheable`, session loaded but empty | `Some("cache")` |
| `cacheable_trusted`, session with data, path `/p?x=1` | `Some("cache")` |
| `cacheable_trusted`, with a `set-cookie` header | `None` |
| neither called | `None` |

- [ ] **Step 2: Add the hook-order test:** a conn that goes through `Session.load`, `Session.put` and `cacheable_trusted`, then through the server's after-send path, ends with `None`. `run_after_send` is private; make it public with a doc string so the test covers the real path.
- [ ] **Step 3: Run** `forge test --filter="Pwa"`. Expected: FAIL, module missing.
- [ ] **Step 4: Implement.** In `run_after_send`, call `Bastion.Pwa.seal` on the result of the fold. `seal` reads the assign first, so other responses cost one lookup. Read the session through the same assign `Session` uses; if that name is private to `Session`, add a public `Session.is_empty(conn) : Bool` there instead of copying the string.
- [ ] **Step 5: Run** `forge check && forge test --filter="Pwa"`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(pwa): decide on the server which pages may be saved offline`.

### Task 2: Config, manifest and routes

**Files:**
- Modify: `lib/pwa/pwa.march`, `test/test_pwa.march`, `scripts/gen_island_runtime.py`, `test/test_island_runtime.march`
- Create: `priv/js/bastion-sw.js` and `priv/js/bastion-pwa.js`, each only a header comment for now

**Interfaces:**
- Consumes: `Bastion.Crypto.sha256`, `Bastion.JsonEscape.quote`, `Bastion.Html.escape`.
- Produces: an opaque `PwaConfig` type, and in `Bastion.Pwa`:

```march
fn config(name : String, short_name : String) : PwaConfig
fn with_colors(cfg : PwaConfig, theme : String, background : String) : PwaConfig  -- default "#ffffff" for both
fn with_icon(cfg : PwaConfig, src : String, sizes : String, mime : String) : PwaConfig  -- appends
fn with_start_url(cfg : PwaConfig, url : String) : PwaConfig                      -- default "/"
fn with_precache(cfg : PwaConfig, urls : List(String)) : PwaConfig                -- appends
fn with_assets_url(cfg : PwaConfig, prefix : String) : PwaConfig                  -- default "/assets"
fn with_offline_path(cfg : PwaConfig, path : String) : PwaConfig                  -- default "/_bastion/offline"
fn with_enabled(cfg : PwaConfig, on : Bool) : PwaConfig                           -- default true
fn manifest_json(cfg : PwaConfig) : String
fn worker_js(cfg : PwaConfig) : String
fn head_tags(cfg : PwaConfig) : String
fn plug(cfg : PwaConfig) : Conn -> Conn     -- same type as IslandAssets.plug
```

- Produces: the worker starts with `self.__BASTION_PWA = {"version":…,"offline":…,"precache":[…]};`, followed by `bastion-sw.js`. `version` is the first 8 hex digits of the SHA-256 of the offline path, precache list and worker source together.

**Routes** (`GET` only; anything else passes through):

| Path | Content-Type | Cache-Control |
|---|---|---|
| `/manifest.webmanifest` | `application/manifest+json` | `public, max-age=3600` |
| `/sw.js` | `application/javascript` | `no-cache` |
| `/_bastion/pwa.js` | `application/javascript` | `public, max-age=3600` |
| `/_bastion/offline` | `text/html; charset=utf-8` | `no-cache` |

- [ ] **Step 1: Write the failing tests**, all under describes that start with `Pwa`:
  - Each route returns 200 with the headers above. `POST /sw.js` and `GET /other` come back not halted.
  - The manifest parses with `Json.parse` and has `name`, `short_name`, `start_url`, `scope` `"/"`, `display` `"standalone"`, `theme_color`, `background_color` and `icons`. A name containing `"` and `<` survives the round trip.
  - `worker_js` gives the same version twice for one config, and a different version after `with_precache(cfg, ["/x.css"])`.
  - The precache list always contains `/_bastion/pwa.js`.
  - `head_tags` contains the manifest link, a `theme-color` meta tag and `<script src="/_bastion/pwa.js" defer></script>`, with attribute values escaped.
  - Disabled: `/sw.js` still returns 200 and its body contains `unregister`; `head_tags` is `""`; the other three routes pass through.
- [ ] **Step 2: Run** `forge test --filter="Pwa"`. Expected: FAIL.
- [ ] **Step 3: Embed the JS.** Add `bastion_sw`, `bastion_pwa` and `form_enhance` to `FILES` in the generator, run it, and add the three equality assertions to `test_island_runtime.march`.
- [ ] **Step 4: Implement the module.**
  - `plug` builds the four bodies once, when it is constructed.
  - The precache list is `/_bastion/pwa.js`, the configured URLs, and `<assets url>/<file>` for every value in `priv/static/assets/manifest.json` that does not end in `.map`. A missing or unreadable file adds nothing.
  - The built-in offline page is unstyled HTML: title and heading "You're offline", text "This page hasn't been saved on this device. Check your connection and try again.", and a link to the start URL.
  - The disabled worker has no `fetch` handler. On `install` it calls `skipWaiting()`. On `activate` it deletes every cache whose name starts with `bastion-` and then calls `self.registration.unregister()`.
- [ ] **Step 5: Run** `forge check && forge test --filter="Pwa" && forge test --filter="bundled island runtime"`. Expected: PASS, with a non-zero test count for both.
- [ ] **Step 6: Commit** `feat(pwa): serve the manifest, worker and offline page`.

### Task 3: Browser test harness

This comes before the worker, so that Task 4 can be written test-first.

**Files:**
- Create: `e2e/fixtures/pwa_fixture.march`, `e2e/bastion-tests/flaky-proxy.ts`, `e2e/bastion-tests/pwa.spec.ts`
- Modify: `e2e/server/bastion.sh`, `e2e/playwright.bastion.config.ts`, `.github/workflows/ci.yml`

**Interfaces:**
- Produces: `startProxy(targetPort: number): Promise<{ url: string; mode(m: 'up' | 'down' | 'hang'): void; close(): Promise<void> }>`, a TCP proxy on a free `localhost` port.
  - `down` destroys every open socket and refuses new ones.
  - `hang` stops forwarding on every open socket, and accepts new connections without forwarding them.
  - Tests use this instead of `context.setOffline`, because it can also simulate a stalled connection and does not depend on how each browser applies `setOffline` to workers.
- Produces: `PwaFixture.wrap(handler)`, which serves the routes below and passes everything else to `handler`.

| Fixture route | Response |
|---|---|
| `/pwa/public` | `cacheable`; an ETag that changes with the body; includes `head_tags`, links `/pwa/style-aaaaaaaa.css` and `/pwa/short.css`, and shows a count that rises on every render |
| `/pwa/style-aaaaaaaa.css` | `immutable`; sets `body` color to `rgb(1, 2, 3)`. It is in the precache list. |
| `/pwa/short.css` | `public, max-age=1`; sets `body` background to `rgb(4, 5, 6)` |
| `/pwa/signed-in` | `cacheable`; shows a name read from the session. `?login=1` writes that name to the session first. |
| `/pwa/unmarked` | Not marked |
| `/pwa/state?gone=1`, `?login_wall=1`, `?version=2`, `?disable=1`, `?reset=1` | Switches: `/pwa/public` answers 404; `/pwa/public` answers a 302 to `/pwa/unmarked`; `/sw.js` serves a config with one more precache URL; `/sw.js` serves the disabled config; everything back to normal and the POST count to 0 |
| `/pwa/form`, `/pwa/get-form` | A `data-enhance` form that posts to `/pwa/submit`; one with `method="get"` and action `/pwa/echo` |
| `/pwa/submit`, `/pwa/submits`, `/pwa/echo` | Counts POSTs (`?fail=1` counts, then answers 502); returns the count; returns the query string as HTML |

The fixture config also precaches `/pwa/missing.css`, which is a 404.

- [ ] **Step 1: Write the proxy and fixture.** `bastion.sh` copies the fixture into the app's `lib/`, and uses `sed` to replace `handler, Bastion.default_opts(port)` in the generated main module with `PwaFixture.wrap(handler), Bastion.default_opts(port)`. It then greps for `PwaFixture` and exits 1 if the edit did not apply.
- [ ] **Step 2: Write one smoke test:** through the proxy, `/pwa/public` loads in `up` mode, and `page.goto` rejects in `down` mode (no worker exists yet).
- [ ] **Step 3: Configure Playwright.** `workers: 1`, so the Chromium and WebKit projects never run at the same time against the one server. Chromium runs every spec; WebKit runs only `pwa.spec.ts`. Every PWA test starts by calling `/pwa/state?reset=1`. CI installs `chromium webkit`.
- [ ] **Step 4: Run** `cd e2e && npm run test:bastion`. Expected: PASS, including the existing tests.
- [ ] **Step 5: Commit** `test(pwa): add an e2e fixture and a flaky proxy`.

### Task 4: The service worker and registration script

**Files:**
- Modify: `priv/js/bastion-sw.js`, `priv/js/bastion-pwa.js`, `e2e/bastion-tests/pwa.spec.ts`; regenerate `lib/islands/island_runtime_js.march`

**Interfaces:**
- Consumes: `self.__BASTION_PWA` (Task 2), the fixture and proxy (Task 3).
- Produces: the worker message `{type: 'bastion-save', page, assets}`, which fetches and saves those URLs under the normal rules.

- [ ] **Step 1: Write the failing tests.** Each waits for `navigator.serviceWorker.ready`. "Saved" means the test waited until the URL appeared in the named cache; no test relies on something merely being absent.
  1. The first page ever visited opens in `down` mode without a second visit. It still has color `rgb(1, 2, 3)` and background `rgb(4, 5, 6)` after waiting 2 s for `short.css` to expire from the HTTP cache, and it has `data-bastion-page="saved"`.
  2. Visit `/pwa/public` (wait until saved), then `/pwa/unmarked`. In `down` mode `/pwa/unmarked` shows "You're offline".
  3. Visit `/pwa/signed-in?login=1`, then `/pwa/signed-in` twice more while the worker controls the page. Then visit `/pwa/public` and wait until it is saved. `bastion-pages` holds no `/pwa/signed-in` entry, and in `down` mode it shows "You're offline".
  4. In `hang` mode, the saved `/pwa/public` appears after at least 3 s and within 6 s.
  5. Back in `up` mode, `/pwa/public` shows a new count and has no `data-bastion-page`.
  6. Visit `/pwa/public` three times in `up` mode. It is still in `bastion-pages` (the ETag case).
  7. After `/pwa/public` answers 404 once, `down` mode shows the offline page. The same after it answers a 302 once (`login_wall`).
  8. The worker reaches `activated` despite `/pwa/missing.css`.
  9. After `/pwa/state?version=2` and `registration.update()`, the new worker activates, the old `bastion-shell-*` cache is gone, and `/pwa/public` still opens with color `rgb(1, 2, 3)` in `down` mode.
  10. After `/pwa/state?disable=1` and `registration.update()`, no `bastion-*` cache and no registration remain.
- [ ] **Step 2: Run** `npm run test:bastion`. Expected: these fail.
- [ ] **Step 3: Implement the worker** from the "Worker rules" section.
  - `install`: the offline page must be saved for the install to succeed. Fetch every precache URL separately into `bastion-assets` and log failures. Then `skipWaiting()`.
  - `activate`: delete other `bastion-shell-*` caches, enable navigation preload if `registration.navigationPreload` exists, then `clients.claim()`.
  - A navigation request arrives with `redirect: 'manual'`. Return the server's response as it is, including an `opaqueredirect`.
  - Never save a response that is `redirected` or not of type `basic`.
- [ ] **Step 4: Implement `bastion-pwa.js`.**
  - Register `/sw.js` after `load`. Do nothing if `serviceWorker` is unavailable.
  - Once a worker is ready, if the page had no controller when it loaded, send `bastion-save` with `location.href` and the same-origin URLs from `performance.getEntriesByType('resource')` whose `initiatorType` is `link`, `script`, `css` or `img`. Without this, the first page visited would not be available offline.
- [ ] **Step 5: Regenerate, then run** `forge test --filter="bundled island runtime"` and `npm run test:bastion`. Expected: PASS in Chromium and WebKit.
- [ ] **Step 6: Commit** `feat(pwa): serve saved pages when the network fails`.

### Task 5: Forms keep their input when the request fails

`form-enhance.js` is documented but no Bastion route serves it, so apps have to copy it by hand. This task serves it as well.

**Files:**
- Modify: `priv/js/form-enhance.js`, `lib/islands/island_assets.march`, `test/test_island_assets_url.march`, `e2e/bastion-tests/pwa.spec.ts`; regenerate the runtime module

**Interfaces:**
- Produces: `GET /_bastion/form-enhance.js`, sent with `public, max-age=3600`.
- Produces: a cancelable `bastion:form-error` event on the form, with `detail: { reason: 'network' | 'server', status }`. Cancelling it suppresses the built-in message.

**Behavior after this task:**

| Case | Today | After |
|---|---|---|
| `fetch` rejects (offline, reply lost) | Full-page resubmit | Message; nothing resent |
| Status 500 or above | Full-page resubmit | Message; nothing resent; the response body is logged with `console.error` |
| `method="get"` form (explicit) | Works only through the resubmit fallback, because `fetch` rejects a GET with a body | Not enhanced: the browser submits it normally |
| Action on another origin | Works only through the same fallback | Not enhanced: the browser submits it normally |

- [ ] **Step 1: Write the failing tests.**
  - March: the new route returns the script with the header above.
  - Browser, offline: load `/pwa/form`, fill it, switch to `down`, submit. The URL and field value are unchanged, the submit button is enabled, and one `[data-enhance-message][role=alert]` contains the network message. Submitting again still leaves one message. After `up`, one submit makes `/pwa/submits` read 1 and removes the message.
  - Browser, reply lost: a submit whose reply is dropped (Playwright's `route.fetch()` followed by `route.abort()`) leaves `/pwa/submits` at 1.
  - Browser, 502: a submit to `/pwa/submit?fail=1` leaves `/pwa/submits` at 1 and shows the server message.
  - Browser, GET: submitting `/pwa/get-form` with a field `q=a b` navigates, by the browser's own submit, to `/pwa/echo`, which shows `q=a+b`; no message.
- [ ] **Step 2: Run both suites.** Expected: FAIL.
- [ ] **Step 3: Implement.** Treat only a rejected `fetch` or body read as a network failure, so that an error in `replaceTarget` is no longer mistaken for one. Add the message as the form's first child unless the event is cancelled, and remove any earlier message at the start of each submit. `form.submit()` is no longer called anywhere. Exact messages:
  - Network: "Couldn't reach the server, so this may not have been saved. Check your connection and try again."
  - Server: "The server had a problem, so this may not have been saved. Try again in a moment."
- [ ] **Step 4: Regenerate and run both suites.** Expected: PASS.
- [ ] **Step 5: Commit** `fix(forms): never resubmit a form after a failed request`.

### Task 6: Islands reconnect promptly and report their state

**Files:**
- Modify: `priv/js/march-islands.js`, `e2e/tests/islands.spec.ts`; regenerate the runtime module

**Interfaces:**
- Produces: `<html data-bastion-connection="…">`, and a `bastion:connection` event on `document` with `detail: { state }`, fired only when the state changes.

| State | When |
|---|---|
| `connected` | The socket is open |
| `offline` | The browser reported `offline`. This wins over the two below until `online` fires. |
| `reconnecting` | The socket closed uncleanly and a retry is pending |
| `closed` | The server closed the socket cleanly. No retry happens, as today. |

- [ ] **Step 1: Write the failing tests** beside the existing "Offline reconnect" tests, using the `/reconnect` page:
  - After a forced close the attribute is `reconnecting`; after reconnecting it is `connected`. Each change fires one event.
  - With `_reconnectAttempts` set to 10 before a forced close (a wait of about 30 s), dispatching `online` on `window` reconnects within 1 s. The same holds for `visibilitychange` while the page is visible.
  - Dispatching `online` while the socket is open replaces it with a new one, and the page ends with exactly one open socket and its island state intact.
  - Dispatching `visibilitychange` while connected, after less than 30 s hidden, does not open a new socket. After 30 s or more hidden it replaces the socket. The test sets the runtime's hidden-since timestamp directly instead of waiting.
  - Dispatching `pageshow` with `persisted: true` replaces the socket.
  - Dispatching `offline` sets the attribute to `offline`, and a forced close after that leaves it `offline`.
- [ ] **Step 2: Run** `cd e2e && npm test`. Expected: the new tests fail.
- [ ] **Step 3: Implement** `_setConnection(state)` and `_reconnectNow()`, with listeners added in `bindGlobalEvents`.
  - `_reconnectNow` clears the timer, resets the attempt count, removes the old socket's handlers before closing it (so its `onclose` cannot schedule a second reconnect), sets `wsReady` to false, and calls `connectWebSocket()`. Messages sent in between are queued as they are today.
  - The 30 s rule exists because iOS can suspend a page and leave a socket that still reads as open.
- [ ] **Step 4: Regenerate, then run** `npm test`, `npm run test:bastion` and `forge test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(islands): reconnect as soon as the network returns`.

### Task 7: Documentation and full verification

**Files:**
- Create: `specs/pwa.md`
- Modify: `specs/README.md`, `specs/features.md`, `CLAUDE.md` (`lib/pwa/` in the layout), `CHANGELOG.md`

- [ ] **Step 1: Write `specs/pwa.md`** from the Design section, plus:
  - A setup example: the plug goes before `Static.serve`, `head_tags` in the layout, `cacheable` in a public handler. Mark the start URL, or the installed app opens on the offline page.
  - An app that calls `HttpServer.listen` directly must call `Bastion.Pwa.seal` as the last step of its handler.
  - When to use `cacheable_trusted`, with the warning that the app then owns two rules: the page must not depend on the session, and the set of query strings must be bounded.
  - Turn it on only in production. In development a worker can keep serving old files.
  - To remove the PWA, deploy `with_enabled(cfg, false)` and leave it there long enough for returning visitors to pick it up.
  - On iOS, Safari can delete a site's saved data after about 7 days without a visit unless the site is on the Home Screen, and a Home Screen app keeps its own saved data, separate from Safari's.
  - A CSS example for the `data-bastion-page` and `data-bastion-connection` attributes.
- [ ] **Step 2: Changelog.** List the PWA module, and list the form changes separately as behavior changes, using the table in Task 5.
- [ ] **Step 3: Run everything:** `forge check`, `forge lint --strict`, `forge test`, `ci/check_new_app.sh`, `cd e2e && npm test && npm run test:bastion`. Expected: all pass.
- [ ] **Step 4: Check on real phones.** On an iPhone and an Android phone, over HTTPS: install to the Home Screen, visit two pages, turn on airplane mode, reopen from the icon. Then leave the app in the background for a minute with the network back on, return, and confirm an island responds. Record the results in `specs/pwa.md`. This step needs a person.
- [ ] **Step 5: Commit** `docs(pwa): describe offline support`.

---

## What the review changed

| First draft | Problem found | Now |
|---|---|---|
| `cacheable` sent the header; `seal` added a second value to cancel it | An app that never ran `seal` saved everything it marked | Only `seal` sends the header |
| `seal` refused responses that set a cookie | A signed-in page sets no cookie on the second visit, so it was saved then | `seal` also refuses when the session has data |
| `seal` refused every status but 200 | A 304 on a repeat visit deleted the saved copy (seen in Chromium and Firefox) | 304 is allowed |
| Precached assets lived in the versioned cache | A deploy deleted them, leaving saved pages unstyled | Assets live in one unversioned cache |
| Only `immutable` files were saved | Short-lived CSS and Bastion's own scripts were missing offline | Styles, scripts, fonts and images are saved too |
| Saved pages were deleted on 404 and 410 | A page moved behind a login stayed available | Anything but a marked 200 or a 5xx deletes it |
| Forms resubmitted on a network error or 5xx | A POST could be sent twice; removing only the first case would have broken GET forms | Never resubmitted; GET forms are left to the browser |
| The page asked the worker whether it was a saved copy | The worker forgets when the browser stops it | The worker writes the attribute into the saved HTML |
| Eviction relied on `cache.keys()` order | Safari keeps the original position on rewrite | Entries are deleted before they are rewritten |
| Tab return reconnected only if a retry was pending | iOS can leave a dead socket that looks open | Also after 30 s hidden, and on `pageshow` |
| One test swapped the worker with `context.route` | No browser routes worker updates that way | A fixture switch serves a second config |
| `--filter="IslandRuntime"` | Matched no test, so the step passed with nothing run | `--filter="bundled island runtime"` |
| A saved subresource that was not `immutable` waited for the network | On a stalled network a saved page stayed unstyled | It is raced against 3000 ms |
| The offline page and precache entries were fetched with cookies | The next user of the browser could see a signed-in visitor's page | Fetched without credentials |
| Any saved response type could enter `bastion-assets` | A page could be stored without its mark | `text/html` is never an asset |
| `data-enhance` GET forms were fetched with a query string | The reply replaced the form with a whole page and the address bar did not change | Explicit `method="get"` forms are left to the browser |
| Browser scripts were hand-written JavaScript | The user asked for them to be written in March | Built from March by `scripts/build_march_js.py` (Tasks 8 and 9) |

---

### Task 8: Build the service worker from March

Added after Task 6, at the user's request ("rewrite those js files as march code that gets built to js"). It runs before Task 7 so the docs describe the final build. Scope: the service worker only. `bastion-pwa.js` and `form-enhance.js` stay hand-written, because they load on every page and March's JS output for even a small module is about 430 KB.

**What was measured first** (scratch spike, pinned toolchain `main-3e39526c`):
- `march --target js -o out/x.mjs x.march` emits an ES module plus `march_runtime.mjs`. A 30-line module came to 347 KB + 81 KB (37 + 25 KB gzipped): the whole standard library is emitted.
- `extern "./host.mjs" : Cap(IO.Foreign) do fn f(...) : T = "jsName" end` binds a JS module. A `blocking fn` extern is awaited, and every March function that reaches one becomes `async`.
- A March closure passed to JS is an object, called as `f._0(f, arg)`.
- The output ends with a top-level `await main();`. Chromium and Firefox refuse a service worker with top-level await; with that line changed to `main();` a module worker ran in Chromium, WebKit and Firefox.

**Files:**
- Create: `lib/pwa/pwa_rules.march` (`Bastion.PwaRules`: the pure decisions, compiled natively for tests and to JS for the worker), `test/test_pwa_rules.march`
- Create: `priv/march/bastion_sw.march` (the worker's entry: registers handlers and drives each request), `priv/march/bastion_sw_host.mjs` (the only hand-written JavaScript: thin bindings to `caches`, `fetch`, timers, `clients`, `registration`, events)
- Create: `scripts/build_sw.py` (compiles, post-processes, writes `priv/js/bastion-sw.js`; `--check` exits non-zero when the committed file is stale)
- Modify: `priv/js/bastion-sw.js` becomes generated output with a "generated, do not edit" header; regenerate `lib/islands/island_runtime_js.march`; `.github/workflows/ci.yml` runs `scripts/build_sw.py --check`; `lib/pwa/pwa.march` only if `/sw.js` needs it (below)

**Requirements:**
- Every decision the worker makes is March: which requests it handles; what a server answer does to a saved page (save, keep, delete); whether an asset may be saved; whether a saved asset is served without the network; the marker inserted into a saved page; cache names, the 50 and 200 limits, the 3000 ms figure; what is precached. The host module makes no decisions: each export is one browser operation.
- `/sw.js` stays one self-contained classic script if that can be done soundly (the build script joins the compiled module, the March runtime and the host module, removing `import`/`export` and the top-level `await`). If it cannot, serve a module worker whose imports are absolute `/_bastion/...` paths and register it with `type: "module"`; say which and why in the report.
- `/sw.js` answers a conditional request with 304 (an `ETag` and `If-None-Match`), so a browser's update check does not download the file again. Test it in `test/test_pwa.march`.
- The worker keeps no state in memory that a rule depends on.
- The gate: every test in `e2e/bastion-tests/pwa.spec.ts` passes in Chromium and WebKit with no assertion changed or removed. The disabled worker stays the small hand-written string in `pwa.march`.
- Report the size of `/sw.js`, raw and gzipped, before and after.

- [ ] **Step 1:** Write `test/test_pwa_rules.march` (describes start with `Pwa`) for the pure rules, from the Worker rules section and the two later rulings (saved subresources get the 3000 ms limit; `text/html` is never an asset). Run: FAIL.
- [ ] **Step 2:** Implement `Bastion.PwaRules`. Run: PASS.
- [ ] **Step 3:** Write the worker entry, the host module and the build script; generate `priv/js/bastion-sw.js`; regenerate the embedded runtime.
- [ ] **Step 4:** Run `forge check`, `forge test`, `npm run test:bastion`. Expected: PASS, same counts as before plus the new March tests.
- [ ] **Step 5:** Commit `feat(pwa): build the service worker from March`.

---

### Task 9: Build the page script and the form script from March

The user chose to port all three scripts. This task ports `bastion-pwa.js` and `form-enhance.js`, and makes the shared build remove code the scripts never reach, because these two load on every page.

**Files:**
- Create: `lib/view/form_rules.march` (`Bastion.FormRules`: the pure decisions of the form script), `test/test_form_rules.march`
- Create: `priv/march/form_enhance.march`, `priv/march/form_enhance_host.mjs`, `priv/march/bastion_pwa.march`, `priv/march/bastion_pwa_host.mjs`
- Rename: `scripts/build_sw.py` becomes `scripts/build_march_js.py`, building all three scripts; `--check` covers all three; update `.github/workflows/ci.yml`
- Modify: `priv/js/form-enhance.js` and `priv/js/bastion-pwa.js` become generated output with a "generated, do not edit" header; regenerate `lib/islands/island_runtime_js.march`

**Requirements:**
- Behaviour is unchanged. The gate is every existing browser test, with no assertion changed or removed: `e2e/bastion-tests/pwa.spec.ts` in Chromium and WebKit, and any test in `e2e/tests` that loads either script.
- Every decision is March: which forms are enhanced (explicit `method="get"` and cross-origin actions are left to the browser; no `method` is a POST), what counts as a redirect, a validation answer, a server failure or a network failure, the two exact messages, when the form is re-enabled, when the worker is registered and what the page asks it to save. Each host export is one browser operation.
- Each output stays one self-contained classic script, loadable with a plain `<script src>` and allowed by the default CSP.
- The build removes top-level declarations that the entry point cannot reach, for all three scripts, by following references from the entry point through the joined output. A wrongly removed declaration must fail the build or a test, not fail at run time in a browser: after stripping, the build checks that every identifier the kept code references at top level is still declared.
- The name-clash guard, the argument check and the reproducibility rules of the worker build apply to all three.
- No `else if` in new March; use the cond form of `match`.
- Report, for each of the three scripts, the size raw and gzipped: hand-written, compiled before stripping, compiled after stripping. If a script loaded on every page is still above 20 KB gzipped, list what remains and why.

- [ ] **Step 1:** Write `test/test_form_rules.march` (describes start with `Form rules`). Run: FAIL.
- [ ] **Step 2:** Implement `Bastion.FormRules`. Run: PASS.
- [ ] **Step 3:** Generalise the build script and add the stripping pass. Rebuild the worker with it: `npm run test:sw` and the worker browser tests still pass.
- [ ] **Step 4:** Port the two scripts; regenerate.
- [ ] **Step 5:** Run `forge check`, `forge test`, `npm test`, `npm run test:sw`, `npm run test:bastion`. Expected: PASS.
- [ ] **Step 6:** Commit `feat(pwa): build the page and form scripts from March; strip unreached code`.
