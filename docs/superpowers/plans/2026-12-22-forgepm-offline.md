# forgepm Offline Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Where this lives:** this plan is for the forgepm repo (`/Users/80197052/code/forgepm`). It is kept beside the Bastion plan until the work starts; move it to forgepm's `docs/` then.

**Goal:** forgepm.org stays readable on a phone when the connection drops: the home page, package pages and package docs a visitor has already opened still open, and the search box and the `forge login` approval page fail clearly instead of breaking.

**Architecture:** forgepm turns on `Bastion.Pwa` from the Bastion plan. It marks its anonymous public pages and its generated docs pages as safe to save, and calls `Bastion.Pwa.seal` itself, because it does not start through `BastionServer`. Its own copy of the island runtime takes the reconnect changes by hand.

**Tech Stack:** March, Bastion (with `Bastion.Pwa`), plain JavaScript, Playwright (`test/browser`).

**Spec:** `docs/superpowers/plans/2026-12-22-bastion-pwa.md` in the Bastion repo (its "Design" section), plus the "Design" section below.

## Prerequisites

These are not part of this plan. Each is its own change, and this plan cannot start until both are done.

1. **forgepm builds against a Bastion release that has `Bastion.Pwa`.** Today `forge.toml` pins Bastion at commit `dd6146e` (version 0.7.0, 192 commits behind `main`) and the toolchain at `v0.9.0`. Bastion `main` needs a newer March than `v0.9.0`, so this is a toolchain upgrade as well as a dependency bump.
2. **forgepm's uncommitted work has landed.** On 2026-12-22 the working tree had uncommitted changes in files this plan edits: `lib/forgepm/web/pages.march`, `assets.march`, `web_router.march`, `forgepm_router.march`, `search_island.march` and `priv/js/march-islands.js`. This plan was written against that working tree, not against `HEAD`.

## Design

### What a visitor gets

| Situation | Behavior |
|---|---|
| Opens the home page, browse page or a package page they visited before, offline | The saved copy, with a banner: "Offline copy. It may be out of date." |
| Opens a docs page they visited before, offline | The saved copy, still sandboxed |
| Opens anything else offline | forgepm's offline page |
| Uses the search box offline | A note under the box: "Search needs a connection." |
| Approves or denies a `forge login` code with no connection | The page stays, with "Couldn't reach the server"; nothing is sent twice |
| Adds forgepm to the Home Screen | An app icon and a standalone window |

### Decisions

1. **Only anonymous renders are saved.** A page is marked when the request has no `session` cookie. A signed-in visitor keeps whatever was saved while signed out, and those copies show the "Sign in" nav. Saving signed-in pages would need pages that don't embed the username; that is out of scope.
2. **Search result pages are not saved.** `/packages?q=…` has an unbounded number of URLs. Only `/packages` with no `q` is marked.
3. **Docs pages are saved, and the sandbox must survive.** Docs HTML is untrusted and is served with a `sandbox` CSP. A saved copy must come back with the same header. A browser test checks this; if it ever fails, docs pages must stop being marked.
4. **`/docs/<name>` is not available offline.** It answers with a redirect to the latest version, and redirects are never saved. Package pages already link to the versioned URL, which is.
5. **forgepm calls `seal` itself.** It starts with `HttpServer.listen`, not `BastionServer`, so Bastion's automatic `seal` never runs here. Only `seal` sends the header, so a path that misses it saves nothing.
6. **The PWA routes go through forgepm's own handler**, not a plug at the front of the chain, so `/sw.js` and the offline page get forgepm's security headers and are counted in metrics.

### Known limits, to measure in Task 5

A docs page runs in an opaque origin. Bastion's testing showed its own requests (fonts, `search-index.json`) do not reach the service worker. Whether the browser's HTTP cache serves them offline is unknown. If it does not, saved docs pages show in fallback fonts and docs search does nothing. Both are acceptable for a first version; Task 5 records which it is.

## Global Constraints

