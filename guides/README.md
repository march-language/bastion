---
title: Bastion guides
description: Learn Bastion from your first page to a validated form. No March experience needed.
---

# Bastion guides

New here? Read these in order. They assume you've built something for the web before, but not that you know March.

1. [Getting started](getting-started.md): install, run an app, add a page.
2. [March for web developers](march-for-web-developers.md): just enough of the language.
3. [Project structure](project-structure.md): what each file is for.
4. [Request lifecycle](request-lifecycle.md): how a request becomes a response.
5. [Routing](routing.md): connect URLs to functions.
6. [Controllers](controllers.md): read requests, send responses, handle errors.
7. [Templates](templates.md): build HTML safely.
8. [Forms](forms.md): validate input and show errors.
9. [Islands](islands.md): run March in the browser as WebAssembly.
10. [HTTPS and HTTP/3](https.md): serve browsers without a proxy.
11. [Audit your app](audit.md): find missing protections and heavy pages.
12. [Coding agents](coding-agents.md): let an agent see your running app.

## Not written yet

- **Next:** middleware, sessions, static files, testing, deployment.
- **After that:** databases, login, live channels, caching, security, monitoring.

## Changing a guide

Every `march` code block has to match a file in `examples/`, which CI compiles and tests. Edit both, then run this from the root of the repository:

```sh
sh ci/check_guides.sh
```

Mark code that is meant to be wrong as `march-error`, and it will be skipped.
