# Changelog

All notable changes to Bastion are listed here, newest first.

## Unreleased

- **`forge bastion.*` commands keep showing a program's output with newer March versions,**
  where `Process.run` captures errors in the interpreter too. `forge bastion.server`
  would have shown nothing from your app. Its output now goes to stdout, not stderr.
- `forge bastion.assets` and `forge bastion.release` show the output of esbuild and of the
  compiler as it appears.
- Fixed: `forge bastion.server` built `assets/` once and then stopped watching it, and
  `forge bastion.assets watch` stopped at once.
- Fixed: `forge bastion.assets` exited with 0 and gave no reason when a build failed or
  esbuild was missing. It says why now, and exits with 1.
- Fixed: a quote in a compile error of an island could make the running app's shell run part
  of the message.
- **HTTP/3.** `Bastion.with_http3(opts)` serves it over UDP on the same port,
  beside HTTP/2 and HTTP/1.1. It needs `with_tls`. Browsers move to it by
  themselves, and WebSockets keep working. Only an app that calls it needs
  OpenSSL 3.5. See `guides/https.md`.
- **The generated Dockerfile uses Ubuntu 26.04,** which has OpenSSL 3.5; it was
  24.04. Its health check also works when the app serves HTTPS. An image you
  already have doesn't change until you run `forge bastion.release --dockerfile` again.
- Build against March main `eac11c79`. Compiled apps no longer leak the input of
  each compressed response. On Linux, HTTP/3 uses up to 8 threads instead of one.
  A client that changed its address twice in quick succession no longer loses its
  connection.
- Fixed by the same March version: compiled code that called an app's own
  `compare`, `eq`, `show` or `hash` in another module could run the wrong function.
- **March is stricter about a few things in your app.** A module that your app
  loads can't refer to the app's main module: move what they share into a module
  of its own. Two test files can't have the same module name. A test file must
  declare the capabilities it uses itself, so one that calls `Check.all` must
  say `needs IO.Clock, IO.Process`.
- **Share functions between tests** in `test/test_helpers.march`. Test files can
  also call each other, and each file's `setup` now runs only for its own tests.
- Fixed by the same March version: a value in `url(...)` inside a `style`
  attribute of a `~H` template could write CSS.
- `Opts` can now hold a function that listens on the network. If you wrote a
  public function that takes the result of `with_http3`, its parameter is
  `opts : Opts needs c`. Code that doesn't use HTTP/3 needs no change.
- **New apps send a Content-Security-Policy.** Their `main` calls
  `BastionCSP.protect`, so a browser refuses inline scripts and styles without the
  response's nonce, and scripts, styles and fonts from other sites. Existing apps
  don't change. To add it, see `guides/request-lifecycle.md`.
- Fixed: under a Content-Security-Policy, Bastion's error pages lost their style
  and islands lost their scoped CSS.
- **A coding agent can see your running app.** `forge bastion.mcp` is an MCP
  server with seven tools: `status` (including compile errors), `logs`, `routes`,
  `queries`, `explain`, `audit` and `request`, which can also send forms and log in. New apps have a
  `.mcp.json` that starts it. In an existing app, copy the file from
  `guides/coding-agents.md`; your code doesn't change.
- **It also shows the database queries of each request,** and marks repeated, slow
  and failed ones. Reads need Depot 0.10.0; with an older version only inserts,
  updates and deletes show. For query plans in an existing app, call
  `Bastion.DevQueries.explain_with` where the pool starts.
- **`forge bastion.audit` looks for common mistakes:** no CSRF protection, no
  security headers, logins without a rate limit, weak cookies, forms without a
  token, repeated database queries, pages that fail or are too heavy. It exits with 1 on an error, so CI can
  run it. See `guides/audit.md`.
- `forge bastion.server` gives the app a random token, and the app answers
  `/_bastion/dev/*` for a local caller that has it. An app started any other
  way, such as a release, has no such endpoint.
- **New apps are safer by default.** Their `main` now runs
  `SecurityHeaders.defaults`, `Session.load`, `CSRF.ensure_token` and
  `CSRF.protect`. A production release needs the `SECRET_KEY_BASE` variable, at
  least 64 characters long, and doesn't start without it. Existing apps don't
  change.
