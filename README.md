# Bastion

**Bastion is March's web framework — the Phoenix to March's Elixir.**

It gives you server-rendered HTML by default, typed WASM *islands* for the parts
of the page that need to be interactive, pattern-matched routing, typed
middleware pipelines, and real-time WebSocket channels — all written in
[March](https://github.com/march-language/march), typed end to end.

**New here? Start with the [guides](guides/README.md).** They assume no March experience.

---

## Design philosophy

Bastion is built around a handful of opinions:

- **Server-first, islands where you need them.** Pages are rendered on the
  server and shipped as HTML. Interactivity is added surgically through
  *islands* — self-contained `init / update / render` components (Elm-style)
  that are written in March, server-rendered for the first paint, and hydrated
  as WASM in the browser. There is no monolithic SPA and no client/server type
  drift: the same typed island runs in both places.

- **The connection is a value.** Every request is a single `Conn` value threaded
  through a pipeline of *plugs* (`Conn -> Conn`). Middleware, routing,
  controllers, and after-send hooks are all just plugs. This is the plug/Conn
  model from Phoenix, made typed.

- **Types all the way through.** Routing matches on method + path via function
  heads, middleware pipelines track the conn's state transitions in the type
  system, forms validate through changeset-style `Gate` pipelines, and island
  messages/state are typed March values. If it compiles, the wiring is sound.

- **Batteries included, no magic.** Auth, sessions, CSRF, CORS, security
  headers, caching, rate limiting, PubSub/channels, uploads, idempotency,
  telemetry, and a Depot (Postgres) integration all ship in `lib/`. They are
  ordinary March modules you compose explicitly — nothing is injected behind
  your back.

- **The framework is a library.** Bastion has no runtime daemon of its own. You
  build a plug, hand it to `BastionServer.start_plug`, and that is your app.
  Generators (`forge bastion.gen.*`) scaffold code you own and can read.

---

## Requirements

- The **March compiler and `forge` build tool**. Bastion depends on the March
  compiler at `/Users/80197052/code/march` (see `CLAUDE.md`); build `forge` from
  that toolchain and put it on your `PATH`.
- **Clang with WASM support** to compile browser islands.
- **PostgreSQL**, only if you use the Depot database integration.

## Install

Bastion is a March library (`type = "lib"` in `forge.toml`). To use it in an
application, add it as a dependency in your app's `forge.toml`:

```toml
[deps]
bastion = { path = "/path/to/bastion" }
# or, once published to a git remote:
# bastion = { git = "https://github.com/march-language/bastion.git", branch = "main" }
```

To work on Bastion itself:

```bash
git clone <bastion-repo> bastion
cd bastion
forge check        # fast typecheck of the whole project
forge test         # run the test suite
```

Scaffold a brand-new application with the generator:

```bash
forge bastion.new my_app
cd my_app
forge bastion.server        # restarts on every edit, on http://localhost:4000
```


### Published package smoke test

Run `ci/check_new_app.sh --published VERSION` from this checkout with the
pinned March toolchain on your PATH. The test resolves that exact Bastion
version from Forge, scaffolds a disposable app, and checks that its packaged
release serves health, CSS, and the island runtime. GitHub Actions exposes the
same check through the CI workflow's `bastion_version` input.

---

## Basic usage

### A minimal app

Routing matches method + path; handlers are plugs (`Conn -> Conn`). You compose
middleware into a pipeline and hand the resulting plug to the server:

```march
mod Hello do
  fn home(conn : Conn) : Conn do
    Response.html(conn, 200, "<h1>Hello from Bastion</h1>")
  end

  fn health(conn : Conn) : Conn do
    Response.json(conn, 200, "{\"status\":\"ok\"}")
  end

  fn main() : Unit do
    let router =
      Router.new()
      |> Router.get("/",       home)
      |> Router.get("/health", health)

    let plug = fn conn ->
      Middleware.pipeline([
        Middleware.request_id,
        Middleware.logger,
        Router.to_plug(router)
      ], conn)

    BastionServer.start_plug(plug, Bastion.default_opts(4000))
  end
end
```

A fuller, runnable version — scopes, path/query params, JSON bodies, static
files, and a 404 fallback — lives in
[`examples/blog.march`](examples/blog.march).

### HTTPS, HTTP/2 and HTTP/3

Turn on TLS, HTTP/2 and a redirect from plain HTTP in the options; handlers
and middleware don't change:

```march
let opts = Bastion.default_opts(443)
  |> Bastion.with_tls("/etc/letsencrypt/live/example.com/fullchain.pem",
                      "/etc/letsencrypt/live/example.com/privkey.pem")
  |> Bastion.with_http2()
  |> Bastion.with_https_redirect(80)

BastionServer.start_plug(plug, opts)
```

- **HTTP/2 is always served beside HTTP/1.1.** Browsers pick HTTP/2 when they
  connect; WebSocket upgrades (channels, islands) open their own HTTP/1.1
  connection and keep working.
- **The certificate files are re-read when they change**, so a renewed
  certificate needs no restart.
- **Size rate limits per request.** One HTTP/2 connection carries many
  requests at once, so a per-connection guess undercounts.
- **Bundling matters less.** With many requests sharing one connection, a
  page that loads a dozen small assets costs about what one bundle did.
- **HTTP/3 is one more line,** `|> Bastion.with_http3()`, on a machine with
  OpenSSL 3.5. Browsers move to it by themselves. See
  [the guide](guides/https.md) for the firewall and port rules.
- TLS, HTTP/2 and HTTP/3 need a compiled build (`forge build`); the development
  server is plain HTTP/1.1.

### Request & response helpers

- **Request:** `Request.query_param`, `Request.path_param`, `Request.json_body`
- **Response:** `Response.html`, `Response.json`, `Response.text`,
  `Response.not_found_`, `Response.bad_request`, plus `redirect` / `assign` /
  `send_resp` from the controller helpers.
- **Routing:** `Router.get/post/...`, `Router.scope("/api/v1", sub_router)`,
  `Router.to_plug`.
- **Middleware:** `Middleware.pipeline([...])` runs plugs in order and halts
  early if a plug marks the conn sent/halted; `Middleware.compose` is the
  two-plug shorthand.

### Route listing and path helpers

In a generated app, `forge bastion.routes` lists registered routes, including
scope prefixes. `forge bastion.routes --gen` writes `lib/<app>_routes.march`
with typed path helpers.

To use these commands with an existing `Router`-based app, set `router` in the
`[bastion]` section of `forge.toml` to the name of a March module with a public
`build() : Router` function. Call that same function to build your server's
router. The CLI calls `build()` without starting the server, so keep server
startup outside that function.

`Router` uses an explicit HEAD route when one exists, then tries the GET route.
A method mismatch on a known path returns 405 with the allowed methods. An
unknown path returns 404.

### Islands (typed interactivity)

An island is an `init / update / render` component. It runs on the server for
SSR, and `forge bastion.build.islands` compiles it to WASM for the browser. The
[islands guide](guides/islands.md) builds one from start to finish. A
server-side island looks like this:

```march
mod CounterIsland do
  import Islands

  type State = { count : Int }
  type Msg   = Increment | Decrement | Reset | SetValue(Int)

  fn initial() : State do { count: 0 } end

  fn update(state : State, msg : Msg) : State do
    match msg do
    Increment   -> { count: state.count + 1 }
    Decrement   -> { count: state.count - 1 }
    Reset       -> { count: 0 }
    SetValue(n) -> { count: n }
    end
  end

  fn render(state : State) : String do
    "<div class=\"counter\">" ++
    "<button data-on-click=\"Decrement\">-</button>" ++
    "<span>" ++ int_to_string(state.count) ++ "</span>" ++
    "<button data-on-click=\"Increment\">+</button>" ++
    "</div>"
  end

  -- Wrap render output with hydration metadata for a page template:
  fn ssr(state : State) : String do
    Islands.wrap("CounterIsland", Islands.eager(), encode_state(state), render(state))
  end
end
```

`data-on-click="Increment"` tells the JS runtime to route the click back into
`update` as a typed `Msg`. The island can be tested entirely on the server, in
pure March, with no browser — see
[`examples/counter_island.march`](examples/counter_island.march) and
`Bastion.Test.Island`.

---

## Commands

Bastion's tooling is registered as `forge bastion.*` tasks (see `forge.toml`):

| Command | What it does |
|---------|--------------|
| `forge check` | Fast typecheck of the whole project |
| `forge test` | Run the test suite |
| `forge bastion.new <app>` | Scaffold a new Bastion application |
| `forge bastion.server` | Dev server that restarts when you edit a file |
| `forge bastion.mcp` | Lets a coding agent see the dev server ([guide](guides/coding-agents.md)) |
| `forge bastion.audit` | Looks for common security and speed problems ([guide](guides/audit.md)) |
| `forge bastion.console` | Interactive REPL with app context loaded |
| `forge bastion.routes` | Print the route table (`--gen` emits typed path helpers) |
| `forge bastion.gen.handler` | Generate a request handler |
| `forge bastion.gen.island` | Generate a WASM island |
| `forge bastion.gen.channel` | Generate a WebSocket channel handler |
| `forge bastion.gen.auth` | Generate auth boilerplate (users, tokens, controllers) |
| `forge bastion.gen.context` | Generate a context + schema + CRUD + migration |
| `forge bastion.gen.migration` | Generate a Depot migration |
| `forge bastion.depot.migrate` / `.rollback` / `.reset` | Manage database migrations |
| `forge bastion.build.islands` | Compile all WASM islands |
| `forge bastion.assets` | Build and fingerprint static assets |
| `forge bastion.release` | Build a production release (`--dockerfile`) |

> After editing any `.march` file, run `forge check` to typecheck before
> proceeding.

---

## What's included

Implemented and usable today: the HTTP conn/plug pipeline, pattern-matched
routing, typed middleware, island SSR + hydration runtime, `~H` templates,
static file serving, auth / sessions / CSRF / CORS / security headers, `Gate`
form validation, flash messages, cookie sessions, caching (ETag + fragment +
response), rate limiting, PubSub + channels, uploads, idempotency keys,
telemetry + metrics + structured logging, a Depot (Postgres) integration, a dev
dashboard, and the full generator + release toolchain.

Panic recovery in some development error paths and OTLP export are still under
development.

---

## Compiling browser islands

Run `forge bastion.gen.island StatusPanel --compile` to generate a client island
and build its WASM bundle. The generated module uses `render(state_json) : IOList`
for WASM and provides `render_html(state_json) : String` for server rendering.
The bundle is content-hashed and added to `priv/static/islands/manifest.json`
after compilation succeeds. Run `forge bastion.build.islands` to build all
annotated islands in the project.
