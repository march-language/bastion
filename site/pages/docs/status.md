---
title: What works today
description: Which parts of Bastion are built, which are partial, and which are only planned.
---

# What works today

Bastion is at version 0.10. This page is a short version of the [feature list](https://github.com/march-language/bastion/blob/main/specs/features.md) kept with the source, which names every module and function.

## Built

| Area | What you get |
|---|---|
| Requests | Routing with nested routers, middleware pipelines, controllers, error pages, brotli and gzip compression, HTTPS and HTTP/2 |
| HTML | `~H` templates that escape text, component files with named slots, forms, flash messages |
| Input | Validation with `Gate`, file uploads, idempotency keys |
| Security | Signed cookie sessions, CSRF protection, content security policy, CORS, rate limits, password hashing, login middleware |
| Live updates | Channels and PubSub over WebSockets, and islands whose state the server pushes |
| Offline | A web manifest, a service worker, and pages you mark as safe to save |
| Data | PostgreSQL through Depot, with migrations and generators |
| Running it | Structured logs, metrics, health checks, draining for deploys, release builds with an optional Dockerfile |
| Testing | Helpers for requests, login, channels, islands and a database sandbox |

## Partial

- **Islands in the browser.** The browser scripts, server rendering and the WebSocket loop work, so an island can update by asking the server. Running an island's own March code in the browser as WebAssembly isn't ready.
- **OpenTelemetry.** Bastion builds valid trace data but doesn't send it anywhere yet.
- **Error overlay.** A crash shows an overlay in development and a plain error page in production. The console for inspecting the crashed request isn't built.
- **Route helpers.** `forge bastion.routes --gen` writes typed path helpers. Nothing yet checks at compile time that every link uses them.

## Planned

Scoped CSS with a `~CSS` sigil, configuration from environment variables, presence tracking, background jobs, static site generation, and translations.