- **`forge bastion.server` keeps its state in `.march/dev/`.** `server.json` says
  whether the app is compiling, running or failed, and on which port.
  `server.log` has the compiler's and the app's output. Scripts and coding agents
  can read them, and new apps get an `AGENTS.md` that explains how.
- **`BastionServer.with_telemetry(handler)` emits request events.**
  `["bastion", "request", "start"]` and `"stop"` were documented but never sent.
  New apps use it. In an existing app, wrap the handler you pass to `start_plug`
  and add `needs IO.Clock` to that module.
- `Bastion.Telemetry.request_start` and `request_stop` no longer pass the whole
  conn, which put cookies and tokens in front of every handler. Their metadata is
  the method, the path and, on stop, the request ID.
- Fixed: `forge bastion.routes` found no routes in a new app. It now reads
  `Router.get`, `Router.action` and `Router.scope` calls, starting from
  `lib/<app>.march`.
- `Router.routes(router)` lists a router's methods and paths.
- Fixed: `Bastion.Dev.request_timer` and `server_timing` always reported 0 ms.
  They now wrap the plug they time: `Bastion.Dev.request_timer(handler)`, not
  `conn |> Bastion.Dev.request_timer()`.
- Depends on Depot 0.9.1, which builds with a March compiler that has the fix for
  march-language/march#1703. Depot 0.9.0 doesn't. No app code has to change, but
  an app that names Depot in its own `forge.toml` should move to 0.9.1 too.
- **Islands can use `~H` values, `Json` and most of the standard library.** Bastion
  now builds against March main `91843623`. The page also supplies the clock,
  random numbers and `Math` functions, so an island that uses them loads.
- `forge bastion.build.islands` optimizes its bundles, which about halves them.
- Fixed: the forms written by `forge bastion.gen.auth` had no CSRF token, so an
  app that used `CSRF.protect` answered 403 to every login and sign-up. In an app
  that already ran the generator, add `conn` as the first parameter of each
  `render_*` function in its auth controllers, and `~H` adds the token.
- Fixed: the generated password reset form couldn't be sent. Its route was PATCH,
  which browsers don't send from a form. Change it to POST in your router.
- `Channel.push`, `Channel.topic` and `Channel.conn_id` now declare that the
  connection they take may hold functions with effects. A March compiler with the
  fix for march-language/march#1703 needs this. Current compilers accept it too,
  and no app code has to change.
- **Security: text stored in a session could set other session keys.** Keys and
  values weren't escaped, so a value containing `;current_user_id=1` was read
  back as that key. `Auth.require_auth` stores the requested path, so a crafted
  path could log a visitor in as another user. Keys and values are now escaped.
  Existing sessions keep working, including any forged before the upgrade. To
  end them, change your `secret_key_base`, which logs everyone out. Check first
  whether your app uses that key for anything else: data encrypted with the old
  key can't be read with a new one.
- Fixed: a flash message containing the characters Flash uses as separators was
  read back as several messages. They are now removed.
- Fixed: a component template (`.march.html`) built by `forge build` was named
  after its full path on disk, so it couldn't be imported.
  `src/ui/card.march.html` is now `Ui.Card`.
- Fixed: `forge bastion.server` never served a page in a new app, because it left
  out indirect dependencies such as Depot. It now starts the app with
  `forge run`. It also exited after the first edit, hid what the app printed, and
  ignored its port argument. If the app stops, it now waits for an edit instead
  of retrying. It rebuilds `.march.html` components too.
- New apps read `PORT` in development, as they already did in production.
- **Offline support (PWA), opt-in.** `Bastion.Pwa.plug` serves a web manifest,
  a service worker, its registration script and an offline page. A page is
  saved for offline use only when its handler calls `Bastion.Pwa.cacheable`
  or `cacheable_trusted`, and `Bastion.Pwa.seal` (run by `BastionServer`)
  agrees. An app that does not add the plug saves nothing. See
  [specs/pwa.md](specs/pwa.md).
- **Saved pages expire.** The service worker deletes a saved page after 30 days
  and never shows it again. `Bastion.Pwa.with_max_age(cfg, seconds)` sets another
  age.
