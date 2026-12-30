---
title: Audit your app
description: Find missing protections and heavy pages with one command.
---

# Audit your app

`forge bastion.audit` looks for common mistakes in your app: a form that another website could send, a page without security headers, a login that anyone can guess at full speed.

```sh
forge bastion.audit
```

```text
error: no-csrf (lib/my_app.march:27, MyApp.build_router)
  POST /posts can change data, but nothing calls CSRF.protect. Another website could send the form for a visitor who is logged in.

Checked the code and 4 pages.
1 error, 0 warnings, 0 notes. What each one means: https://march-language.github.io/bastion/docs/audit.html
```

It takes 10 to 20 seconds.

## What it looks at

**Your code.** The compiler knows which functions your `main` can reach. The audit asks whether `CSRF.protect` is one of them, for example.

**Your pages,** if `forge bastion.server` is running. The audit sends a `GET` to each route without a parameter, up to 50 of them, and reads the answers. It isn't logged in, and it never sends a `POST`. If the app isn't running, it checks the code and says that it skipped the pages.

> **No findings doesn't mean your app is safe.** The audit knows that your app calls `CSRF.protect`. It doesn't know whether every route goes through it. It can't see that a page shows one user another user's data. Read a finding as "check this".

## The rules

An **error** should be fixed before you deploy. A **warning** is usually worth fixing. A **note** is about speed.

### In the code

| Rule | Kind | What to do |
|---|---|---|
| `no-csrf` | error | A `POST`, `PUT`, `PATCH` or `DELETE` route exists, and nothing calls `CSRF.protect`. Call it before your router, as a new app does. If your app only takes JSON from programs that send no cookies, ignore this rule |
| `no-security-headers` | warning | Call `SecurityHeaders.defaults(conn)` first in your handler |
| `login-without-rate-limit` | warning | Call `RateLimit.check` before you check a password |
| `open-topics` | warning | `IslandSocket.allow_all_topics` lets every visitor subscribe to every topic. Use `IslandSocket.with_topic_policy` if some topics are private |
| `open-cors` | warning | `Cors.config_open` lets every website read your answers. List the websites with `Cors.config`. If your API is public, ignore this rule |

### In the pages

| Rule | Kind | What to do |
|---|---|---|
| `page-fails` | error | The page answers with a status of 500 or more. Look in the log |
| `form-without-token` | error | A form sends a `POST` without the `_csrf_token` field, so `CSRF.protect` will refuse it. See [Forms](forms.md) |
| `page-without-csp` | warning | Send a `Content-Security-Policy` header, which limits what an injected script can do. New apps do. In an older app, call `BastionCSP.protect(conn)` after `SecurityHeaders.defaults(conn)`, then try your pages: see [Content-Security-Policy](request-lifecycle.md#content-security-policy) |
| `page-without-nosniff` | warning | Send `X-Content-Type-Options: nosniff`. `SecurityHeaders.defaults` does |
| `page-can-be-framed` | warning | Send `X-Frame-Options`, or `frame-ancestors` in the policy. `SecurityHeaders.defaults` does |
| `weak-cookie` | warning | Set the cookie with `HttpOnly` and `SameSite`. If your own script has to read it, leave `HttpOnly` out and ignore this rule |
| `repeated-query` | warning | One request ran the same query 5 or more times. Load all the rows with one query instead, with `WHERE id IN (...)` or `Preload`. The audit sees reads only with Depot 0.10.0 or newer. See [Database queries](coding-agents.md#database-queries) |
| `large-page` | note | The page is over 50 KB and isn't compressed. Wrap your handler with `Bastion.Compression.wrap` |
| `many-eager-islands` | note | More than 5 islands start at once. Let the ones further down wait: see [Islands](islands.md) |
| `large-island-state` | note | An island's state is over 20 KB. Send less of it |

## Run it in CI

It exits with 1 if it finds an error, and with 2 if it couldn't look, for example because the code doesn't compile. Warnings and notes don't fail it.

```sh
forge bastion.audit --code-only
```

| Option | What it does |
|---|---|
| `--code-only` | Skips the pages, even if the app is running |
| `--ignore no-csrf,open-cors` | Leaves out these rules |
| `--json` | Prints the findings as JSON, for another program |

A coding agent can run the audit with the `audit` tool: see [Coding agents](coding-agents.md).
