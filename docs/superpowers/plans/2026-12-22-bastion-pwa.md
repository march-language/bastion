# Bastion PWA Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Bastion app can opt in to staying usable in a mobile browser when the connection drops: visited public pages still open, forms keep their input, and islands reconnect promptly.

**Architecture:** A new `Bastion.Pwa` plug serves a web manifest, a service worker, a small registration script and an offline page. The worker saves a page only if the server marked it with a response header, and `BastionServer` withdraws that mark from any response that sets a cookie. Separately, the island runtime and `form-enhance.js` learn to handle a lost connection.

**Tech Stack:** March (toolchain pinned in `.march-version`), plain JavaScript (no build step), Service Worker and Cache APIs, Playwright.

**Spec:** the "Design" section below. There is no separate spec document; Task 7 turns this section into `specs/pwa.md`.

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

1. **Saving a page is opt-in per response.** The worker saves an HTML page only when the response has `Bastion-Offline: cache`. Apps set it with `Bastion.Pwa.cacheable(conn)`, and only on pages that are identical for every visitor.
2. **The server enforces cookie safety, not the worker.** Browsers hide `Set-Cookie` from service workers (checked in Chromium and Firefox: `headers.get('set-cookie')` is `null`). `Session.load` also registers a hook that writes the cookie *after* the handler returns, so a plug would run too early. The check goes at the end of `BastionServer.run_after_send`.
3. **Forms are never queued for later.** CSRF tokens expire, a login or admin action replayed later is wrong, and Safari has no Background Sync.
4. **There is an off switch.** An installed worker outlives the deploy that shipped it. With `with_enabled(cfg, false)`, `/sw.js` serves a worker that deletes Bastion's caches and unregisters itself. Removing the plug does not do this.
5. **Old fingerprinted assets survive a deploy.** Saved pages link the previous deploy's CSS and JS, so the asset cache is shared across versions and trimmed by count.

### Worker rules

Only same-origin `GET` requests are handled. Everything else goes to the network untouched.

| Request | Rule |
|---|---|
| Navigation | Network, with a 3000 ms limit that applies only if a saved copy exists. On network failure: saved copy, then offline page. Server responses, including 5xx, are passed through. |
| Subresource whose saved copy is `immutable` | Saved copy, no network |
| Any other subresource | Network. Save it if its `Cache-Control` contains `immutable`. On failure: saved copy, else the error. |

| Cache | Contents | Limit |
|---|---|---|
| `bastion-shell-<version>` | Offline page and configured precache URLs | Deleted when a new version activates |
| `bastion-assets` | `immutable` responses | 200 entries, oldest removed first |
| `bastion-pages` | Pages marked `cache` | 50 entries, oldest removed first |

A saved page is deleted when its URL later answers 404 or 410, or carries a `Bastion-Offline` value containing the token `no`.

### Out of scope

- Offline writes, push notifications and Background Sync.
- Saving signed-in pages.
- Client-mode island logic offline, beyond what already works.
- Enabling the PWA in scaffolded apps by default.
- forgepm changes: see "After this plan".

## Global Constraints

- After every `.march` edit, run `forge check`.
- Module filenames stay unique across `lib/`.
- After editing any embedded file in `priv/js`, run `python3 scripts/gen_island_runtime.py`. `test/test_island_runtime.march` fails otherwise.
- No inline scripts or styles in anything Bastion generates here: the default CSP forbids them. No CSP change is needed; `worker-src 'self' blob:` already allows `/sw.js`.
- `/sw.js` is served from the site root with `Cache-Control: no-cache`.
- An app that does not add the plug behaves exactly as before, except for the form and island changes in Tasks 5 and 6.
- Exact names: header `Bastion-Offline`; attributes `data-bastion-page`, `data-bastion-connection`, `data-enhance-message`; events `bastion:connection`, `bastion:form-error`.

## Review Focus

1. **A page marked cacheable that also starts a session** must never be saved. Someone else using the phone could see it. (Test in Task 1, end to end in Task 4.)
2. **A form POST that reached the server but whose reply was lost** must not be sent twice. Today's fallback resubmits it. (Test in Task 5.)
3. **A deploy while a phone holds saved pages**: those pages must still open styled. (Test in Task 4.)
4. **One missing precache URL** must not stop the worker installing. `cache.addAll` fails as a whole, so it is not used. (Test in Task 4.)
5. **Switching from Wi-Fi to cellular** can leave a socket that looks open but is dead. The `online` event must replace it. (Test in Task 6.)