- **Saved pages are deleted when a visitor signs out.** With the plug in use,
  `Bastion.Session.clear` makes the response send the cookie
  `bastion_pwa_clear`, and the next page deletes the saved pages.
  `Bastion.Pwa.clear_saved(conn)` does the same for an app that signs visitors
  out in another way. `Bastion.Session.was_cleared`, `rotate` (a new
  session without a sign-out) and `secure_attribute` are new.
- **Islands reconnect as soon as the network returns**, when the tab is shown
  after 30 seconds or more hidden or with its socket closed, and when the page
  comes back from the back/forward cache. The state is on
  `<html data-bastion-connection>` and in a `bastion:connection` event:
  `connected`, `offline`, `reconnecting` or `closed`. An app with its own `priv/js/march-islands.js` does not get this,
  because that file is served in preference to the bundled one.
- **`form-enhance.js` is served at `/_bastion/form-enhance.js`** by
  `IslandAssets.plug`.
- The service worker, the registration script and the form script are built
  from March (`scripts/build_march_js.py`).
- Build against March main `552d344e`. HTTP/2 requests cost about half the CPU
  on a busy connection (repeated request and response headers are reused), and
  many concurrent `Actor.call`s no longer slow each other down.
- Fixed: in the code `forge bastion.gen.auth` writes, `Accounts.confirm_user`
  returned a `String` error on two paths and a `Gate` on a third, which the new
  March rejects; it now always returns a `String`. It also stored the `Result`
  of `DateTime.now()` as `confirmed_at`, not the timestamp, as did the
  generated `user_fixture`. Apps generated earlier need the same edits.
- Fixed: after `forge bastion.assets deploy`, `Static.path`, `css_tag` and
  `js_tag` returned `/static/<name>`, where there is no file. They now read
  the manifest deploy writes, `priv/static/assets/manifest.json`, and return
  `/assets/<digested name>`, which `Static.serve("priv/static")` serves. A
  `priv/static/manifest.json` of whole URLs still works and is read first.
  `Static.path_in(root, name)` is new, for a static root other than
  `priv/static`.
- Fixed: `forge bastion.assets deploy` fingerprinted nothing in an app with
  both `assets/js/app.js` and `assets/css/app.css`, because esbuild then writes
  to `js/` and `css/` subdirectories. Those files are now digested too, and
  listed as `js/app.js` and `css/app.css`: use `Static.path("css/app.css")`. A
  link written by hand to `/assets/css/app.css` breaks at the next deploy, as
  the file is renamed. Deploying again no longer renames files digested by an
  earlier deploy.
- **`Static` keeps file contents in memory and sends precompressed files.** A
  file that has been read is served from memory (up to 4 MiB each, 64 MiB in
  all) while its size and modification time on disk stay the same, so a
  replaced file is still sent from the next request on. When `app.css.br` or
  `app.css.gz` sits beside `app.css` and the client accepts it, it is sent
  instead, with `Vary: Accept-Encoding`; a copy older than the original is
  ignored. A matching `If-None-Match` is answered without reading the file.
  The plugs now also capture `IO.Mut`, so a module that builds one needs it
  (generated apps already declare it).
- Fixed: `Static`'s ETag was only the file's length, so replacing a file with
  one of the same size answered `304` and left browsers on the old version. It
  is now made from the size and the modification time.

- **HTTPS and HTTP/2 from `Bastion.Opts`.** `Bastion.with_tls(opts, cert, key)`
  serves the port over TLS, `with_http2(opts)` adds HTTP/2 beside HTTP/1.1, and
  `with_https_redirect(opts, port)` adds a plain-HTTP port that redirects to
  it. `BastionServer.start_plug`, `start` and `spawn_n` apply them. HTTP/2 is
  never offered alone, so WebSocket upgrades keep working. `Opts` gained a
  seventh field (`ServerTransport`), so code that builds `Opts(...)` directly
  needs updating; `default_opts` and the `with_*` functions are unchanged.
  Needs March with `HttpServer.http2` (march-language/march#1603; the pin is
  now main `3e39526c`).
  `test/test_http2.sh` checks HTTP/2, the HTTP/1.1 fallback, the redirect and
  a WebSocket upgrade over TLS.