- After every `.march` edit, run `forge check`.
- After editing `priv/js`, run `scripts/gen-islands-js`. After editing `assets/css/app.css`, run `scripts/gen-site-css`. Tests fail otherwise.
- No inline scripts: `script-src 'self'` stays as it is. No change to either CSP.
- Docs responses keep `docs_csp_policy()` exactly as it is.
- Colors: theme and background `#0d1117`. App name `forge`, full name `forge · March package registry`.
- Exact copy: banner "Offline copy. It may be out of date."; search note "Search needs a connection."

## Review Focus

1. **A signed-in page reaching a phone's saved pages.** Every marked response must come from a request with no `session` cookie. (Test in Task 2.)
2. **A saved docs page losing its sandbox** would let package-supplied HTML run on forgepm's origin. (Test in Task 3.)
3. **A response that sets the CSRF cookie being marked.** `/login` and `/signup` mint a token for anonymous visitors. (Test in Task 2.)
4. **A deploy that changes the stylesheet name** while phones hold pages that link the old one. (Test in Task 5.)
5. **Cloudflare serving a cached `/sw.js`** after a deploy would pin phones to an old worker. (Checked in Task 6.)

---

### Task 1: Turn on the PWA routes, manifest, icons and offline page

**Files:**
- Create: `lib/forgepm/web/pwa.march` (`Forgepm.Web.Pwa`), `test/pwa_test.march`, `scripts/gen-icons`, `public/icons/icon-192.png`, `public/icons/icon-512.png`, `public/icons/apple-touch-icon.png`
- Modify: `lib/forgepm.march` (`handle_after_health`), `lib/forgepm/web/pages.march` (`doc_head`, new `offline_page`)

**Interfaces:**
- Consumes, from Bastion: `Bastion.Pwa.config`, `with_colors`, `with_icon`, `with_precache`, `with_offline_path`, `with_assets_url`, `head_tags`, `plug`.
- Produces: `Forgepm.Web.Pwa.config() : PwaConfig`, `Forgepm.Web.Pwa.route(conn) : Conn` (returns the conn unhalted when the path is not a PWA route), `Forgepm.Web.Pages.offline_page() : String`.

- [ ] **Step 1: Write the failing tests** in `test/pwa_test.march`:
  - `GET /manifest.webmanifest`, `/sw.js` and `/offline` each return 200 through `handle`, and each carries the `content-security-policy` header.
  - The manifest has `name`, `short_name` `"forge"`, both colors `#0d1117`, and icons of sizes `192x192` and `512x512`.
  - The worker source names `Forgepm.Web.Assets.stylesheet_path()`, `islands_js_path()`, `/fonts/inter-latin-dd8a4575.woff2` and `/favicon.svg` in its precache list, and `/offline` as its offline page.
  - Every page from `layout_with` contains the manifest link, `<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">` and the `/_bastion/pwa.js` script tag.
  - `/offline` sets no cookie and its body contains "You're offline".
  - Each of the three icon files exists and starts with the PNG signature.
- [ ] **Step 2: Run** `forge test --filter="Pwa"`. Expected: FAIL.
- [ ] **Step 3: Generate the icons.** `scripts/gen-icons` renders `Forgepm.Web.Assets.favicon_svg()`'s artwork at 192, 512 and 180 pixels, on a `#0d1117` square with the mark at 60% of the width, and writes the three files. The PNGs are committed, so the script is only needed when the logo changes. Use whichever of `rsvg-convert` or `magick` is installed, and fail with a clear message if neither is.
- [ ] **Step 4: Implement.**
  - `config()` builds the config once per call from the values above. The preloaded font's path is taken from the same place `doc_head` gets it, so the two cannot drift.
  - In `handle_after_health`, call `Forgepm.Web.Pwa.route` before the static plug and return its result when halted.
  - `offline_page()` uses the normal layout with an empty username: heading "You're offline", text "This page hasn't been saved on this device. Pages you've already opened are still available.", and a link to `/`.
  - `/offline` is served by `Forgepm.Web.Pwa.route` with `Cache-Control: no-cache`, outside the session pipeline.
