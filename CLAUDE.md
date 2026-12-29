# Bastion

Bastion is March's web framework — the Phoenix to March's Elixir. It provides server-side rendering, typed WASM islands for client-side interactivity, pattern-matched routing, typed middleware pipelines, and real-time WebSocket support via Channels.

**Compiler dependency**: This repo depends on the March compiler at `/Users/80197052/code/march`.

---

## Searching the codebase

**Use `forge search` to find modules, functions, types, and other code constructs.** This is the primary way to discover what exists in the codebase.

```
forge search "function_name"    # search for a function
forge search "ModuleName"       # search for a module
forge search "type_name"        # search for a type
```

**`forge search` is always the preferred way to search `.march` files.** Use it instead of Grep/grep whenever the target is March code — names, types, docstrings, or constructors.

---

## Language

Bastion is written in March. Before writing any March code:
- Use the **march-lang skill** (`.claude/skills/march-lang/SKILL.md`) for the full language reference — syntax, builtins, stdlib API, testing patterns, and common pitfalls.
- See `syntax_reference.md` in the repo root for a quick reference.

Key March conventions used throughout this codebase:
- Modules: `mod Name do ... end`
- Interfaces / behaviours: `interface` / `impl` (not `@behaviour`)
- Functions: `fn` (public), `pfn` (private)
- No semicolons
- Lambdas: `fn x -> expr` only (no `do...end` block form)
- Templates: `~H"""..."""` sigil (HTML). (`~CSS` scoped CSS is specced but not implemented yet.)
- `if` always needs an `else` branch; there is no `then`
- Functions that do IO declare it: `fn main() needs IO.Console do ... end`
- No `pub` keyword — all `fn` are public, `pfn` are private

---

## Build Commands

Bastion uses `forge` (the March build tool, defined in `forge.toml`):

```bash
forge check          # fast typecheck (use after every .march edit)
forge build          # compile the project
forge lint --strict  # run the linter
forge test           # run all tests
forge bastion.new             # scaffold a new Bastion app
forge bastion.server          # start the dev server with live reload
forge bastion.mcp             # MCP server: lets a coding agent see the dev server
forge bastion.audit           # look for common security and speed problems
forge bastion.console         # REPL with the app loaded (--server also starts HTTP)
forge bastion.routes          # print routes (--gen writes typed path helpers)
forge bastion.assets          # esbuild bundling: build | deploy | watch
forge bastion.lower           # lower a .march.html template to a .march module
forge bastion.release         # build a release
forge bastion.build.islands   # build WASM island bundles

forge bastion.gen.handler     # generate a new request handler
forge bastion.gen.island      # generate a new WASM island
forge bastion.gen.channel     # generate a channel handler
forge bastion.gen.context     # generate a context + schema for a table
forge bastion.gen.schema      # generate a Depot schema
forge bastion.gen.auth        # generate auth boilerplate
forge bastion.gen.migration   # generate a Depot (Postgres) migration

forge bastion.depot.migrate     # run pending migrations
forge bastion.depot.rollback    # roll back the last migration
forge bastion.depot.migrations  # list migrations and their status
forge bastion.depot.reset       # roll back all migrations, re-apply (dev only)
```

> The `bastion.*` tasks are the commands registered in `forge.toml` (see
> `[archive.task.*]`). There is no bare `forge dev` / `forge gen.*`.

**When you change a public API, update the guide that covers it in `guides/` and its
example, then run `sh ci/check_guides.sh`.** The website in `site/` publishes the guides
and quotes `guides/examples/invoices/invoices.march`; a new guide also needs a line in
`site/lib/nav.march`.

**After editing any `.march` file, run `forge check` to typecheck the whole project quickly before proceeding.**

After editing `priv/march/`, `lib/pwa/pwa_rules.march` or `lib/view/form_rules.march`, run
`python3 scripts/build_march_js.py`, then `python3 scripts/gen_island_runtime.py` (run the
latter after any `priv/js` edit). The built files are committed; see `specs/pwa.md`.

---

## Project Layout