- Builds against March main `f88b27f9`, which types `Actor.call`. Depot is
  0.9.0 or later is required (its pool uses the call forms March main
  accepts).
- Fixed: `Middleware.request_id_counter` crashed the server (SIGSEGV) after a
  few dozen concurrent requests. Its counter's handler declared a message
  parameter the untyped call never sent; it is now a typed call handler,
  `on NextId(reply_to : Reply(Int))`.

### Behavior changes: enhanced forms

These apply to every app that uses `data-enhance`, with or without
`Bastion.Pwa`. An app that keeps its own `priv/js/form-enhance.js` keeps the
old behavior until it removes the copy.

| Case | Before | Now |
|---|---|---|
| The request fails (offline, reply lost) | Submitted again as a page load | A message; input kept; nothing sent again |
| Status 500 or above | Submitted again as a page load | A message; nothing sent again; the body goes to the console, so the dev error overlay is not shown |
| `method="get"` | Worked only through the resubmit | Left to the browser |
| Action on another origin | Worked only through the resubmit | Left to the browser |
| A redirect | Buttons enabled again at once | Buttons stay disabled while the next page loads |
| Script loaded twice | Each form sent twice | Sent once |

A form with no `method` is still sent as a POST by the script. A cancelable
`bastion:form-error` event lets an app show its own message.

The script still cannot read where a redirect leads, so it loads the form's
action URL with `GET`: the action needs a `GET` route that leads where the
redirect would. This has not changed.

A form whose redirect ends in a download or a 204 now stays disabled until the
page is reloaded.

`form-enhance.js` is now about 38.9 KB (7.6 KB gzipped); it was 6.9 KB (2.6 KB
gzipped).

### Behavior changes: islands and static files

These too apply with or without `Bastion.Pwa`.

- A tab shown again after 30 seconds or more hidden, and an `online` event, now
  replace an island socket that is still open, and the islands register again.
  An app that broadcasts when a channel is joined or left may see presence
  flap.
- `Static` serves a file as `immutable` only when its name ends in 8 hex
  digits, as `forge bastion.assets deploy` writes. Names such as
  `site-settings.css` and `cart-checkout.js` were taken for fingerprinted ones,
  and cached for a year; they now get one hour.

## 0.10.0 (2026-12-17)

WebSocket scale: channel and island sockets hold tens of thousands of
connections per process, broadcast without waiting on any client, and clean
up after every way a connection can end. Measured with `bench/ws_scale`.

### Response compression

- **`Bastion.Compression.wrap(plug)` compresses a plug's responses** with
  brotli or gzip, whichever the client accepts (brotli first). It covers text,
  JSON, JavaScript, XML, SVG and wasm bodies of 1024 bytes or more, adds
  `Vary: Accept-Encoding`, and makes a strong ETag weak. Set the threshold and
  levels with `wrap_with` and the `with_*` functions. It is opt-in: read the
  note on BREACH in `wrap`'s docs before wrapping pages that hold secrets. An
  app that uses it needs libbrotli installed to build.

### Panic recovery

- **A plug that panics no longer ends the request without an answer, or the
  server.** `BastionServer.start` and `start_plug` run every request through
  `ErrorOverlay.call_rescued`: a panic (`panic`, a failed match, division by
  zero) answers 500, with the error overlay and the message in dev and a
  plain "Internal Server Error" elsewhere; emits
  `["bastion", "endpoint", "exception"]` (measurement `status`; metadata
  `error`, `method`, `path`); and logs at ERROR level. Before, the panic
  exited the whole server process.
- `ErrorOverlay.rescue_errors(plug)` now takes the plug to protect and returns
  the wrapped plug. It used to take a conn and return it unchanged (a stub).
- **A telemetry handler that panics no longer breaks the code that emitted the
  event.** `Telemetry.execute`'s doc promised this, but the handler's panic
  went straight up through `execute`, so a bad handler attached to
  `["bastion"]` could still end a request after it had been rescued. Each
  handler now runs under `__try_call_val`; the others still run, and
  `Telemetry.handler_failures()` lists the last 20 failures as
  `(handler_id, "event.name: message")`.