- [ ] **Step 5: Run** `forge check && forge test`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(web): manifest, service worker and offline page`.

### Task 2: Mark anonymous public pages

**Files:**
- Modify: `lib/forgepm/web/web_router.march` (`send_html`), `lib/forgepm/forgepm_router.march` (`web_pipeline`), `test/http_caching_test.march`

**Interfaces:**
- Consumes: `Bastion.Pwa.cacheable_trusted(conn)`, `Bastion.Pwa.seal(conn)`. Only `seal` sends the header. The trusted form is needed because package pages use `?tab=`, and because a visitor who once opened `/login` carries a CSRF token in the Bastion session, which the strict form would refuse.
- Produces: `Forgepm.Web.Router.offline_savable(conn) : Bool`. True for a `GET` with no `session` cookie that is one of: `/` with no query; `/packages` with no query; `/packages/<name>` with no query or with `tab=readme`, `tab=versions`, `tab=deps` or `tab=caps`; a capability page with no query. Using `cacheable_trusted` makes this function the whole safety rule, so it lists what is allowed and refuses everything else.

- [ ] **Step 1: Write the failing tests**, sending requests through `Forgepm.Router.route` and reading the `bastion-offline` response header:

| Request | Expected header |
|---|---|
| `GET /`, no cookies | `cache` |
| `GET /packages`, no cookies | `cache` |
| `GET /packages?q=json` and `GET /packages?sort=recent`, no cookies | absent |
| `GET /packages/<existing name>?tab=versions`, no cookies | `cache` |
| `GET /packages/<existing name>?tab=x` and `?utm=1`, no cookies | absent |
| `GET /` with only the Bastion `_session` cookie (a CSRF token, no login) | `cache` |
| `GET /packages/<existing name>`, no cookies | `cache` |
| `GET /packages/<unknown name>` (404) | absent |
| `GET /` with a `session` cookie | absent |
| `GET /login`, no cookies (sets the CSRF cookie) | absent |
| `GET /account` | absent |

- [ ] **Step 2: Run** `forge test --filter="Caching"`. Expected: FAIL.
- [ ] **Step 3: Implement.** `send_html` calls `Bastion.Pwa.cacheable_trusted` when `offline_savable(conn)` holds. `web_pipeline` passes its final conn, after `Bastion.Session.commit`, through `Bastion.Pwa.seal`, on both of its branches.
- [ ] **Step 4: Run** `forge check && forge test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): mark anonymous public pages as savable offline`.

### Task 3: Mark docs pages, keeping the sandbox

**Files:**
- Modify: `lib/forgepm/web/web_router.march` (`docs_send_file`), `test/docs_pages_test.march`

- [ ] **Step 1: Write the failing tests:**
  - A served `index.html` and a served nested `.html` file have `bastion-offline: cache` and still have `content-security-policy` equal to `docs_csp_policy()`.
  - The 304 reply for an `.html` file is marked too: browsers merge its headers into the stored page.
  - `search-index.json`, the pending/failed status page, the 302 from `/docs/<name>`, and the 404 are not marked.
- [ ] **Step 2: Run** `forge test --filter="Docs"`. Expected: FAIL.
- [ ] **Step 3: Implement** in `docs_send_file`: call `Bastion.Pwa.cacheable` (the strict form) when `rel` ends in `.html`, then `Bastion.Pwa.seal` on the conn after `send_resp`. Docs responses never go through the session pipeline, so `seal` must be called here.
- [ ] **Step 4: Run** `forge check && forge test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(docs): mark generated docs pages as savable offline`.

### Task 4: Connection state, search note, saved-page banner, device forms

**Files:**
- Modify: `priv/js/march-islands.js`, `lib/forgepm/web/islands_js_data.march` (regenerated), `assets/css/app.css`, `lib/forgepm/web/site_css_data.march` (regenerated), `lib/forgepm/web/pages.march` (device forms, `layout_with`), `test/web_pages_test.march`

**Interfaces:**
- Consumes, from Bastion: the attributes `data-bastion-connection` and `data-bastion-page`, and the script `/_bastion/form-enhance.js`.

forgepm's runtime is a fork: it opens the socket only when a visitor first reaches for the search box. So the Bastion change cannot be copied over as it is.

- [ ] **Step 1: Write the failing tests** in `test/web_pages_test.march`:
  - The stylesheet contains a rule for `html[data-bastion-page="saved"]` with the banner copy, and a rule for `html[data-bastion-connection="offline"] .search-island` with the search note copy.
  - Both forms on the device approval page have `data-enhance`, and that page loads `/_bastion/form-enhance.js` with `defer`. No other page loads it.
- [ ] **Step 2: Run** `forge test --filter="Pages"`. Expected: FAIL.
- [ ] **Step 3: Port the runtime change** from Bastion's `priv/js/march-islands.js` (its Task 6): `_setConnection`, `_reconnectNow`, and the `online`, `offline` and `visibilitychange` listeners. Two differences for the fork:
  - The `online` and `offline` listeners are added when the script loads, and set the attribute even when no socket has been opened. At load, the attribute is `offline` if `navigator.onLine` is false and is otherwise left unset.
  - `online` reconnects only if a socket was opened before. It must not open the first one.
- [ ] **Step 4: Add the CSS.** Both messages are generated content (`::before` on `body` for the banner, `::after` on `.search-island` for the note), so no markup or script changes are needed. Regenerate both data files.
- [ ] **Step 5: Add `data-enhance`** to the approve and deny forms, and the script tag to that page only.
- [ ] **Step 6: Run** `forge check && forge test`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(web): show offline state in search, saved pages and device approval`.

