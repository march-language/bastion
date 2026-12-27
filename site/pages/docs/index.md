---
title: Documentation
description: Guides and reference for Bastion, the web framework for March.
---

# Documentation

Bastion is the web framework for March, a statically typed language that compiles to native code. You don't need to know March to start: each guide explains the parts it uses.

## New to Bastion

1. [Getting started](getting-started.html): install, run an app, add a page.
2. [March for web developers](march-for-web-developers.html): just enough of the language.
3. [Project structure](project-structure.html): what each file is for.

Know Phoenix already? [Coming from Phoenix](coming-from-phoenix.html) maps what you know onto Bastion.

## How an app works

- [Request lifecycle](request-lifecycle.html): how a request becomes a response.
- [Routing](routing.html): connect URLs to functions.
- [Controllers](controllers.html): read requests, send responses, handle errors.
- [Templates](templates.html): build HTML safely.
- [Forms](forms.html): validate input and show errors.
- [Islands](islands.html): run March in the browser as WebAssembly.

## Look something up

- [Commands](commands.html): every `forge bastion.*` command.
- [API docs](https://march-language.github.io/bastion/api/): every module and function.
- [What works today](status.html): what is built, what is partial, and what is planned.
- [Performance](performance.html): CPU per request beside Axum, Fastify and Phoenix.

## Not written yet

Guides for middleware, sessions, static files, testing and deployment come next. After those: databases, login, live channels, caching, security and monitoring. Until then, the design notes in [specs](https://github.com/march-language/bastion/tree/main/specs) cover each of them.