- `Bastion.Dev` declares `needs IO.Process` (it reads `MARCH_ENV`); a test
  that loaded it failed to compile with `cap_ceiling`.

### Breaking changes

- `Opts` has six fields instead of three:
  `Opts(port, max_connections, idle_timeout, max_ws_connections,
  max_broadcast_workers, pubsub_shards)`. Code that builds or matches `Opts`
  directly must add the three new fields; `Bastion.default_opts(port)` and
  the `with_*` helpers are unaffected.
- **Island sockets refuse every channel topic by default.** An island with
  a `data-march-channel` no longer subscribes, and a `channel_push` no
  longer broadcasts, until the endpoint is given a topic policy. Before, any
  client that could open the socket could read and write any PubSub topic,
  including one a channel route guards with a join function. Add:

      IslandSocket.default_config()
      |> IslandSocket.with_topic_policy(
           fn conn -> MyApp.current_user_id(conn),
           fn (user, action, topic) -> MyApp.may(user, action, topic))

  or, if no topic in the app is private, `IslandSocket.allow_all_topics`.
  Islands without a channel are unaffected. A refused topic is answered with
  an error frame, code `topic_denied`, which the bundled runtime logs to the
  browser console.
- `IslandSocket.SocketConfig` has four fields instead of two:
  `SocketConfig(path, allowed_origins, max_connections, topic_policy)` (0 =
  use the process default; `None` = refuse every topic). Use
  `default_config` / `make_config` / `make_config_with_origins` and the
  `with_*` functions rather than the constructor.
- `Bastion.Channel.ChannelConn` has a new field,
  `sub : Option(Bastion.PubSub.Subscription)`. Build it with
  `Channel.new_conn`, not a record literal.
- `Bastion.PubSub.Subscription` is new (a handle:
  `Subscription(topic, id, slot, generation, shard)`). It had four fields on
  intermediate `main` before sharding; code that matched that shape must
  add the shard field. Treat it as opaque.
- Island push wire format: a channel broadcast now reaches the browser as
  one `{"type":"push","topic":T,"module":M,"html":…,"state":…}` frame per
  (topic, module), naming no island, instead of per-island frames. The
  bundled JS runtime handles it; custom clients must too.
- `PubSub` sub_id names are stored under a length-prefixed key, so
  `("a", "b:c")` and `("a:b", "c")` are now different subscriptions.