## File Structure

| File | Responsibility |
|---|---|
| Create `lib/pwa/pwa.march` | `Bastion.Pwa`: config, manifest, routes, head tags, page marking, `seal` |
| Create `priv/js/bastion-sw.js` | The worker, reading its settings from `self.__BASTION_PWA` |
| Create `priv/js/bastion-pwa.js` | Page side: registers the worker, saves the first page, sets `data-bastion-page` |
| Modify `scripts/gen_island_runtime.py` | Embed the two new files and `form-enhance.js` |
| Modify `lib/http/bastion_server.march` | Call `Bastion.Pwa.seal` last |
| Modify `lib/islands/island_assets.march` | Serve `form-enhance.js` |
| Modify `priv/js/form-enhance.js`, `priv/js/march-islands.js` | Handle a lost connection |
| Create `test/test_pwa.march` | March unit tests |
| Create `e2e/fixtures/pwa_fixture.march`, `e2e/bastion-tests/flaky-proxy.ts`, `e2e/bastion-tests/pwa.spec.ts` | Browser tests against a real Bastion server |

---

### Task 1: Mark pages, and withdraw the mark when a cookie is set

**Files:**
- Create: `lib/pwa/pwa.march`, `test/test_pwa.march`
- Modify: `lib/http/bastion_server.march` (`run_after_send`)

**Interfaces:**
- Produces: `Bastion.Pwa.cacheable(conn) : Conn` adds `bastion-offline: cache`.
- Produces: `Bastion.Pwa.seal(conn) : Conn` adds `bastion-offline: no` to a marked response that must not be saved, and returns any other conn unchanged.

`put_resp_header` prepends and never replaces, so a sealed response sends both values and the browser joins them as `no, cache`. The worker therefore saves only when the value is exactly `cache`.

- [ ] **Step 1: Write the failing tests** in `test/test_pwa.march`, `describe "Pwa.seal"`, building conns with `Bastion.Test.Conn.build_conn` and reading `HttpServer.get_resp_header(c, "bastion-offline")`:

| Test | Expected |
|---|---|
| marked, `GET`, 200, no cookie | `Some("cache")` |
| marked, with a `set-cookie` header | `Some("no")` |
| marked, `Cache-Control` contains `no-store` or `private` | `Some("no")` |
| marked, status 302 or 500 | `Some("no")` |
| marked, method `POST` | `Some("no")` |
| not marked, with a cookie | `None` |

- [ ] **Step 2: Add the hook-order test:** a conn that goes through `Session.load`, `Session.put` and `cacheable`, then through the server's after-send path, ends as `Some("no")`. `run_after_send` is private; make it public with a doc string so the test covers the real path.
- [ ] **Step 3: Run** `forge test --filter="Pwa"`. Expected: FAIL, module missing.
- [ ] **Step 4: Implement** both functions. In `run_after_send`, call `Bastion.Pwa.seal` on the result of the fold. `seal` looks for the marker first, so unmarked responses cost one header scan.
- [ ] **Step 5: Run** `forge check && forge test --filter="Pwa"`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(pwa): mark pages that may be saved offline`.

### Task 2: Config, manifest and routes

**Files:**
- Modify: `lib/pwa/pwa.march`, `test/test_pwa.march`, `scripts/gen_island_runtime.py`, `test/test_island_runtime.march`
- Create: `priv/js/bastion-sw.js` and `priv/js/bastion-pwa.js`, each only a header comment for now

**Interfaces:**
- Consumes: `IslandAssets.runtime_version() : String`, `Bastion.Crypto.sha256`, `Bastion.JsonEscape.quote`, `Bastion.Html.escape`.
- Produces: an opaque `PwaConfig` type, and in `Bastion.Pwa`:

```march
fn config(name : String, short_name : String) : PwaConfig
fn with_colors(cfg : PwaConfig, theme : String, background : String) : PwaConfig  -- default "#ffffff" for both
fn with_icon(cfg : PwaConfig, src : String, sizes : String, mime : String) : PwaConfig  -- appends
fn with_precache(cfg : PwaConfig, urls : List(String)) : PwaConfig                -- appends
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