```
bastion/
├── CLAUDE.md                  # this file
├── forge.toml                 # build config (deps, targets)
├── syntax_reference.md        # March language quick reference
├── lib/                       # framework source (March), grouped by domain
│   ├── bastion.march          # framework entry point (stays at lib/ root)
│   ├── http/                  # request/response pipeline, routing, controllers
│   │   ├── conn.march · conn_states.march · request.march · response.march
│   │   ├── router.march · bastion_server.march
│   │   └── controller.march · fallback_controller.march
│   ├── middleware/            # middleware, typed_middleware, depot_middleware, compression
│   ├── security/             # auth, gate, session, csrf, cors, crypto, hkdf,
│   │                          #   security_headers, bastion_csp, rate_limit,
│   │                          #   ws_limit(+_model)
│   ├── islands/              # islands, island_view/_assets/_css/_server/_socket,
│   │                          #   island_runtime_js, json_escape
│   ├── channels/             # channel, channel_server, pubsub, pubsub_model, topic_subs
│   ├── view/                 # html, css, js, form, flash, error_view, error_overlay, form_rules
│   ├── pwa/                  # pwa (manifest, worker routes, seal), pwa_rules
│   ├── assets/               # static.march, upload.march
│   ├── cache/                # cache, etag, idempotency
│   ├── observability/        # logger, metrics, otel, telemetry(+_aggregator), health
│   ├── runtime/              # registry, cmd, fs, dev, dev_endpoint
│   ├── testing/              # test, test_conn/_auth/_channel/_depot/_island
│   └── forge/                # forge CLI tasks, one file per `bastion.*` command
├── guides/                    # user guides; every sample compiles (guides/examples/)
├── site/                      # website: landing page + docs, built with Sigil (site/README.md)
├── priv/
│   ├── march/                 # March sources of the service worker, page and form scripts
│   ├── js/                    # browser scripts; bastion-sw, bastion-pwa, form-enhance are generated
│   └── static/                # static assets (JS runtime, WASM bundles)
├── specs/                     # design specs (source of truth for unimplemented features)
│   ├── README.md              # spec index
│   ├── features.md            # feature status (implemented / in-progress / planned / future)
│   ├── todos.md               # prioritized todo list
│   ├── architecture.md        # framework architecture overview
│   ├── islands-data-flow.md   # canonical islands data flow design ← READ THIS
│   ├── islands.md · wasm-islands.md  # island architecture + hydration
│   ├── routing.md
│   ├── middleware.md
│   ├── templates.md
│   ├── channels.md · pubsub.md
│   ├── auth.md · auth-session-database.md · cookies.md
│   ├── security.md
│   ├── csp.md
│   ├── vault.md
│   ├── caching.md
│   ├── pwa.md
│   ├── depot-integration.md
│   ├── static-files.md · uploads.md
│   ├── css-styling.md
│   ├── js-interop.md
│   ├── error-handling.md
│   ├── generators.md
│   ├── dev-experience.md
│   ├── testing.md · test-sandbox.md
│   ├── configuration.md
│   ├── deployment.md · deployment-guide.md · hot-deploy.md
│   ├── logging.md · telemetry.md
│   ├── performance.md
│   ├── open-questions.md      # open design questions + v1 exclusions
│   └── ...
├── test/                      # framework tests
└── examples/                  # example Bastion applications
```

> **Module resolution & lib/ subfolders.** Modules are imported by name
> (`import Conn`), and the compiler resolves `import X` to `x.march` by
> filename. `forge` puts `lib/` **and all of its subdirectories** on the
> module search path (`MARCH_LIB_PATH`), so modules can live in any subfolder
> without changing a single `import`. Keep module filenames unique across the
> whole `lib/` tree — two files with the same basename in different folders
> would collide. (This subfolder support comes from a forge patch in the
> March toolchain — see `specs/lib-reorganization.md`.)

---

## Key Design Docs

| Doc | What it covers |
|-----|---------------|
| `specs/islands-data-flow.md` | **Canonical islands data flow design** — Server/Client modes, parent-child binding, event dispatch, forms, channel sync. This supersedes the global `window.marchIslands.send` model. |
| `specs/wasm-islands.md` | Island declaration, SSR, hydration strategies, actor-per-island model |
| `specs/routing.md` | Pattern-matched routing, route delegation |
| `specs/middleware.md` | Typed middleware pipeline, conn state transitions |
| `specs/templates.md` | `~H` sigil design (implemented: `~H` lowers in any `.march` file; see also `template-file-format.md`) |
| `specs/channels.md` | WebSocket channel handlers |
| `specs/open-questions.md` | Open design questions, v1 exclusions, post-v1 roadmap |
| `specs/features.md` | Feature status by area |
| `specs/todos.md` | Prioritized todo list |

---

## Choosing Island Options

An island is chosen along three independent axes: **who owns its state**
(dataflow mode), **when it hydrates** (strategy), and **how it is wrapped**
(the `Islands.wrap_*` variant). All of these live in `lib/islands/islands.march`.

> From outside the `Islands` module, use the accessor functions
> (`Islands.eager()`, `Islands.client_mode()`, …), not the constructors
> (`Islands.Eager`). A constructor doesn't carry its fully qualified type
> across module boundaries.

### 1. Dataflow mode: who owns the state?

