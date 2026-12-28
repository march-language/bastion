# Bastion: Developer Experience

**Status**: Draft | **Version**: 0.1 | **Part of**: [Bastion Design Spec](README.md)

---

## Live Reload

`forge dev` provides automatic code reloading during development:

```bash
forge dev
# ✓ Compiling my_app (0.34s)
# ✓ Compiling 2 WASM islands (0.89s)
# ✓ Bastion running at http://localhost:4000
# ✓ Live reload enabled — watching src/, priv/static/
```

When files change:

- **Server code changes** (`.march` files in `src/`): Recompile and hot-reload the server module. Active WebSocket connections are preserved — only new HTTP requests use the updated code.
- **Template changes** (files with `~H` sigils): Recompile the affected template function and trigger a browser refresh via a WebSocket reload channel.
- **Island changes** (`.march` files in `src/**/islands/`): Recompile the affected island to WASM, push the new bundle to the browser, and replace the running island. Island state is reset on reload.
- **Static asset changes** (files in `priv/static/`): Trigger a browser refresh. No server restart needed.
- **CSS changes**: If using an external CSS tool via `forge.toml` hooks, the hook re-runs and Bastion refreshes the browser.

---

## Dev Error Overlay

When a request handler crashes in development, Bastion renders a rich error page instead of a generic 500. The error overlay shows:

- The exception type and message
- A full stack trace with source code context (the relevant lines of March code highlighted)
- The conn state at the time of the crash (method, path, headers, params, assigns)
- The middleware pipeline stage where the error occurred
- Timing information (how long each middleware step took before the crash)

```march
# Automatically enabled in dev, disabled in prod
# config/dev.march
fn error_handler() do
  Bastion.Dev.ErrorOverlay  # rich HTML error page
end

# config/prod.march
fn error_handler() do
  MyApp.ErrorHandler         # custom production error handler
end
```

The error overlay is styled inline (no external CSS dependency) and includes a copy-to-clipboard button for the stack trace. It is **never** shown in production — Bastion verifies the environment before rendering it.

---

## Dev-Only Middleware

Bastion includes middleware that's useful in development but disabled in production:

```march
mod Bastion.Dev do
  # Wraps a plug and adds a header with the time it took
  fn request_timer(plug) -> plug
  # Adds: X-Request-Time: 12ms

  # The same time, for the browser's network panel
  fn server_timing(plug) -> plug
  # Adds: Server-Timing: total;dur=12
  # Planned: a breakdown (middleware, db, render)

  # Logs the full conn state (headers, params, assigns) for debugging
  fn conn_inspector(conn: Conn) -> Conn
end
```

Wrap your handler with them in development:

```march
fn call(conn) do
  let app = fn c -> c |> Bastion.Security.Headers.defaults()  # ... rest of pipeline
  let app = if Bastion.Dev.dev_env() do Bastion.Dev.request_timer(app) else app end
  app(conn)
end
```

---

## `forge dev` Dashboard

When running `forge dev`, the terminal displays a live dashboard showing:

```
┌─ Bastion Dev Server ──────────────────────────────────────────────┐
│ http://localhost:4000                                              │
│                                                                    │
│ Requests: 142 total | 0 errors | avg 1.8ms                       │
│ WebSocket: 3 connections                                           │
│ Islands:   2 compiled (search_bar: 42KB, chat_widget: 58KB)      │
│ Vault:     3 tables (response_cache: 24 entries, 18KB)            │
│                                                                    │
│ Last reload: src/my_app/router.march (0.12s ago)                  │
└───────────────────────────────────────────────────────────────────┘
```