### Task 5: Browser tests

**Files:**
- Create: `test/browser/offline.spec.ts`
- Modify: `test/browser/README.md`

These run against a server on port 4000, like the other specs in `test/browser`. They need one published package with generated docs; the spec skips, with a message, if `GET /api/v1/names` is empty. Use `context.setOffline(true)` to cut the connection.

- [ ] **Step 1: Write the tests.** Each first waits for `navigator.serviceWorker.ready`.
  1. Visit `/`, `/packages` and one package page. Offline, each opens, has `data-bastion-page="saved"`, shows the banner, and is styled (the `body` background is `rgb(13, 17, 23)`).
  2. Offline, `/login` shows the offline page.
  3. Sign in, visit `/account`, go offline: `/account` shows the offline page.
  4. Visit a docs page and one page it links to. Offline: the first opens; `window.origin` evaluated in it is `"null"`; clicking the link opens the second.
  5. On the home page, offline: the search note is visible. Back online: it is gone, and typing in the box returns results.
  6. On the device approval page, offline: pressing Approve leaves the page in place with the "Couldn't reach the server" message.
  7. With `/css/**` routed to fail after the first visit, a saved page still opens styled offline. This stands in for a deploy that renamed the stylesheet.
- [ ] **Step 2: Run** `cd test/browser && npx playwright test offline.spec.ts` in Chromium, then in WebKit. Expected: PASS.
- [ ] **Step 3: Record the docs measurements** in `docs/offline.md` (created in Task 6): in a saved docs page offline, do the web fonts load, and does docs search work? Record the answer per browser. Neither is required to pass.
- [ ] **Step 4: Commit** `test(browser): offline pages, docs sandbox and search`.

### Task 6: Deploy notes and a check on real phones

**Files:**
- Create: `docs/offline.md`
- Modify: `docs/deploy.md`

- [ ] **Step 1: Check the Cloudflare rules** in `docs/deploy.md` §"cache" against the new paths. `/sw.js`, `/manifest.webmanifest` and `/offline` must not be covered by a rule that caches at the edge for longer than their own `Cache-Control` allows. Add them to the documented rules if they are.
- [ ] **Step 2: Write `docs/offline.md`:** what is saved and what is not; that a hot deploy ships a new worker automatically, because the worker's version is a hash of its contents; how to switch the feature off (`Bastion.Pwa.with_enabled(cfg, false)`, left deployed until returning visitors have picked it up); and the docs measurements from Task 5.
- [ ] **Step 3: Check on real phones, on production or a staging host with HTTPS.** On an iPhone and an Android phone: open the home page, a package page and its docs; add to the Home Screen; turn on airplane mode; reopen from the icon and visit all three. Then turn the network back on and confirm search works without reloading. Record the results in `docs/offline.md`. This step needs a person.
- [ ] **Step 4: Commit** `docs: offline support and its deploy notes`.