- [ ] **Step 1: Write the failing tests:**
  - Each route returns 200 with the headers above. `POST /sw.js` and `GET /other` come back not halted.
  - The manifest parses with `Json.parse` and has `name`, `short_name`, `start_url` `"/"`, `scope` `"/"`, `display` `"standalone"`, `theme_color`, `background_color` and `icons`. A name containing `"` and `<` survives the round trip.
  - `worker_js` gives the same version twice for one config, and a different version after `with_precache(cfg, ["/x.css"])`.
  - `head_tags` contains the manifest link, a `theme-color` meta tag and `<script src="/_bastion/pwa.js" defer></script>`, with attribute values escaped.
  - Disabled: `/sw.js` still returns 200 and its body contains `unregister`; `head_tags` is `""`; the other three routes pass through.
- [ ] **Step 2: Run** `forge test --filter="Pwa"`. Expected: FAIL.
- [ ] **Step 3: Embed the JS.** Add `bastion_sw`, `bastion_pwa` and `form_enhance` to `FILES` in the generator, run it, and add the three equality assertions to `test_island_runtime.march`.
- [ ] **Step 4: Implement the module.**
  - `plug` builds the four bodies once, when it is constructed.
  - The precache list is the configured URLs, plus `/_bastion/islands.js?v=<runtime_version>`, plus `/assets/<file>` for every value in `priv/static/assets/manifest.json` that does not end in `.map`. A missing or unreadable file adds nothing.
  - The built-in offline page is unstyled HTML: title and heading "You're offline", text "This page hasn't been saved on this device. Check your connection and try again.", and a link to `/`.
  - The disabled worker, on `activate`, deletes every cache whose name starts with `bastion-` and then calls `self.registration.unregister()`.
