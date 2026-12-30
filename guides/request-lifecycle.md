---
title: Request lifecycle
description: How a request becomes a response, one step at a time.
---

# Request lifecycle

Every request in Bastion is a value called a `Conn`, short for connection. It holds the request that came in and the response you're building. Handling a request means passing the `Conn` through a list of functions, each of which returns a new one.

A function that takes a `Conn` and returns a `Conn` is called a **plug**. Middleware is made of plugs, and `Router.to_plug` turns a router into one.

## The smallest plug

```march
fn hello(conn : Conn) : Conn do
  Response.text(conn, 200, "Hello")
end
```

## Adding to the response

A plug can change something and let the request continue:

```march
fn powered_by(conn : Conn) : Conn do
  HttpServer.put_resp_header(conn, "x-powered-by", "bastion")
end
```

> **March note:** values don't change in March, so `put_resp_header` can't modify `conn`. It returns a new `Conn` with the header added. If you ignore the returned value, the header is lost.

## Answering early

A plug can also answer the request itself. Sending a response **halts** the `Conn`, and the plugs after it don't run:

```march
fn maintenance(conn : Conn) : Conn do
  match HttpServer.path(conn) do
  "/admin" -> Response.text(conn, 503, "Back soon")
  _        -> conn
  end
end
```

Login checks and rate limits work this way. For any other path, this plug returns `conn` as it was and the request carries on.

## Putting plugs in order

`Middleware.pipeline` runs a list of plugs and stops at the first one that halts:

```march
fn call(conn : Conn) : Conn do
  Middleware.pipeline([powered_by, maintenance, hello], conn)
end
```

- `/` gets the header, passes `maintenance`, and is answered by `hello`.
- `/admin` gets the header and is answered by `maintenance`. `hello` never runs.

To join just two plugs into one, use `Middleware.compose`:

```march
fn call_composed(conn : Conn) : Conn do
  let steps = Middleware.compose(powered_by, hello)
  steps(conn)
end
```

> **March note:** functions are values. `[powered_by, maintenance, hello]` is a list of functions, and `steps` is a function made by another function.

## What a new app does

The `handler` function in your app's `main` runs these steps:

1. `SecurityHeaders.defaults` adds headers that tell the browser to be strict, such as not showing your pages inside another site's frame.
2. `BastionCSP.protect` sends a [Content-Security-Policy](#content-security-policy).
3. `IslandSocket` handles live connections from interactive components.
4. `IslandAssets` serves the JavaScript those components need.
5. `Static.serve` answers requests for files in `priv/static`.
6. `Middleware.request_id` gives the request an ID.
7. `Middleware.logger` logs the method, path and ID.
8. `Session.load`, `CSRF.ensure_token` and `CSRF.protect` read the visitor's session and refuse [forged forms](forms.md#block-forged-requests).
9. The router runs your page.

After the early steps it checks `HttpServer.halted`, which is `true` once something has answered. The order matters: `request_id` comes before `logger` so that the ID appears in the log. Static files come before both, so they aren't logged.

To try the example in your app, save it as `lib/request_steps.march`, with the imports from [the full file](examples/request-lifecycle/request_steps.march). In `lib/hello.march`, add `import RequestSteps` and change `plug(c)` to `RequestSteps.call(c)`. Every page now answers `Hello`, so **change it back to `plug(c)` when you're done**.

## Content-Security-Policy

A Content-Security-Policy tells the browser which scripts, styles and files your pages may use. If someone manages to put a `<script>` into one of your pages, the browser refuses to run it. The policy of a new app allows files from your own site. It blocks:

- inline `<script>` and `<style>` tags, and `style="..."` and `onclick="..."` attributes
- scripts, styles and fonts from other sites
- forms that send to another site, or that your app redirects there, such as to a payment page

A blocked item shows up as an error in the browser's console. Usually the fix is to move the code to a file in `priv/static/`. If a tag has to be inline, give it the attribute `nonce="${BastionCSP.nonce(conn)}"`, a random value that is new for each response.

An attacker can't guess it, so an injected script doesn't have it. To allow another site, use `BastionCSP.protect_with_overrides` in `main`. Its second argument lists the parts of the policy to replace, such as `[("form-action", "'self' https://checkout.example.com")]`.

## Seeing what happens

`main` wraps the handler in `BastionServer.with_telemetry`, which emits a telemetry event when a request starts and another when its response is ready. To print how long each request took, add `import Bastion.Telemetry` and call this in `main`, before the server starts:

```march
fn log_timings() : Unit do
  Bastion.Telemetry.attach("timings", [["bastion", "request", "stop"]], fn (_event, numbers, details) -> do
    let path = Option.unwrap_or(Bastion.Telemetry.meta(details, "path"), "?")
    let ms   = Option.unwrap_or(Bastion.Telemetry.measurement(numbers, "duration_ms"), 0)
    Authority.must(println(path ++ " took " ++ int_to_string(ms) ++ " ms"))
  end)
end
```

The start event has `method` and `path`. The stop event adds `request_id`, `status` and `duration_ms`.

## Common mistakes

- **Ignoring the returned `Conn`.** Every step has to use the value the last one returned.
- **Putting a check after the thing it protects.** Plugs run in list order, so a login check goes before the pages it guards.

## Next

[Routing](routing.md) covers the last step: choosing which function runs.
