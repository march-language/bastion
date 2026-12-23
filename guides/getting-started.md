---
title: Getting started
description: Install March and Bastion, run a new app, and add your first page.
---

# Getting started

By the end of this page you'll have a Bastion app running on your machine, with a page you added yourself. You don't need to know March yet: each guide explains the parts it uses.

## Install March

Bastion apps are written in [March](https://march-lang.org), a statically typed language. You need two of its tools: `march`, the compiler, and `forge`, which creates, builds and runs projects.

> **You need a very recent March.** The current stable release, 0.10.0, is too old for the current Bastion, and so is the nightly from 21 December 2026. Use a nightly dated 23 December 2026 or later. If the installer gives you an older one, a new enough nightly hasn't been published yet.

```sh
curl -fsSL https://raw.githubusercontent.com/march-language/march/main/install.sh | MARCH_VERSION=nightly sh
march --version
```

The installer prints a line to add to your `PATH`. You also need `clang` to run tests. On macOS, `xcode-select --install` provides it; on Debian or Ubuntu, install the `clang` and `llvm` packages.

## Install Bastion's commands

This adds the `forge bastion.*` commands:

```sh
forge install bastion@https://github.com/march-language/bastion.git
```

## Create an app

```sh
forge bastion.new hello
cd hello
forge deps
```

The first command writes a complete project. `forge deps` downloads the libraries it uses.

## Run it

```sh
forge bastion.server
```

Your app is ready when you see this line. Compiler hints about the libraries may appear around it; you can ignore them.

```text
Hello listening on http://localhost:4000
```

Open <http://localhost:4000>. Try the counter: each click goes to your server, which sends back the updated HTML.

Leave this running while you work. It restarts your app each time you save a file.

## Add a page

A page needs two things: a function that builds it, and a route that points a URL at that function.

Open `lib/page_controller.march` and add this function below `about`:

```march
fn greet(conn : Conn) : Controller.ActionResult do
  let html = layout("Greeting", ~H"""
    <h1>Hello from March</h1>
  """)
  Controller.ActionOk(Response.html(conn, 200, html))
end
```

> **March note:** `fn` defines a function. `conn : Conn` is a parameter and its type, and the type after the last `:` is what the function returns. There is no `return`: a function's value is its last expression. See [Functions](https://march-lang.org/docs/tour/) in the March tour.

`conn` holds the request and the response being built. `layout` wraps your HTML in the page shell the app already uses.

Now open `lib/hello.march` and add the `/greet` route to `build_router`:

```march
pfn build_router() : Router do
  Router.new()
  |> Router.action(:get, "/",      fn conn -> PageController.home(conn))
  |> Router.action(:get, "/about", fn conn -> PageController.about(conn))
  |> Router.action(:get, "/greet", fn conn -> PageController.greet(conn))
  |> Router.get("/health", fn conn -> health(conn))
end
```

> **March note:** code lives in modules, written `mod Name do ... end`. `PageController.greet` means the `greet` function in the `PageController` module. `pfn` defines a function that only its own module can call.

Save both files. The server prints `Change detected, restarting...`, and after some seconds the "listening" line again. Then open <http://localhost:4000/greet>. The browser doesn't refresh by itself, so reload the page after later edits.

If you made a mistake, the server prints the error and waits. Fix it and save, and it tries again. Press Ctrl+C to stop.

## Check your work

In a second terminal, in the same folder:

```sh
forge check   # look for type errors, in a few seconds
forge test    # run the tests in test/
```

Run `forge check` after each edit. It finds most mistakes before you open a browser.

## If something goes wrong

**The port is already in use.** The app may print its "listening" line first, then stops with:

```text
Fatal error: exception Unix.Unix_error(Unix.EADDRINUSE, "bind", "")
```

Another program is using port 4000, often an earlier copy of your app. Stop it, or choose another port: `forge bastion.server 4001`.

**There is no C compiler.** `forge test` stops with:

```text
march: clang failed (exit 127)
```

Install `clang` as described above.

**March can't find something inside Bastion itself.** Errors such as ``Module `HttpServer` does not export `http2` `` mean your March is too old. Install a newer nightly.

## Next

- New to March? Read [March for web developers](march-for-web-developers.md).
- Want to know what was generated? Read [Project structure](project-structure.md).
