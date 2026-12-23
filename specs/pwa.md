# Bastion: Offline Support (PWA)

**Status**: Implemented | **Version**: 0.1 | **Part of**: [Bastion Design Spec](README.md)

---

## Overview

A Bastion app can opt in to staying usable in a mobile browser when the
connection drops. Add `Bastion.Pwa` and the app can be installed to the Home
Screen, pages you choose open without a network, and a page nobody saved shows
an offline page instead of the browser's error.

| Situation | What the visitor sees |
|---|---|
| A saved page is opened offline | The saved copy |
| A page that was never saved is opened offline | The offline page |
| The connection or the server is slow | The saved copy after 3 seconds, if there is one |
| A saved copy is older than 30 days | It is not shown, and is deleted |
| The visitor signs out | The saved pages are deleted when the next page loads |

Three more changes come with this work and apply to **every** Bastion app,
with or without `Bastion.Pwa`:

| Situation | What happens |
|---|---|
| An enhanced form is submitted offline | The form stays as typed, with a message. Nothing is sent again on its own. See [Forms](#forms) |
| The network returns | Islands reconnect at once. See [Island connection state](#island-connection-state) |
| The visitor returns to the tab after 30 seconds or more | Islands reconnect at once |

### How it works

Three pieces decide whether a page is saved. Each can only say no to the one
before it.

1. **Your handler asks.** `Bastion.Pwa.cacheable(conn)` records that this page
   may be saved. A handler that does not ask is never saved.
2. **The server decides.** As the last step of every response,
   `Bastion.Pwa.seal` checks that the page belongs to nobody in particular: no
   cookie is being set, the session is empty, and so on. Only then does it add
   the response header `Bastion-Offline: cache`.
3. **The service worker saves.** It is a script the browser keeps running for
   your site. It saves a page only when it sees that header, and shows the copy
   when the network fails.

The rule behind every check: **a saved page can be opened by whoever uses this
browser next.** So only pages that look the same to everyone are saved, unless
you say otherwise with [`cacheable_trusted`](#cacheable_trusted).

Browsers run service workers only over HTTPS, or on `localhost`.

---

## Quick start

### 1. Write the settings once

Keep them in one module, so that the plug and the layout use the same ones.

```march
mod Offline do
  needs IO.Process

  import Bastion.Pwa

  fn config() : PwaConfig do
    Bastion.Pwa.config("My App", "App")
    |> Bastion.Pwa.with_colors("#1a1a2e", "#ffffff")
    |> Bastion.Pwa.with_icon("/icons/icon-192.png", "192x192", "image/png")
    |> Bastion.Pwa.with_icon("/icons/icon-512.png", "512x512", "image/png")
    |> Bastion.Pwa.with_precache(["/css/app.css"])
    |> Bastion.Pwa.with_enabled(production())
  end

  pfn production() : Bool do
    match Config.is_prod() do
    Ok(prod) -> prod
    Err(_) -> false
    end
  end
end
```

`config` takes the app's name and a short name for the Home Screen. The icons
are files your app serves. `Config.is_prod()` is the function a generated app
has in `config/config.march`; it is true when `MARCH_ENV` is `prod` or
`production`. A module that imports `Offline` must declare `needs IO.Process`.

### 2. Add the plug

In the main module, build the plug once and call it before `Static.serve`.
In a generated app, `let c = island_assets(c)` becomes
`let c = pwa(island_assets(c))`:

```march
let pwa = Bastion.Pwa.plug(Offline.config())

-- in the handler:
let c = pwa(island_assets(c))
```

The plug serves the [four routes](#routes) the browser needs and passes every
other request through.

### 3. Add the tags to the layout

In the layout's `<head>`:

```march
${IOList.from_string(Bastion.Pwa.head_tags(Offline.config()))}
```

`head_tags` returns a `String`. Wrap it in an `IOList`, or `~H` escapes it.
It adds the manifest link, the theme color and the script that registers the
service worker.

### 4. Mark the pages to save

In each handler whose page may be saved:

```march
conn
|> Bastion.Pwa.cacheable()
|> Response.html(200, html)
```

Mark the start URL (`/` unless you call `with_start_url`). If it is not
saved, the installed app opens on the offline page when there is no network.

### 5. Check that it works

The settings above turn the feature on only in production, so build a release
and run it with `MARCH_ENV=prod`. `http://localhost` is enough for a service
worker.

```bash
forge build --release
```

```bash
MARCH_ENV=prod .march/build/release/my_app
```

Then:

1. Ask for a marked page and look for the header. Use a `GET`: `seal` does not
   mark the answer to a `HEAD`, so `curl -I` shows nothing.

   ```bash
   curl -s -o /dev/null -D - http://localhost:4000/ | grep -i bastion-offline
   ```

   It should print `bastion-offline: cache`. If it prints nothing, see
   [A page is not saved](#a-page-is-not-saved).
2. Open the page in a browser and open the developer tools. In Chrome, look
   under Application: "Service workers" should list `/sw.js` as activated, and
   "Cache storage" should show `bastion-pages` with your page in it.
3. Turn the network off (in Chrome: Network, then "Offline") and reload. The
   page still opens, and its `<html>` tag now has `data-bastion-page="saved"`.
4. Still offline, open a page you did not mark. You get the offline page.

In production the session cookie is `Secure`. Chrome accepts such a cookie on
`http://localhost`. Safari does not, so there, test anything that signs in
over HTTPS.

When you are done, remove the worker from that browser (in Chrome: Application,
"Service workers", "Unregister", then "Clear site data"), or it keeps answering
for `localhost` on that port.

### A page is not saved

Work down this list. `seal` makes the first six checks, so the `curl` command
above shows the result without a browser.

| Cause | Fix |
|---|---|
| The handler does not call `cacheable` | Add it. Nothing is saved unless a handler asks |
| The app does not use `BastionServer` | Call `seal` yourself. See [Without `BastionServer`](#without-bastionserver) |
| The response sets a cookie, or the session holds anything, a CSRF token included | See [Pages and sessions](#pages-and-sessions) |
| The URL has a query string, or the request has an `Authorization` header | Drop it, or see [`cacheable_trusted`](#cacheable_trusted) |
| The status is not 200 | Only a 200 is saved. A redirect is not; mark the page it leads to |
| `Cache-Control` contains `private` or `no-store` | Remove it from this page |
| The header is there, but the page has no styles offline | The stylesheet's `Cache-Control` lacks `public`. See [Everything else](#everything-else) |
| The header is there, but nothing is in `bastion-pages` | The worker is not installed. Check that the layout has `head_tags`, that `with_enabled` is true, and the console for a line starting `[bastion]` |
| The worker does not install | The offline page did not answer 200 to a visitor with no cookies. See [The offline page](#the-offline-page) |
| The copy was there and is gone | It [expired](#expiry), the visitor [signed out](#signing-out), a later visit got an answer that may not be saved, or more than 50 pages were saved |

---

## Settings and routes

### Settings

| Function | Default | Notes |
|---|---|---|
| `config(name, short_name)` | | |
| `with_colors(theme, background)` | `#ffffff`, `#ffffff` | |
| `with_icon(src, sizes, mime)` | none | Adds one icon. The app serves the file |
| `with_start_url(url)` | `/` | |
| `with_precache(urls)` | none | Saved when the worker installs |
| `with_assets_url(prefix)` | `/assets` | Prefix for the files in `priv/static/assets/manifest.json` |
| `with_offline_path(path)` | `/_bastion/offline` | See [The offline page](#the-offline-page) |
| `with_max_age(seconds)` | `2592000` (30 days) | How long a saved page may be shown. See [Expiry](#expiry) |
| `with_enabled(on)` | `true` | `false` removes an installed worker. See [Running it](#running-it) |

Each `with_*` function takes the config as its first argument and returns a
new one, so they chain with `|>`.

The precache list is `/_bastion/pwa.js`, the URLs you give, and every file in
`priv/static/assets/manifest.json` except source maps. A URL whose answer may
not be saved, such as HTML or a file without `public` (see
[Everything else](#everything-else)), is skipped; the worker logs a console
warning and goes on.

### Routes

The plug answers `GET` requests only. Everything else passes through.

| Path | Content-Type | Cache-Control |
|---|---|---|
| `/manifest.webmanifest` | `application/manifest+json` | `public, max-age=3600` |
| `/sw.js` | `application/javascript` | `no-cache` |
| `/_bastion/pwa.js` | `application/javascript` | `public, max-age=3600` |
| `/_bastion/offline` | `text/html; charset=utf-8` | `no-cache` |

`/sw.js` has an `ETag` and answers a matching `If-None-Match` with 304. The
worker's version changes when the offline path, the maximum age, the precache
list or the worker's code changes; browsers then install the new worker on
their own. The plug reads the asset manifest once, when it is built, so restart
the server after building assets.

### Without `BastionServer`

`BastionServer` calls `Bastion.Pwa.seal` as the last step of every response.
An app that calls `HttpServer.listen` directly must call it itself, last,
after anything that sets a cookie (including
`Bastion.Session.commit_from_conn`). Without it no page is ever saved, and
signing out does not clear any.

```march
let handler = fn conn -> do
  let c = pwa(conn)
  let done = if HttpServer.halted(c) do c else route(c) end
  Bastion.Pwa.seal(done)
end
```

---

## Which pages are saved

The worker saves an HTML page only when the response has
`Bastion-Offline: cache`. Only `Bastion.Pwa.seal` sends that header.
`cacheable` and `cacheable_trusted` record a request on the conn and nothing
more.

`seal` sends the header when all of these hold:

| Check | Skipped by `cacheable_trusted` |
|---|---|
| The handler called `cacheable` or `cacheable_trusted` | |
| The method is `GET` | |
| The status is 200 or 304 | |
| No `Set-Cookie` header | |
| No `Cache-Control` header contains `private` or `no-store` | |
| No session was loaded, or it is empty | yes |
| The request has no query string | yes |
| The request has no `Authorization` header | yes |

The server decides because a service worker cannot see `Set-Cookie`. A
session cookie is sent only when the session changes, so `seal` also looks at
the session itself. Anything in the session counts, a CSRF token included. It
can look only at a session that was loaded on this request: a handler that
never loads the session must not show anything that belongs to the visitor.

### Pages and sessions

`cacheable` saves a page only for a visitor whose session is empty. A newly
generated app loads no session, so there it works as it is.

It stops working once every request goes through `Session.load` and
`CSRF.ensure_token`: the first response sets a cookie, and every later request
has a session with a CSRF token in it. Nothing is saved, and no error says why.

The fix is to load the session only for the routes that need it, and leave the
public pages without one:

```march
pfn with_session(handler) do
  fn conn -> handler(Bastion.Session.load(conn, session_secret()))
end

pfn build_router() : Router do
  Router.new()
  |> Router.get("/", home)                          -- no session: may be saved
  |> Router.get("/pricing", pricing)                -- no session: may be saved
  |> Router.get("/account", with_session(account))  -- never saved
end
```

`session_secret()` stands for wherever your app keeps its session secret.

A page without a session cannot show who is signed in, and cannot hold a form
with a CSRF token. That is the price of a page that is the same for everyone.

`cacheable_trusted` is not the fix. On a page that shows the session it would
save that visitor's CSRF token and signed-in layout for whoever uses the
browser next.

`seal` knows only `Bastion.Session`. If your app tells visitors apart in
another way, such as a cookie of its own, do not call `cacheable` on a page
that depends on it.

### `cacheable_trusted`

Use it for a page that has a query string, or whose handler loads a session
that the page does not show. The app then owns two rules:

1. The page must not depend on the session. Whoever uses this browser next can
   open the saved copy.
2. The set of query strings must be bounded. Each one is saved as its own
   page, and 50 pages are kept.

```march
pfn catalogue(conn : Conn) : Conn do
  conn
  |> Bastion.Pwa.cacheable_trusted()
  |> Response.html(200, "<!DOCTYPE html><html><body>Catalogue</body></html>")
end
```

---

## Signing out

A page saved with `cacheable_trusted` may hold what a signed-in visitor saw. So
when a visitor signs out, the browser deletes every saved page.

An app that signs visitors out with `Bastion.Session.clear`, as
`Auth.log_out` and the generated auth code do, has nothing to add. The
plug must have seen the request, so put it before the router. An app with its
own way of signing out calls `clear_saved`:

```march
conn
|> Bastion.Pwa.clear_saved()
|> HttpServer.redirect("/")
```

How it works:

1. `seal` sends the cookie `bastion_pwa_clear=1; Path=/; Max-Age=2592000;
   SameSite=Lax`, with `Secure` when the session cookie has it. It is not
   `HttpOnly`, because a script reads it. A response with this cookie is never
   saved. A cookie survives the redirect that usually follows a sign-out; a
   header would not.
2. The next page that loads `/_bastion/pwa.js` deletes `bastion-pages`, and then
   the cookie. If the page is itself a saved copy, it reloads.
3. If the cache cannot be deleted, the cookie stays and the next page tries
   again.

Only `bastion-pages` is deleted. Saved files are those the server called public,
and the offline page is fetched without cookies.

`Auth.log_in` also clears the session, to start a new one, so signing in
that way deletes the saved pages too. A session rebuilt from the remember-me
cookie is not a sign-out: `Auth.load_current_user_with_remember` uses
`Session.rotate`, which keeps them.

---

## Expiry

A saved page is shown for 30 days at most, counted from when it was last
saved. Change that with `with_max_age(cfg, seconds)`.

Each saved page carries a `Bastion-Saved-At` header: when it was saved, in
seconds since 1970, by the browser's clock. The worker sets it, in place of any
the server sent. A saved page has expired when its age has reached
`with_max_age`, or when its stamp is missing, cannot be read or is in the
future. With a maximum age of 0 or less, every saved page has expired.

- An expired page is never shown. The worker deletes it when it looks it up, and
  goes on as if the page had not been saved: it waits for the network as long as
  that takes, and shows the offline page if the request fails.
- Each time the browser starts the worker, and when a new version activates, the
  worker deletes every expired page.
- A page's age counts from the last time its content was saved. A 5xx answer
  keeps the copy and does not make it younger.
- Every online visit to a marked page saves it again, so a page in regular use
  does not expire.

Saved files and the offline page do not expire.

---

## What the worker does

The worker handles only `GET` requests to its own origin that have no `Range`
header. Everything else goes to the network as if there were no worker.

### Pages (navigations)

1. It asks the network, with navigation preload where the browser has it.
2. If there is a saved copy and no answer after 3000 ms, it shows the saved
   copy. The worker cannot tell a slow network from a slow server, so a page
   that takes the server longer than that is shown from its saved copy too.
   The answer, when it arrives, still updates the saved copy. If none has
   arrived 3000 ms later, the worker sends a second `GET` for the page to
   update the copy.
3. The visitor gets the server's response. The saved copy changes as follows:

| Server response | Saved copy |
|---|---|
| 200 with `Bastion-Offline` exactly `cache`, not redirected | Replaced |
| 5xx | Kept |
| Anything else, including a redirect, 401, 403, 404, and a 200 without the header | Deleted |

4. If the request fails: the saved copy, else the offline page.

A saved copy is served with ` data-bastion-page="saved"` added to its `<html`
tag, and with its other headers as stored, so the page's CSP still applies.
The attribute is added only when `Content-Type` names UTF-8 and nothing but
whitespace, comments and a doctype comes before `<html`.

#### The first visit

The first page a visitor opens loads before the worker exists.
`/_bastion/pwa.js` asks the worker to fetch and save that page and the
stylesheets, scripts and images it loaded, and the fonts and other files its
CSS loaded, under the same rules.

**So a page that the worker does not control yet is requested twice**: once by
the browser, and once more by the worker, with the visitor's cookies, after the
page has loaded. Its assets are fetched again too, though a copy that is still
fresh in the browser's HTTP cache is used instead of a request. This happens on
every page with `head_tags`, marked or not, because the worker learns whether
it may save a page from the second answer. It matters for a page that works
once, such as one that uses up a token in its URL, and for view counters. Leave
`head_tags` out of such a page.

### Everything else

| Request | Rule |
|---|---|
| The saved copy is `immutable` | Served from the cache, without the network |
| There is a saved copy that is not `immutable` | The network, raced against 3000 ms. No answer in time, or a failed request: the saved copy. A late answer still updates it |
| There is no saved copy | The network |

A response is saved when all of these hold:

- It is a 200 from the same origin, not redirected.
- `Cache-Control` has `public` or `immutable`, and neither `private` nor
  `no-store`.
- `Vary` names neither `Cookie` nor `Authorization`, and is not `*`.
- `Content-Type` is not `text/html`. HTML is never stored as an asset.
- It is `immutable`, or the request is for a style, script, font or image. When
  the worker fetches the files of the first page itself, their `Content-Type`
  decides instead.

Precached URLs need the first four.

**An app or proxy that serves its assets with a bare `max-age`, or with no
`Cache-Control`, must add `public`**, or a saved page opens offline without
them. `Static.serve` and Bastion's own scripts send it.

On a stalled network a saved page with CSS that is not `immutable` can take
about 6 seconds to paint: 3 for the page and 3 more for the stylesheet.
Fingerprint your assets (`forge bastion.assets deploy`) to avoid the second
wait.

**Never send `public` or `immutable` on something that belongs to one
visitor**, such as an uploaded image or a generated script. Assets are requested
with the visitor's cookies, and the next person to use the browser can get what
is saved. A file with no `Cache-Control` is not saved.

### Caches

| Cache | Contents | Limit |
|---|---|---|
| `bastion-shell-<version>` | The offline page | Deleted when a new version activates |
| `bastion-assets` | Precached URLs and saved files | 200 entries |
| `bastion-pages` | Saved pages | 50 entries |

The least recently written entry is dropped first. A file that is served from
`bastion-assets` is written again, so files in daily use stay. A failed write,
such as one over the quota, is ignored, with one exception: when the offline
page cannot be saved at installation, the worker does not install. Lookups
ignore `Vary`.

Assets are in one cache that outlives a deploy, because saved pages link the
previous deploy's files.

### The offline page

The built-in page at `/_bastion/offline` is plain, unstyled HTML. To use your
own, call `with_offline_path` and serve the page yourself.

- The worker fetches it, and every precache URL, **without cookies or other
  credentials**, because whoever uses the browser next sees the result.
- Your offline page must answer 200 to a visitor with no session. If it
  redirects signed-out visitors, or answers anything but 200, the worker does
  not install.
- A site behind HTTP Basic authentication probably cannot install the worker.
  This is not tested.
- Put the page's stylesheet and images in `with_precache`. The worker fetches
  only the page itself at install.

The offline page is fetched again once each time the browser starts the
worker, past the browser's HTTP cache, so a changed page reaches installed
workers.

---

## Forms

These changes apply to every app that uses `data-enhance`, whether or not it
uses `Bastion.Pwa`.

The script is served at `/_bastion/form-enhance.js` by `IslandAssets.plug`
(under its base path). Add it to the layout:

```html
<script src="/_bastion/form-enhance.js" defer></script>
```

**An app that keeps its own `priv/js/form-enhance.js` keeps the old behaviour**,
because the route serves that file when it exists. Remove the copy, and any
copy under `priv/static`, to get the new one.

| Case | What happens |
|---|---|
| The request fails (offline, or the reply is lost) | A message; the input is kept; nothing is sent again |
| Status 500 or above | A message; the response body is logged with `console.error` |
| A redirect | The action's URL is loaded as a page, with `GET` (see below). The submit buttons stay disabled while it loads |
| `method="get"` | Left to the browser: an ordinary navigation |
| An action on another origin | Left to the browser |
| No `method` attribute | Sent as a `POST` by the script |
| Any other status, including 4xx validation errors | The reply replaces the form |

**A redirect needs a `GET` route at the form's action.** The script sends the
form with `redirect: "manual"`, and the browser then hides the redirect's
`Location`. So the script loads the action's URL with `GET` instead of the
redirect's target. Give that URL a `GET` route that leads where the redirect
would, or that shows the result itself. This is as it was before offline
support.

A form is never queued or sent again. CSRF tokens expire, and replaying a
login or an admin action later is wrong.

Because the reply to a 5xx is not shown, the development error overlay no
longer appears for an enhanced form. Read the console.

Loading the script twice sends a form once.

### `bastion:form-error`

Before it adds its message, the script dispatches a cancelable event on the
form. `detail` is `{ reason: "network" | "server", status }`; `status` is 0
for `"network"`. Call `preventDefault()` to show your own message instead.

```js
document.addEventListener("bastion:form-error", (event) => {
  event.preventDefault();
  const { reason, status } = event.detail;
  event.target.querySelector("output").textContent =
    reason === "network" ? "You seem to be offline." : "Server error " + status + ".";
});
```

The built-in message is `<p data-enhance-message role="alert">`, the form's
first child. It is removed at the next submit.

---

## Island connection state

`march-islands.js` puts the state of its socket on the root element,
`<html data-bastion-connection="…">`, and fires `bastion:connection` on
`document`, with `detail.state`, each time the state changes. This too applies
to every app, except one with its own `priv/js/march-islands.js`, which is
served in preference to the bundled file.

| State | When |
|---|---|
| `connected` | The socket is open |
| `offline` | The browser reported `offline`. Shown instead of the two below until `online` fires |
| `reconnecting` | The socket closed uncleanly and a retry is pending, or one is in progress |
| `closed` | The server closed the socket cleanly. No retry |

A page loaded while the browser is offline starts as `offline`. A page restored
from the back/forward cache asks the browser again.

The runtime reconnects at once, without waiting for the backoff timer:

- when the browser fires `online`;
- when the page becomes visible after 30 seconds or more hidden (the socket is
  replaced even if it looks open), or with its socket closed;
- on `pageshow` from the back/forward cache.

After a clean close by the server, `online` and `visibilitychange` do not
reconnect. A `pageshow` from the back/forward cache does.

```js
document.addEventListener("bastion:connection", (event) => {
  console.log("islands are", event.detail.state);
});
```

---

## Styling the states

The default CSP forbids inline styles, so put these in a stylesheet.

```css
html[data-bastion-page="saved"] body::before {
  content: "You're viewing a saved copy.";
  display: block;
  padding: 0.5rem;
  background: #fff3cd;
}

html[data-bastion-connection="offline"] [data-march-island],
html[data-bastion-connection="reconnecting"] [data-march-island] {
  opacity: 0.6;
}
```

A saved copy stays marked until the next page load, also when the network is
back.

---

## Running it

**Turn it on only in production**, as the [quick start](#quick-start) does. In
development a worker can keep serving old files.

**To remove it**, deploy with `with_enabled(cfg, false)` and keep the plug.
`/sw.js` then serves a worker that deletes Bastion's caches and unregisters
itself, `head_tags` returns `""`, and the other routes pass through. Leave it
deployed long enough for returning visitors to pick it up.

Removing the plug without that deploy leaves the old worker installed in the
browsers that have it. The site still works, as pages come from the network
first. A saved copy is deleted when its page is visited and its handler no
longer calls `cacheable`; `seal` sends the header with or without the plug. To
clean up, add the plug again with `with_enabled(cfg, false)`.

For an origin that stops using Bastion, serve this at `/sw.js`, with
`Content-Type: application/javascript`. It is the worker that a disabled plug
serves.

```js
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys()
    .then((names) => Promise.all(names.filter((n) => n.startsWith("bastion-")).map((n) => caches.delete(n))))
    .then(() => self.registration.unregister()));
});
```

**On iOS**, Safari can delete a site's saved data after about 7 days without a
visit, unless the site is on the Home Screen. A Home Screen app keeps its own
saved data, separate from Safari's.

---

## Known limits

- With `cacheable`, a page is never saved when the session loaded on that
  request has anything in it. Saving signed-in pages is not a feature.
- Saved files never expire by age. A new version of the worker does not empty
  `bastion-assets`; only the limit, a later answer for the same URL, or a
  disabled plug removes an entry.
- An expired page stays on the device, without being shown, until it is looked up
  or the browser next starts the worker. Its age follows the device's clock, so setting the
  clock back can make a page last longer, or expire at once.
- A saved file is replaced only by an answer that may be saved. If its URL later
  answers 404 or `private`, the old copy stays.
- A slow older reply can save a page again after a newer answer deleted it, or
  after a sign-out.
- Deleting an expired copy is not coordinated with a save of the same URL from
  another tab, the start-up sweep or a `bastion-save` message, so a fresh copy
  saved at that moment can be deleted. It fails closed: the next online visit
  saves the page again.
- After a sign-out, the saved pages stay until the next page that loads
  `/_bastion/pwa.js`. If the visitor closes the browser first, they are deleted
  at the next visit; until its script runs, that page can show a saved copy.
- A sign-out in one tab does not change what another open tab shows.
- A session that ends without a call of `Session.clear` or `clear_saved`, such as
  one that expires, clears nothing.
- One precache URL that never answers delays the worker's installation.
- After about 6 seconds without an answer, the worker sends a second `GET` for
  a page that it has already shown from the cache.
- A redirect from an enhanced form that leads to a download or a 204 leaves
  the form disabled until the page is reloaded.
- Saved pages are not refreshed in the background.
- No offline writes, push notifications or Background Sync.
- Client-mode island logic works offline only as far as it already did.
- Scaffolded apps do not turn this on.

Also not verified:

- Five browser tests are skipped in WebKit, so Safari's behaviour in these
  cases is untested: a 304 keeps a page saved; a page rendered for a signed-in
  visitor is never saved; the offline page is saved as a signed-out visitor
  sees it; and the server's sign-out cookie reaches the browser and clears the
  saved pages (two tests). The first is skipped because WebKit has no HTTP
  cache under Playwright, the others because it drops `Secure` cookies on
  `http://localhost`. What the page script does once it has the sign-out
  cookie is tested in both browsers.

## Not yet checked on real devices

The browser tests run in desktop Chromium and WebKit. Nobody has run this on a
phone yet. On an iPhone and on an Android phone, over HTTPS:

- [ ] Install the app to the Home Screen.
- [ ] Visit two public pages.
- [ ] Turn on airplane mode, reopen from the icon, and open both pages.
- [ ] Turn the network back on, leave the app in the background for a minute,
      return, and confirm that an island responds.

---

## How the browser scripts are built

This section is for people who change Bastion itself. Nothing in it is needed
to use the feature.

The service worker, the registration script and the form script are written in
March and compiled to JavaScript.

| Script | Entry | Rules | Browser operations |
|---|---|---|---|
| `priv/js/bastion-sw.js` | `priv/march/bastion_sw.march` | `lib/pwa/pwa_rules.march` | `priv/march/bastion_sw_host.mjs` |
| `priv/js/bastion-pwa.js` | `priv/march/bastion_pwa.march` | `lib/pwa/pwa_rules.march` | `priv/march/bastion_pwa_host.mjs` |
| `priv/js/form-enhance.js` | `priv/march/form_enhance.march` | `lib/view/form_rules.march` | `priv/march/form_enhance_host.mjs` |

The rules modules are pure and are tested natively (`test/test_pwa_rules.march`,
`test/test_form_rules.march`). The host modules are the only hand-written
JavaScript in these three scripts. The worker that a disabled plug serves is
JavaScript written by hand, as a string in `lib/pwa/pwa.march`.

After editing any source:

```bash
python3 scripts/build_march_js.py      # writes the three priv/js files
python3 scripts/gen_island_runtime.py  # embeds them in the program
```

The generated files are committed. CI runs `build_march_js.py --check`, which
fails when a committed file is stale.

The build compiles with the March version in `.march-version`, joins each
script's compiled module, March's JavaScript runtime and its host module into
one classic script, and removes what the script cannot reach
(`scripts/js_strip.py`). It fails, instead of writing output, if a kept name is
no longer declared or the compiler's output has changed shape.

### The reference worker

`npm run test:sw` (in `e2e/`) runs the built worker and
`e2e/sw-compare/reference-sw.js`, the hand-written worker it replaced, through
the same scenarios in a fake browser, and fails on any difference. CI runs it.
The reference defines the behaviour. Change it only together with a deliberate
change to a rule.

### Sizes

| Script | Bytes | gzip -9 |
|---|---|---|
| `bastion-sw.js` | 156,365 | 21,963 |
| `bastion-pwa.js` | 17,614 | 4,191 |
| `form-enhance.js` | 38,911 | 7,602 |

Without the stripping, the compiler's whole standard library is included: 415
to 546 KB per script.

### March compiler problems

These are in the JavaScript target of March `main-3e39526c`. The sources work
around them. Problems 1 to 6 give no compile error.

1. **A local named like an extern is emitted as the extern.** With
   `extern ... fn start(x : Int) : String = "begin"`, the arm
   `Cons(start, rest) -> log(start)` compiles to `log(start$clo)` and passes
   the extern's closure. `emit_atom` in `lib/tir/js_emit.ml` looks up externs
   before locals, and excludes only parameters.
2. **A local named like an async function makes its function async.** Given an
   async `fn fetched(n)`, an unrelated `fn twice(fetched : Int, n : Int)` that
   waits for nothing is emitted as `async function`. A caller that the
   compiler does not know to be async then gets a promise. The same happens
   across modules.
3. **A call of a zero-argument extern with an unused result is dropped.** With
   `fn next() : Int = "next"`, `let _ = next()` emits no call.
4. **A zero-argument `blocking raises` extern emits invalid JavaScript.**
   `blocking raises fn go() : Result(Unit, String) = "go"` produces a
   `SyntaxError` when the output is loaded (a parenthesis is missing).
5. **A closure that waits is not awaited by a higher-order function.** With
   `blocking fn later(n : Int) : Int`, the list from
   `List.map([1, 2], fn n -> later(n))` holds two promises.
6. **Byte slicing is wrong around U+F780 to U+F7FF** (used by icon fonts),
   which are read as single bytes. For `"a\u{F780}b"`,
   `String.slice_bytes(s, 1, 3)` returns U+F780 followed by `b`, and
   `String.slice_bytes(s, 4, 1)` returns `""` instead of `"b"`.
7. **The output is not usable as a classic script.** It ends in a top-level
   `await main();`, which a service worker refuses, and `main` calls
   `Authority.launch_init`, which does nothing in a browser and keeps much of
   the standard library reachable. The browser WebAssembly target leaves that
   call out.

The workarounds: functions in the entry modules have names that no local has
(the build checks this, for 1 and 2); externs with an effect take an argument
(3 and 4); the worker recurses instead of using `List.map` for work that waits
(5); `mark_saved` cuts pages with `split_first` only (6); the build removes the
top-level `await` and the `launch_init` call (7).

---

## Out of scope

Offline writes, push notifications, Background Sync, saving signed-in pages,
and refreshing saved pages in the background.
