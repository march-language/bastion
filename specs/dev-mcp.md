# Bastion: Dev MCP Server

**Status**: `forge bastion.mcp` and `forge bastion.audit` are implemented (phases 0 to 3). Query recording is a proposal | **Part of**: [Bastion Design Spec](README.md)

An MCP server that runs next to `forge bastion.server` and tells a coding agent (or a
developer's editor) what the running app is doing: did the last edit compile, which routes
exist, what did this request do, which security defaults are missing.

MCP is the [Model Context Protocol](https://modelcontextprotocol.io): JSON-RPC messages that
let an agent call named tools.

---

## Recommendation

In this order:

1. **Fix the data first** (done). Most of what the tools would report was not recorded
   (see [What is missing](#what-is-missing)). Each fix is useful without MCP.
2. **Run it as a separate stdio process** (done), `forge bastion.mcp`, started by the agent. It reads
   the app's state through a small private endpoint. It does not live inside the app.
3. **Keep it small.** Five tools: `status`, `logs`, `routes`, `request` and `audit` (done). No code evaluation, no file writes and no
   wrappers around `forge` commands an agent can already run in a shell.
4. **Put the security and performance checks in a command**, `forge bastion.audit`, so CI can
   run them too. The MCP tool only calls it.

---

## What an agent couldn't do

This is how things were before `forge bastion.mcp`.

An agent with a shell can already run `forge check`, `forge search`, `march-lsp query` and
`curl`. An MCP tool that wraps those adds little. These are the real gaps:

| Question | Today |
|---|---|
| Is the running app built from the code I just saved? | Nothing says. The compile error goes to the developer's terminal |
| What did the app log for my request? | Same: it goes to the terminal |
| Which routes exist? | `forge bastion.routes`, which finds none in a new app (see below) |
| Which queries did this page run, and how often each? | Nothing records it |
| Does each page send the security headers? | Read the pipeline by hand, or `curl` every route |

---

## Prior art

| | Where it runs | Tools | What to take from it |
|---|---|---|---|
| [Tidewave](https://github.com/tidewave-ai/tidewave_phoenix) (Phoenix) | A plug in the app, `/tidewave/mcp` | `project_eval`, `execute_sql_query`, `get_docs`, `get_logs`, `get_source_location` | Small tool list. Checks the peer IP, `Host` and `Origin`. Has a stdio proxy for git worktrees, where ports differ |
| [Next.js](https://nextjs.org/docs/app/guides/mcp) | An endpoint in the dev server, `/_next/mcp`, plus a stdio connector that finds it | `get_errors`, `get_logs`, `get_routes`, `get_project_metadata`, ... | The split between connector and app. `get_logs` returns the path of a log file |
| [Laravel Boost](https://laravel.com/docs/boost) | A separate command | Routes, config, logs, database, docs search | Ships written guidelines for agents next to the tools |

`project_eval` is Tidewave's most powerful tool. Bastion can't copy it cheaply: the app is
compiled, and `March.Repl` does not exist yet. It is also remote code execution by design.
Leave it out.

---

## Architecture

```
agent ──stdio──> forge bastion.mcp ──HTTP, loopback, token──> app: /_bastion/dev/*
                        │
                        └──reads──> .march/dev/   (server.json, server.log)
                                         ▲
                 forge bastion.server ───┘   (writes the log; starts and restarts the app)
```

**Why not serve MCP from the app?** `forge bastion.server` stops the app on every edit and
starts it again after compiling. If the code doesn't compile, the app stays down until the next
edit. An MCP server inside the app would go away exactly when the agent needs to know why.

The separate process also:

- opens no port, so the MCP protocol itself has no network attack surface;
- works with several worktrees, because it finds the port from the project folder;
- keeps protocol code out of the app binary. Only a few plain JSON routes go in.

### Files in `.march/dev/`

New apps already ignore `/.march/` in git.

| File | Written by | Holds |
|---|---|---|
| `server.json` | `forge bastion.server` | `state` (`compiling`, `running`, `failed`), `build` (one more on each restart), `since` (Unix time of the last change of state), `sources` (checksum of the files that were built), `pid` of the watch script, `token`, and `app`. Mode `0600`. Removed when the server stops |
| `app.json` | The app, when it starts to listen | `port` and `scheme`. The watch script copies it into `server.json` as `app` |
| `server.log` | The watch script | Compiler output and app output, from every build since the server started. Cut to its last 500 KB when it passes 2 MB |

When the terminal has colours, the log has their escape codes too.
Only the user can open the folder (mode `0700`), because the log can hold anything the app prints.
The app writes `app.json` just before it opens the port, so for a moment `running` can mean that
the port still refuses connections.

### The app's endpoint

`BastionServer.start_plug` answers `/_bastion/dev/*` before calling the app's plug, so apps need
no code change. It answers only when all of these hold. Otherwise it passes the request on, and
the app gives its usual 404.

1. `BASTION_DEV_TOKEN` is set. Only `forge bastion.server` sets it, to a new random value.
2. `Bastion.Dev.dev_env()` is true.
3. The peer address is loopback (`HttpServer.peer_addr`).
4. The request has no `Origin` header. Browsers send one on cross-site `POST`s; the sidecar never does.
5. The `Authorization` header holds the token, compared in constant time.

The token is the real gate. The others are cheap extra layers. `dev_env()` is not enough alone:
it returns **true when `MARCH_ENV` is unset**, so a deploy that forgets the variable counts as dev.

The only path is `GET /_bastion/dev/routes`. `start_plug` holds the app's plug, a function, and
can't look inside it for the router. So it sends the request on through the app with an assign
(`Router.routes_assign`), and the first router it reaches lists its routes instead of matching
one. A client can't set an assign. The app's own response is then thrown away. Two limits follow:

- If something stops the request before the router, such as a login wall in front of every path,
  the answer is a 404 and the tool reads the source.
- An app that chooses between several routers by hand shows only the one this path reaches.
  Routers mounted with `Router.scope` are all listed.

### Protocol version

The current MCP revision is
[2026-07-28](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/changelog.mdx).
It removed the `initialize` handshake and sessions. Every request now carries its version in
`_meta`, and servers must implement `server/discover`.

Support both that revision and one older one. Older clients open with `initialize` and
[have no way to move forward](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/specification/2026-07-28/basic/versioning.mdx)
if a server rejects it. The full method list is short: `server/discover`, `initialize`,
`notifications/initialized`, `ping`, `tools/list` and `tools/call`.

Implemented versions: 2026-07-28, 2025-11-25 and 2025-06-18.

Don't use the protocol's Logging, Roots or Sampling features. The new revision deprecates them.

---

## Tools

### First release

All are marked `readOnlyHint` except `request`, which can send a `POST`. `audit` is marked
as neither read-only nor destructive: it sends the app only `GET`s.

| Tool | Returns | Works while the app is down |
|---|---|---|
| `status` | State, URL, whether the running build matches the files on disk, and the compile errors if it failed | Yes |
| `logs` | Last lines of `server.log`. Filters: level, text, request ID, since last restart | Yes |
| `routes` | Method and pattern of each route, from the running `Router`, or from the source if the app can't be asked | Yes, from the source |
| `request` | Sends a `GET`, `HEAD` or `POST` to the app. Returns status, headers, a shortened body, duration, and the log lines from while it ran. Lines marked with another request ID are left out | No |
| `audit` | Findings of `forge bastion.audit`: rule, severity, place and what to do | The code rules only |

`request` is the most useful one. It replaces "curl, then look for the log lines, then guess".
Its rules: the path must start with one `/`, the host is always the dev server, and redirects are
returned and not followed. Cookies are kept in the sidecar's memory (`Forge.CookieJar`), because a
new app refuses a `POST` that has no session and form token. The agent sees the token, which the
page holds, but not the cookie. The tool has `destructiveHint`, so a client can ask first.

### Queries

| Tool | Returns |
|---|---|
| `queries` | The queries of recent requests, grouped by SQL. Marks one that ran 5 or more times in a request, took 100 ms or more, or failed. `request` returns the same for the request it sent |
| `explain` | The plan for a query the app has already run, picked by ID. Never `ANALYZE`, which runs the query |

`Bastion.DevQueries` records them inside the app, from Depot's query events, only when there is a
dev token. The sidecar reads them from `/_bastion/dev/queries/<since>`.

- **Which request.** Queries are numbered as they finish, and a request owns the numbers between its
  start and its end. If another request ran meanwhile, it is marked `shared`: the tool says so, and
  the audit skips it. A live WebSocket doesn't count as a running request.
- **No values.** Params aren't recorded. In the SQL, each string and number becomes `?`, which also
  puts queries that differ only in a value into one group.
- **`explain` needs a connection,** and Bastion doesn't know the app's pool. The app hands over a
  function with `Bastion.DevQueries.explain_with`. New apps do.
- **One statement only.** `explain` puts `EXPLAIN` before the recorded SQL, so it refuses SQL with a
  `;` outside a string. A second statement would really run.
- **`GENERIC_PLAN`** lets Postgres 16 plan a query that has `$1` in it without a value.
- **A batch is one event,** because it is one round trip. So it never counts as repeated.

### Later

| Tool | Needs |
|---|---|
| `sql` | See [Database access](#database-access) |
| `islands` | Name, mode, hydration strategy and WASM size of each island |

### Left out

- **Code evaluation, file writes, shell commands.** The agent has its own tools for these, with its own permission prompts.
- **Generators and migrations.** `forge bastion.gen.*` works in a shell.
- **Type checking, hover, search by type.** These belong to the March-level MCP server on the
  compiler's own todo list (`specs/todos/2026-06-19-mcp-server.md` in the March repo). Bastion's
  server should cover only what needs a running app or knowledge of Bastion.

---

## `forge bastion.audit`

Prints findings as text or `--json`. Exits 1 on an error-level finding, so CI can use it.

The rules, with what each one means, are in [the guide](../guides/audit.md). They are pure functions
in `Forge.AuditRules`. `Forge.BastionAudit` gathers what they look at. The MCP tool calls the same code.

### Rules over the code

`forge facts` prints the project's functions and what each refers to. The audit follows those
references from the app's `main`, and asks which of about 20 watched functions it reaches.

The facts say that a function *names* another one, not the order of the calls or the arguments.
So this finds an app with no CSRF protection at all. It does not find one route that skips it.

Three choices that differ from the first sketch:

- **The walk is done by `awk`, not by Datalog rules.** `forge facts --rules` needs a second program,
  `forge-march`, which not every March install has. Following the references in March itself is
  slow, because tasks are interpreted.
- **Routes come from `Forge.Routes.source_routes`.** The facts name `Router.action` but not its method.
- **No rule for handlers that reach `IO.Process` or `IO.FileWrite`.** Reading an environment variable
  is `IO.Process`, so it would report ordinary code. `forge facts --why-cap` answers this question.

### Checks on responses

These need the app running. The audit sends one `GET` to each route without a parameter, up to 50.
It never sends a `POST`, because that could change data. A page over 50 KB gets a second `GET`
that accepts gzip and brotli.

A new app has no findings.

The audit also asks the app which queries its `GET`s made, and reports `repeated-query`.

Not built: a check for a missing ETag.
A page with a form token is different for each visitor, so an ETag there saves nothing.

---

## Security

Who are we protecting against? Not the agent, which already has a shell. These:

| Threat | Defence |
|---|---|
| A web page the developer visits calls the dev endpoint (including through DNS rebinding) | Token; `Origin` rejected |
| Someone on the same network. New apps listen on `0.0.0.0` in dev | Token; loopback check |
| Another user on the machine | `server.json` is mode `0600` |
| The endpoint ships to production | No token there, so no endpoint. A CI test should check this |
| Text in a log or page tells the agent what to do. Anyone who can send a request can write to the log | Read-only tools; the tool descriptions say this text is data |
| Secrets reach the model provider | Below |

**What a tool returns leaves the machine.** `Forge.DevLog.redact_script` is a `sed` script that the
log and the response headers go through before the sidecar reads them. Bodies are not redacted.
Record named fields, never whole values. In
particular, `Telemetry.request_start` and `request_stop` pass the whole `conn` as metadata, and
handlers receive it as a string. A handler that stored it would probably store cookies and
`Authorization` headers too. Never return `cookie`, `set-cookie` values, `authorization` or query
parameters' values. `server.log` holds whatever the app prints, so redaction there is best effort;
the guide must say so.

### Database access

Leave `sql` out of the first release. A `READ ONLY` transaction does not make it safe. New apps
connect as `postgres`, which is normally a superuser. Tested on PostgreSQL 16:

| Statement | Superuser, `BEGIN READ ONLY` | Role with only `SELECT` |
|---|---|---|
| `INSERT` | refused | refused |
| `COPY (SELECT ...) TO PROGRAM '...'` | **ran the shell command** | refused |
| `pg_read_file('/etc/hostname')` | **worked** | refused |

The reference Postgres MCP server had a related hole:
[a `COMMIT` in the query ended the read-only transaction](https://securitylabs.datadoghq.com/articles/mcp-vulnerability-case-study-SQL-injection-in-the-postgresql-mcp-server/).

If `sql` is added later, it must be off by default, use its own connection with a separate
read-only role, and refuse to start if that role is a superuser.

---

## What is missing

Found while reading the code for this spec. Phase 1 fixed gaps 1 to 5 and 8, so those rows
describe the code before it.

The request events are opt-in, through `BastionServer.with_telemetry(handler)`, which new apps
call. Doing it in `start_plug` would read the clock in every app. March checks all the
capabilities `main` can reach, so every existing app would stop building until it declared
`needs IO.Clock`.

| # | Gap | Where |
|---|---|---|
| 1 (fixed) | Compiler and app output go only to the terminal, and no build state is written | `lib/forge/server.march`, watch script |
| 2 (fixed) | `forge bastion.routes` finds nothing in a new app. It looks only in `lib/<app>/` for router files, but the scaffold puts the router in `lib/<app>.march`. It also doesn't recognise `Router.get(...)` or `Router.action(...)` | `lib/forge/routes.march` |
| 3 (fixed) | `Router` has no function that lists its routes | `lib/http/router.march` |
| 4 (fixed) | Nothing calls `Telemetry.request_start` or `request_stop`, so `["bastion","request",...]` events never fire | `lib/http/bastion_server.march` |
| 5 (fixed) | `Dev.request_timer` and `Dev.server_timing` always report about 0 ms. They time an assignment, not the handler | `lib/runtime/dev.march` |
| 6 (fixed in Depot 0.10.0) | Depot emits query events for insert, update and delete only. Reads through `Depot.Query` or `Db.exec` are invisible, unless the app uses `query_with_telemetry` | Depot, `lib/mutation/mutation_exec.march` |
| 7 (avoided) | A query event doesn't say which request it belongs to. `Logger`'s context can't carry the ID: it is one stack for the whole process, so concurrent requests would mix | Depot and the March runtime |
| 8 (fixed) | New apps don't use `SecurityHeaders.defaults` or `CSRF.protect`, so the audit would complain about every new app | `lib/forge/scaffold.march` |

For 7, see [Queries](#queries). An exact answer needs storage local to one green thread, or passing
the request ID to Depot.

---

## Plan

Each phase is useful if the next one never happens.

**Phase 0: spike (done).** Can a forge task be an MCP server? Yes, with one cost. Measured with
March `91843623` on a 4-core Linux machine:

| Question | Answer |
|---|---|
| Does stdout carry only what the task prints? | Yes. Compiler warnings go to stderr |
| Is each line flushed when stdout is a pipe? | Yes |
| How long does it take to start? | About 8 s, and 13 s the first time. March checks all of Bastion's `lib/` before it runs any task |
| How fast is it then? | Most calls take under 0.2 s. `logs` takes about 1 s, because tasks are interpreted and each function call costs 50 to 100 µs |

Compiled to a binary, a test server started in 3 ms. That would need a place to keep the binary and a
way to launch it without a forge task, so it waits until start-up time is a real problem.

**Phase 1: data (done).** Gaps 1 to 5 and 8. Write `server.json` and `server.log`. Add `Router.routes`.
Add an `AGENTS.md` to new apps with the commands and the common mistakes. This alone helps every
agent, with or without MCP.

**Phase 2: MCP (done).** `forge bastion.mcp` with `status`, `logs`, `routes` and `request`. The dev
endpoint and its tests: no token, wrong token, `Origin` present, `MARCH_ENV` unset, release build.
A guide. An app turns it on with a `.mcp.json`:

```json
{ "mcpServers": { "bastion": { "command": "forge", "args": ["bastion.mcp"] } } }
```

**Phase 3: audit (done).** `forge bastion.audit`, first the code rules, then the response checks. The
`audit` tool calls it.

**Phase 4: queries (done).** Gap 6 in Depot, then `queries`, `explain` and the audit's `repeated-query`.
Until Bastion depends on Depot 0.10.0, they see inserts, updates and deletes only.

That upgrade needs one more change. Depot 0.10.0 also changes the type of a pool's pid, so the
`Pid(PoolState)` in the scaffold's `application.march` and `repo.march` no longer compiles.

---

## Open questions

1. Should Bastion's server and the future March one be one process? Suggested: two, unless the
   compiler's server gains a way for packages to add tools.
2. How does the sidecar reach an app that serves TLS in dev? It would have to trust a self-signed
   certificate, or the app would need a plain listener on loopback.

Decided: `forge bastion.new` writes `.mcp.json`, `request` can send a `POST`, and new
apps send a Content-Security-Policy with `BastionCSP.protect`.