| Mode | Accessor | Use when | Notes |
|------|----------|----------|-------|
| **Server** | `Islands.server_mode()` | The truth lives on the server and the island only displays it: scoreboards, live dashboards, notification counts, anything several users see | Read-only projection. `data-on-*` handlers are **forbidden** (rejected at compile time; `Islands.validate_server_html` checks the same thing at runtime). Updates arrive only through a channel; push them with `Bastion.IslandServer.push/2` |
| **Client** | `Islands.client_mode()` | The island's own UI state that the server doesn't need to own: toggles, counters, tabs, local form state, preferences | Events go to the island's `update`. If you add a channel, it is a last-write-wins sync sidecar; the island still owns its state |
| Collaborative | — | Not available | CRDT multi-client editing is Phase 2. Don't design for it |

Rule of thumb: if two browser tabs must always agree, use **Server**. If the
state belongs to this one view, use **Client**. Add a channel to a Client
island only when the state should survive reloads or sync across sessions.

> Client-mode logic runs as WASM in the browser. Build it with
> `forge bastion.build.islands`; `guides/islands.md` lists what an island
> can't use (files, sockets, actors, `Vault`).

### 2. Hydration strategy: when does the island wake up?

| Strategy | Accessor | Trigger (`priv/js/march-islands.js`) | Use for |
|----------|----------|--------------------------------------|---------|
| `Eager` | `Islands.eager()` | Immediately on page load | Above-the-fold UI that must respond at once: nav, search box, primary CTA |
| `Lazy` | `Islands.lazy_hydrate()` | After the page `load` event | Visible but non-urgent UI. Lets the page finish loading first |
| `OnIdle` | `Islands.on_idle()` | `requestIdleCallback` (2 s timeout; `setTimeout` fallback) | Analytics widgets, non-critical enhancements |
| `OnInteraction` | `Islands.on_interaction()` | First click, focus or keypress on the island | Rarely used but heavy UI: date pickers, rich editors, menus |
| `OnVisible` | `Islands.on_visible()` | Scrolled into view (IntersectionObserver, 10% threshold) | Below-the-fold content: comments, carousels, long-list items |

> Note: viewport-triggered hydration is `OnVisible`. `Lazy` only waits for the
> page `load` event.

Default to the **latest** strategy that still feels instant. Server-rendered
HTML is visible before hydration, and initial props in `data-march-state` are
available right away, so deferring hydration costs nothing visible.

### 3. Wrapper: how is it embedded?

| Need | Use |
|------|-----|
| A plain island with SSR HTML | `Islands.wrap(name, strat, state_json, ssr_html)`, or `wrap_eager` |
| A display-only Server island | `Islands.wrap_server(name, state_json, ssr_html)` (eager, no listeners) |
| An explicit mode and/or scoped CSS | `wrap_with_dataflow(name, strat, mode, state_json, css, ssr_html)`, `wrap_with_css` |
| A Client island synced through a channel, or a Server island fed by one | `wrap_with_channel(…, channel_topic)` |
| A child island bound to a parent | `wrap_child(name, parent_id, …)`. Use `wrap_child_with_event` to dispatch an event upward and `wrap_child_with_id` to address a specific child. Children dispatch to their parent only; there is no synthetic bubbling |
| A form with a submit → validate → redirect lifecycle | `wrap_form(name, strat, state_json, form_html, channel_topic, redirect)` |
| A purely client-rendered island with no SSR markup (rare: it costs first paint and SEO) | `client_only(name, strat, state_json)` |

In templates, prefer the `IslandView` helpers (`island`, `island_server`,
`island_child`, `island_with_channel`, …) over calling `Islands.wrap_*`
directly. See `specs/islands-data-flow.md` for parent–child binding and
event dispatch.

---

## Current State

The core request/response pipeline, routing, middleware, island SSR, static file
serving, **auth, sessions, CSRF, channels/PubSub, Vault, caching, security
headers/CORS, observability, and the `forge bastion.*` generators** are
implemented in `lib/`. `~H` templates work both in plain `.march` files
(lowered by the March compiler's desugar pass) and in `.march.html` files
(lowered by `forge bastion.lower`), including the component system
(`<.Component>`, named slots). The remaining
gaps are mostly operational hardening (real OTLP export, config/TLS, the
crash REPL).

The biggest blockers:
1. The error-overlay crash REPL (`/_bastion/debug/:id` answers 404) needs
   `March.Repl`. Panic recovery itself works: `ErrorOverlay.call_rescued`
   catches with `__try_call_val`, and `BastionServer` runs every request
   through it
2. Wiring an outbound HTTP client — March's stdlib now has `HttpClient`
   (`stdlib/http_client.march`), but `otel.march` still discards OTLP payloads
   and outbound webhooks aren't built on it yet

Check `specs/features.md` for the full picture before starting any feature work.
