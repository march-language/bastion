---
title: Project structure
description: What each file in a new Bastion app is for, and which ones you'll edit.
---

# Project structure

`forge bastion.new hello` writes a small app with everything in place. You'll spend most of your time in `lib/`.

```text
hello/
├── lib/
│   ├── hello.march              starts the server
│   ├── page_controller.march    builds the Home and About pages
│   ├── counter.march            the interactive counter
│   └── hello/
│       ├── router.march         registers the routes
│       ├── application.march    starts the database pool (not used yet)
│       └── repo.march           database access (not used yet)
├── config/
│   ├── config.march             picks the settings for the environment
│   ├── dev.march
│   ├── test.march
│   └── prod.march
├── priv/
│   ├── static/                  files served as they are: CSS, JS, images
│   └── depot/migrations/        database changes
├── islands/                     components that run in the browser
├── test/hello_test.march
├── forge.toml                   the app's name and the libraries it uses
├── AGENTS.md                    commands and common mistakes, for coding agents
├── .mcp.json                    lets a coding agent see the running app
└── .env.example                 variables you can set in production
```

## The files you'll edit first

**`lib/hello.march`** is where the app starts. The router in `lib/hello/router.march` lists the routes, and `main` starts the server. In between, `main` passes each request through a few steps: security headers, the counter's connection, static files, request IDs, logging and form protection, then your routes. [Request lifecycle](request-lifecycle.md) explains how that works.

**`lib/page_controller.march`** holds the functions that build pages, and the `layout` they share. As the app grows, add a controller for each area, such as `message_controller.march`.

**`priv/static/`** is public. `priv/static/css/app.css` is served at `/css/app.css`. Never put anything private in it.

> **March note:** a module can use another module by importing it: `import PageController` finds `page_controller.march` in any folder under `lib/`. Keep file names unique across `lib/`, even in different folders.

## Settings

The `MARCH_ENV` variable chooses the settings file:

| `MARCH_ENV` | File | Port |
|---|---|---|
| not set, or `dev` | `config/dev.march` | the `PORT` variable, or 4000 |
| `test` | `config/test.march` | 4001 |
| `prod` or `production` | `config/prod.march` | the `PORT` variable, or 4000 |

Apart from the port, development settings are plain values in `dev.march`, so edit the file to change them. Read a setting with a function call, such as `Config.port()`.

`secret_key_base` signs the session cookie. `dev.march` has a random one, made for your app. In production, set the `SECRET_KEY_BASE` variable to at least 64 random characters, for example from `openssl rand -hex 64`. Without it the app stops with an error when it starts, because anyone who guesses the secret can sign in as someone else.

## The database is optional

A new app doesn't connect to a database. `application.march`, `repo.march` and the `db_` settings are there for when you add one, and you can ignore them until then.

## Next

[Request lifecycle](request-lifecycle.md) follows a request through the app.
