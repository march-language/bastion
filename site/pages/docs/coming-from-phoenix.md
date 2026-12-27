---
title: Coming from Phoenix
description: What Phoenix developers will recognise in Bastion, and what is different or missing.
---

# Coming from Phoenix

Bastion follows Phoenix closely: a request is a `conn` passed through plugs, templates use `~H`, and generators write code you own. This page maps what you know onto Bastion, then lists what is different.

## The same idea, under another name

| In Phoenix | In Bastion |
|---|---|
| `mix phx.new` | `forge bastion.new` |
| `mix phx.server` | `forge bastion.server` |
| `mix phx.routes` | `forge bastion.routes` |
| `mix phx.gen.auth` | `forge bastion.gen.auth` |
| Plug and `Plug.Conn` | A plug is a function from `Conn` to `Conn` |
| Pipelines in the router | `Middleware.pipeline`, a list of plugs |
| `scope` in the router | `Router.scope`, which mounts one router inside another |
| HEEx and `~H` | `~H`, and `.march.html` component files with slots |
| Ecto changesets | `Gate` |
| Ecto and migrations | Depot, for PostgreSQL |
| Channels and `Phoenix.PubSub` | Channels and `Bastion.PubSub` |
| LiveView | Islands, described below |
| `:telemetry` | `Bastion.Telemetry` |
| ETS | Vault, from March's standard library |
| `mix release` | `forge bastion.release` |

## What is different

- **Types are checked before the app runs.** March is statically typed and compiles to a native program. Run `forge check` after an edit to see type errors in a few seconds.
- **Routes are function calls.** There is no router macro. You build a router value with `Router.get`, `Router.post` and `Router.scope`. See [Routing](routing.html).
- **Escaping follows the type.** A `String` you put in a template is escaped. HTML made by `~H` is an `IOList` and is inserted as it is. See [Templates](templates.html).
- **Islands, not LiveView.** A page is plain server-rendered HTML, and only its interactive parts are islands. A server-owned island is the nearest thing to a LiveView: the server holds the state and pushes each change. Bastion doesn't keep a process for each page.
- **A new app doesn't reload the browser for you.** `forge bastion.server` restarts your app when you save, and you reload the page. The `Bastion.Dev.live_reload` plug does the reload for you, but the generated app doesn't add it.

## What is missing

- **Islands can't run in the browser yet.** An island's own March code is meant to run there as WebAssembly. Today a click goes to your server, which sends back new HTML.
- **No Presence.** Tracking who is online is planned.
- **PubSub stays on one machine.** A broadcast doesn't reach other servers.
- **No background jobs or mailer.**

[What works today](status.html) has the full list.
