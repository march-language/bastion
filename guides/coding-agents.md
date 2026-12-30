---
title: Coding agents
description: Let a coding agent see your running app, its log and its compile errors.
---

# Coding agents

A coding agent can edit your code and run commands. It can't see the terminal where your app runs. So it doesn't know that its last edit broke the build, or what your app logged for a request.

`forge bastion.mcp` tells it. It is a small server for the [Model Context Protocol](https://modelcontextprotocol.io) (MCP), which most coding agents speak.

## Turn it on

A new app has a `.mcp.json` file, which Claude Code and some other agents read:

```json
{
  "mcpServers": {
    "bastion": {
      "command": "forge",
      "args": ["bastion.mcp"]
    }
  }
}
```

Your agent may ask you to approve the server the first time. In an app made with an older version of Bastion, add the file yourself, next to `forge.toml`. If your agent keeps this setting somewhere else, give it the same command and arguments, and run it from the app's folder.

Then start your app as usual:

```sh
forge bastion.server
```

The agent starts `forge bastion.mcp` itself. You never run it by hand.

> **It takes 5 to 15 seconds to start,** because March compiles it each time. If your agent gives up sooner, raise its start-up limit for MCP servers.

## What the agent can do

| Tool | What it returns |
|---|---|
| `status` | Whether the app is running, compiling, failed or stopped. Its URL. Whether it was built from the files now on disk. The compiler's errors, if it failed |
| `logs` | The newest lines of the log. It can filter by level, text or request ID, or show only lines since the last restart. The compiler's warnings are left out unless asked for |
| `routes` | Each route's method and path |
| `request` | Sends your app a `GET`, `HEAD` or `POST`, and returns the status, headers, page, duration, database queries, and what the app logged meanwhile |
| `queries` | The database queries of recent requests. It marks repeated, slow and failed ones |
| `explain` | How the database would run one of those queries, such as whether it uses an index |
| `audit` | Runs [`forge bastion.audit`](audit.md): missing protections, weak cookies, pages that fail or are too heavy |

`status` and `logs` work while the app is down, which is when you need them most. `routes` then reads your source instead, and says so.

`request` shows redirects and doesn't follow them. It gets the first 20,000 bytes of a long page.

### Forms and logins

`request` keeps your app's cookies from one call to the next, as a browser does. So an agent can send a form: it gets the page, copies the hidden `_csrf_token` field, and posts it with the other fields. It can log in to your app the same way, with a user you made for testing.

The cookies stay in the memory of `forge bastion.mcp`, and the agent never sees their values. They are gone when it stops. With `new_session`, the agent starts again as a visitor who isn't logged in.

> **A `POST` does what it does in a browser.** It can change or delete rows in your development database, and send real email if your app does that in development. The tool isn't marked as read-only, so your agent may ask you before it uses it.

If your app serves HTTPS with a certificate your computer doesn't trust, `routes` falls back to the source, and `request`, `queries` and `explain` fail.

### Database queries

A common mistake is to load a list, and then run one more query for each row. The page works, and gets slower as the list grows. `request` and `queries` make it visible:

```text
GET /posts: 21 queries, 14 of 32 ms
  1x, 1 ms, 20 rows, id 1: SELECT id, author_id FROM posts
  20x, 13 ms, 20 rows, id 2 [repeated]: SELECT name FROM authors WHERE id = $1
```

A query is marked as repeated if it ran 5 or more times in one request, and as slow if it took 100 ms or more.

> **Reads need Depot 0.10.0 or newer.** Older versions report only inserts, updates and deletes.

If two requests run at the same time, Bastion can't tell whose query is whose. It then says that some of them may belong to the other request.

`explain` asks the database for its plan and doesn't run the query. It has to borrow a connection from your app. In a new app, `application.march` allows that:

```text
Bastion.DevQueries.explain_with(fn work -> Pool.with_conn(pool, work))
```

In an existing app, add this line after the one that starts the pool. It does nothing in production. With Postgres, a query with parameters such as `$1` needs version 16 or newer.

## What leaves your computer

Whatever a tool returns goes to the company that runs the agent's model, like the code the agent reads.

Bastion replaces these with `[redacted]` in the log and in response headers:

- cookies and `Authorization` headers
- the values of query parameters
- the password in a URL such as `postgres://me:password@localhost`
- a value named like a password, secret, token, session or key

In database queries, strings and numbers become `?`, and parameters aren't recorded. A plan can still show a number that is written into the query.

Hiding by name isn't complete. If your app prints a customer's address, the agent can read it. The page that `request` returns isn't redacted at all. Use made-up data in development.

Text in a log or a page can also try to give the agent orders, because a visitor may have written it. The tools tell the agent to treat it as data. Keep reviewing what your agent does.

## How it is kept private

`forge bastion.server` makes a random token each time it starts. It gives it to your app, and writes it to `.march/dev/server.json`, which only your user can read. Your app answers `/_bastion/dev/routes`, `queries` and `explain` only for a caller on the same computer that has the token. Anyone else gets your app's own 404.

In production there is no token, so there is no such endpoint.

## Without MCP

An agent that doesn't speak MCP can read the same two files, `.march/dev/server.json` and `.march/dev/server.log`. New apps have an `AGENTS.md` that explains them, but nothing in these files is redacted.