- Island sockets no longer subscribe under the name
  `conn:<conn_id>:<island_id>`; they hold unnamed handles, one per (topic,
  module) per connection. So `IslandServer.push_from` with a v0.9.0-style id
  no longer excludes anyone (it still excludes a named subscription, such as
  a channel connection's `Channel.sub_id`). Use
  `IslandServer.push_from_handle` to exclude a subscription by handle; island
  sockets keep their handles private, so excluding one island connection
  from app code is no longer possible (a client's own `channel_push` still
  skips the sender's (topic, module) subscription). Likewise `PubSub.unsubscribe_all(conn_id)`
  no longer reaches island subscriptions; island sockets drop their own on
  close and on panic.
- Topics starting with `\x01prep:` (byte 0x01, then `prep:`) are reserved
  for `PubSub.subscribe_prepared`. Every public PubSub function that takes a
  topic refuses one: `subscribe` / `unsubscribe` do nothing,
  `subscribe_handle`, `subscribe_handle_named` and `subscribe_prepared`
  return an inert handle (topic `""`, id -1) that `unsubscribe_handle` and
  `broadcast_from_handle` ignore, broadcasts send nothing,
  `subscriber_count` is 0 and `delivery_plan` is empty. A channel join on
  such a topic is refused with `{"reason":"reserved_topic"}` before any
  route's join function runs, and the island socket refuses a
  `channel_push` or channel `init` naming one, whatever its topic policy.

### Added

- Per-endpoint WebSocket connection limit (`Bastion.WsLimit`), default
  10,000 per endpoint, counted separately for each channel and island path
  and apart from `HttpServer.max_connections`. Over the limit an upgrade
  gets `503` with `Retry-After: 1`. Configure with
  `Bastion.with_max_ws_connections`, `WsLimit.set_default_max`, or
  `IslandSocket.with_max_connections` for one island endpoint.
- Non-blocking broadcasts: every frame to a channel or island socket is
  queued (`Bastion.WsSend`, `WebSocket.send_queued`). A client more than
  `MARCH_WS_SENDQ_MAX` bytes behind (runtime default 1 MiB) is closed with
  `Close(1013, "send queue full")`; a frame larger than the cap is accepted
  only on an empty queue. wss:// now behaves like ws:// here.
- Parallel PubSub delivery above 512 subscribers, capped by
  `Bastion.with_max_broadcast_workers` / `PubSub.set_max_workers`
  (default 2).
- Optional PubSub sharding: `Bastion.with_pubsub_shards` /
  `PubSub.set_shards` (default 1; process-wide, frozen by the first
  subscribe).
- PubSub handles: `subscribe_handle`, `subscribe_handle_named`,
  `unsubscribe_handle`, `broadcast_from_handle`; and
  `subscribe_prepared`, which builds one frame per key per broadcast on the
  broadcasting task.
- `IslandServer.push_from_handle` (exclude one subscription by a handle
  your code holds).
- `BastionServer.apply_opts` (the startup settings `start_plug` applies).
- Dead peers: the March runtime's TCP keepalive closes vanished clients
  (about 90 s by default, `MARCH_WS_KEEPALIVE_*`), releasing their slot and
  subscriptions.
- `bench/ws_scale` load harness and a Terraform + Ansible kit for the 1M
  socket run.

### Changed

- Bastion builds and is tested against March `main-a4a7676c`, a commit after
  the 0.10.0 release (was `main-3131fdfd`). It carries the `march check` fix
  (march-language/march#1563) that CI's logger-app check needs. No source
  changes were needed.
- Island sockets hold one refcounted subscription per (topic, module) per
  connection; a broadcast renders once per (endpoint, module) and every
  connection on that endpoint is sent the same frame String.
- Island render runs on the broadcasting task, never on a delivery worker:
  a render that panics on a payload (an island's `channel_push` carries the
  client's payload) closes only the broadcasting connection instead of
  exiting the process.
- A panicking channel or island handler closes only its connection, after
  its subscriptions and `WsLimit` slot are released (process exit remains
  under `MARCH_WS_OS_THREADS=1`).
- `BastionServer` applies `Opts.max_ws_connections` and
  `Opts.max_broadcast_workers` only when they differ from the defaults, as
  it already did for `Opts.pubsub_shards`, so default Opts keep a value the
  app set directly.

### Fixed

- An upgrade with an empty or over-256-byte `Sec-WebSocket-Key` no longer
  leaks a connection slot: it is answered `400` before the slot is taken.
- `Opts.max_ws_connections` now reaches island sockets whose plug was built
  before `BastionServer.start_plug` (the limit is read per upgrade).
- Path helpers generated by `forge bastion.routes --gen` now encode each
  parameter as exactly one path segment (new `Bastion.PathSegment.encode`).
  Before, they concatenated it raw: `user_path("a/b")` linked to another
  route, `"x?y=1"` started a query, `"#top"` a fragment, `".."` climbed a
  level and `"red shoes"` put a raw space in the href. Parameters are now
  percent-encoded, and a value of only dots is replaced with `zSoyz`, as a
  `~H` path hole does. Re-run `forge bastion.routes --gen` to pick it up.

### Known limits

- A few runtime-side drops of an upgrade (a wss:// connection closing while
  its upgrade waits behind pipelined responses, a failed handler spawn, a
  later plug rewriting the upgrade response) still leak one slot each; see
  `lib/security/ws_limit.march`. Closing them needs a March runtime hook.
  The first is an attacker-reachable DoS on wss:// served by Bastion: a
  client that pipelines a GET and an upgrade and then stalls or resets leaks
  a slot each time, and about 10,000 attempts lock the endpoint at 503.
  Until the March fix lands, terminate TLS at a proxy in front of Bastion.
- A render panic during `IslandServer.push` from an HTTP handler most likely
  exits the process (only WebSocket handlers have a panic catcher).