- [ ] **Step 5: Run** `forge check && forge test --filter="Pwa" && forge test --filter="IslandRuntime"`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(pwa): serve the manifest, worker and offline page`.

### Task 3: Browser test harness

This comes before the worker, so that Task 4 can be written test-first.

**Files:**
- Create: `e2e/fixtures/pwa_fixture.march`, `e2e/bastion-tests/flaky-proxy.ts`, `e2e/bastion-tests/pwa.spec.ts`
- Modify: `e2e/server/bastion.sh`, `e2e/playwright.bastion.config.ts`, `.github/workflows/ci.yml`

**Interfaces:**
- Produces: `startProxy(targetPort: number): Promise<{ url: string; mode(m: 'up' | 'down' | 'hang'): void; close(): Promise<void> }>`, a TCP proxy on a free `localhost` port. `down` destroys open sockets and refuses new ones. `hang` accepts connections and never replies. Tests use this instead of `context.setOffline` because it can also simulate a stalled connection, and it doesn't depend on how each browser applies `setOffline` to workers.
- Produces: `PwaFixture.wrap(handler)`, which serves the routes below and passes everything else to `handler`.

| Fixture route | Response |
|---|---|
| `/pwa/public` | Marked cacheable; includes `head_tags`, a link to `/pwa/style-aaaaaaaa.css`, and a count that rises on every render |
| `/pwa/style-aaaaaaaa.css` | `immutable`; sets `body` color to `rgb(1, 2, 3)` |
| `/pwa/private` | Marked cacheable, but also writes to the session |
| `/pwa/unmarked` | Not marked |
| `/pwa/gone?on=1` | Switches `/pwa/public` to 404; `?on=0` switches it back |
| `/pwa/disable?on=1` | Switches `/sw.js` to the disabled config; `?on=0` switches it back |
| `/pwa/form` | A `data-enhance` form that posts to `/pwa/submit` |
| `/pwa/submit`, `/pwa/submits` | Counts POSTs; returns the count |

The fixture config precaches `/pwa/missing.css`, which is a 404.

- [ ] **Step 1: Write the proxy and fixture.** `bastion.sh` copies the fixture into the app's `lib/`, and uses `sed` to replace `handler, Bastion.default_opts(port)` in the generated main module with `PwaFixture.wrap(handler), Bastion.default_opts(port)`. It then greps for `PwaFixture` and exits 1 if the edit did not apply.
- [ ] **Step 2: Write one smoke test:** through the proxy, `/pwa/public` loads in `up` mode, and `page.goto` rejects in `down` mode (no worker exists yet).
- [ ] **Step 3: Add projects.** Chromium runs every spec; WebKit runs only `pwa.spec.ts`. The PWA tests run serially, because the fixture has shared switches. CI installs `chromium webkit`.
- [ ] **Step 4: Run** `cd e2e && npm run test:bastion`. Expected: PASS, including the existing tests.
- [ ] **Step 5: Commit** `test(pwa): add an e2e fixture and a flaky proxy`.

### Task 4: The service worker and registration script

**Files:**
- Modify: `priv/js/bastion-sw.js`, `priv/js/bastion-pwa.js`, `e2e/bastion-tests/pwa.spec.ts`; regenerate `lib/islands/island_runtime_js.march`

**Interfaces:**
- Consumes: `self.__BASTION_PWA` (Task 2), the fixture and proxy (Task 3).
- Produces: worker messages. `{type: 'bastion-save', page, assets}` saves URLs under the normal rules. `{type: 'bastion-was-saved'}`, sent with a `MessagePort`, replies `true` if this client's document came from a cache.

- [ ] **Step 1: Write the failing tests.** Each waits for `navigator.serviceWorker.ready` and for the save to finish.
  1. The first page ever visited opens in `down` mode without a second visit, still has color `rgb(1, 2, 3)`, and has `data-bastion-page="saved"`.
  2. `/pwa/unmarked` and `/pwa/private`, once visited, show "You're offline" in `down` mode.
  3. In `hang` mode, the saved `/pwa/public` appears after at least 3 s and within 6 s.
  4. Back in `up` mode, `/pwa/public` shows a new count and has no `data-bastion-page`.
  5. After `/pwa/public` answers 404 once, `down` mode shows the offline page instead of the old copy.
  6. The worker reaches `activated` despite `/pwa/missing.css`.
  7. After the worker is replaced by a new version, `bastion-assets` still holds the stylesheet and the old `bastion-shell-*` cache is gone. Trigger this by routing `/sw.js` to a body with a different `version`, using Playwright's `context.route`; if WebKit does not route worker scripts, run this test in Chromium only.
  8. After switching to the disabled worker and calling `registration.update()`, no `bastion-*` cache and no registration remain.
- [ ] **Step 2: Run** `npm run test:bastion`. Expected: these fail.
- [ ] **Step 3: Implement the worker** from the "Worker rules" tables.
  - `install`: the offline page must be saved for the install to succeed. Fetch every other URL separately and log failures. Then `skipWaiting()`.
  - `activate`: delete other `bastion-shell-*` caches, then `clients.claim()`.
  - A navigation reply that arrives after the 3 s limit still updates the saved copy (`event.waitUntil`).
  - Never save a response that is `redirected`, not `ok`, or not `type === 'basic'`.
  - Trimming uses `cache.keys()`, which lists the oldest entry first.
- [ ] **Step 4: Implement `bastion-pwa.js`.**
  - Register `/sw.js` after `load`. Do nothing if `serviceWorker` is unavailable.
  - Once a worker is ready, if the page had no controller when it loaded, send `bastion-save` with `location.href` and the same-origin URLs from `performance.getEntriesByType('resource')`. Without this, the first page visited would not be available offline.
  - If the page had a controller, ask `bastion-was-saved` and set `data-bastion-page`.
- [ ] **Step 5: Regenerate, then run** `forge test --filter="IslandRuntime"` and `npm run test:bastion`. Expected: PASS in Chromium and WebKit.
- [ ] **Step 6: Commit** `feat(pwa): serve saved pages when the network fails`.

### Task 5: Forms keep their input when the network fails

`form-enhance.js` is documented but no Bastion route serves it, so apps have to copy it by hand. This task serves it as well.

**Files:**
- Modify: `priv/js/form-enhance.js`, `lib/islands/island_assets.march`, `test/test_island_assets_url.march`, `e2e/bastion-tests/pwa.spec.ts`; regenerate the runtime module

**Interfaces:**
- Produces: `GET /_bastion/form-enhance.js`, sent with `public, max-age=3600`.
- Produces: a cancelable `bastion:form-error` event on the form, with `detail: { reason: 'network' }`. Cancelling it suppresses the built-in message.

- [ ] **Step 1: Write the failing tests.**
  - March: the new route returns the script with the header above.
  - Browser: load `/pwa/form`, fill it, switch to `down`, submit. The URL and field value are unchanged, the submit button is enabled, and one `[data-enhance-message][role=alert]` contains the message. Submitting again still leaves one message. After `up`, one submit makes `/pwa/submits` read 1 and removes the message.
  - Browser: a submit whose reply is lost (use Playwright's `route.fetch()` followed by `route.abort()`) leaves `/pwa/submits` at 1, not 2.
- [ ] **Step 2: Run both suites.** Expected: FAIL.
- [ ] **Step 3: Implement.** In `handleSubmit`, treat only a rejected `fetch` or body read as a network failure, so that an error in `replaceTarget` is no longer mistaken for one. On failure, dispatch the event and, unless it is cancelled, add the message as the form's first child. Remove any earlier message at the start of each submit. Never call `form.submit()` on this path. The exact message: "Couldn't reach the server, so this may not have been saved. Check your connection and try again."
- [ ] **Step 4: Regenerate and run both suites.** Expected: PASS.
- [ ] **Step 5: Commit** `fix(forms): keep the form when the network fails instead of resubmitting`.

### Task 6: Islands reconnect promptly and report their state

**Files:**
- Modify: `priv/js/march-islands.js`, `e2e/tests/islands.spec.ts`; regenerate the runtime module

**Interfaces:**
- Produces: `<html data-bastion-connection="connected|reconnecting|offline">`, and a `bastion:connection` event on `document` with `detail: { state }`, fired only when the state changes.

- [ ] **Step 1: Write the failing tests** beside the existing "Offline reconnect" tests, using the `/reconnect` page:
  - After a forced close the attribute is `reconnecting`; after reconnecting it is `connected`. Each change fires one event.
  - With `_reconnectAttempts` set to 10 before a forced close (a wait of about 30 s), dispatching `online` on `window` reconnects within 1 s. The same holds for `visibilitychange` while the page is visible.
  - Dispatching `online` while the socket is open replaces it with a new one, and the page ends with exactly one open socket and its island state intact.
  - Dispatching `visibilitychange` while connected does not open a new socket.
  - Dispatching `offline` sets the attribute to `offline`.
- [ ] **Step 2: Run** `cd e2e && npm test`. Expected: the new tests fail.
- [ ] **Step 3: Implement** `_setConnection(state)` and `_reconnectNow()`, with listeners added in `bindGlobalEvents`.
  - `_reconnectNow` clears the timer, resets the attempt count, removes the old socket's handlers before closing it (so its `onclose` cannot schedule a second reconnect), sets `wsReady` to false, and calls `connectWebSocket()`. Messages sent in between are queued as they are today.
  - `online` always calls it. `visibilitychange` calls it only when a reconnect is already scheduled.
- [ ] **Step 4: Regenerate, then run** `npm test`, `npm run test:bastion` and `forge test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(islands): reconnect as soon as the network returns`.

### Task 7: Documentation and full verification

**Files:**
- Create: `specs/pwa.md`
- Modify: `specs/README.md`, `specs/features.md`, `CLAUDE.md` (`lib/pwa/` in the layout), `CHANGELOG.md`

- [ ] **Step 1: Write `specs/pwa.md`** from the Design section, plus:
  - A setup example: the plug goes before `Static.serve`, `head_tags` in the layout, `cacheable` in a public handler.
  - A warning to mark only pages that are the same for every visitor. The cookie check does not catch a page that shows a signed-in user's name without setting a cookie.
  - Turn it on only in production. In development a worker can keep serving old files.
  - To remove the PWA, deploy `with_enabled(cfg, false)` and leave it there long enough for returning visitors to pick it up.
  - On iOS, Safari can delete a site's saved data after about 7 days without a visit unless the site is on the Home Screen.
  - A CSS example for the `data-bastion-page` and `data-bastion-connection` attributes.
- [ ] **Step 2: Changelog.** List the PWA module, and list the form change separately as a behavior change: a network failure no longer triggers a full-page submit.
- [ ] **Step 3: Run everything:** `forge check`, `forge lint --strict`, `forge test`, `ci/check_new_app.sh`, `cd e2e && npm test && npm run test:bastion`. Expected: all pass.
- [ ] **Step 4: Check on real phones.** On an iPhone and an Android phone, over HTTPS: install to the Home Screen, visit two pages, turn on airplane mode, reopen from the icon. Record the results in `specs/pwa.md`. This step needs a person.
- [ ] **Step 5: Commit** `docs(pwa): describe offline support`.

---

## After this plan: forgepm

This is a separate plan in the forgepm repo, once a Bastion release has these changes. What is known so far:

- **Mark** home, browse without `?q=`, and package pages, for anonymous visitors only: the pages its `PageCache` already holds.
- **Signed-in visitors** get saved copies only of pages they opened while signed out. Doing better means pages that don't embed the user's name.
- **forgepm serves its own copy of the runtime** through `Forgepm.Web.Assets`, so it must update that copy to get Task 6.
- **Docs pages need extra work.** They run under a `sandbox` CSP. Tested in Chromium and Firefox: the worker can save and serve the docs page itself, but the page's own CSS and JS requests never reach the worker. Those files need long HTTP cache lifetimes or inlining. The sandbox must stay.
- **Search** needs a connection. Offline, the search box should say so.
