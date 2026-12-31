---
title: Routing
description: Match a method and a path to the function that handles them.
---

# Routing

A router is a list of routes. Each one pairs an HTTP method and a path with a function. This page builds the routes for a list of messages. The [full module](examples/routing/message_routes.march) is about 50 lines.

## Defining routes

```march
pfn messages() : Router do
  Router.new()
  |> Router.get("/", fn conn -> index(conn))
  |> Router.post("/", fn conn -> create(conn))
  |> Router.action(:get, "/:id", fn conn -> show(conn))
end
```

There is a function for each method: `Router.get`, `post`, `put`, `patch` and `delete`. Routes are tried from top to bottom, and the first match wins.

`Router.action` is for handlers that might fail. They return a result instead of a finished response, as shown below.

## Reading part of the path

A segment that starts with a colon matches anything, and is saved under that name. `/:id` matches `/42` and saves `"42"` as `id`.

```march
fn show(conn : Conn) : Controller.ActionResult do
  match Request.path_param(conn, "id") do
  None      -> Controller.ActionError(404, "No such message")
  Some(raw) ->
    match string_to_int(raw) do
    Some(id) -> Controller.ActionOk(Response.text(conn, 200, "Message " ++ int_to_string(id)))
    None     -> Controller.ActionError(404, "No such message")
    end
  end
end
```

Path values always arrive as text, because people can type anything into a URL. Here `/42` works and `/abc` gets a 404.

> **March note:** `string_to_int` returns an `Option`: `Some(42)`, or `None` if the text isn't a number. You can't use the number without handling `None`. See [Missing values](march-for-web-developers.md#missing-values-option).

## Reading the query string

```march
fn index(conn : Conn) : Conn do
  match Request.get_query_param(conn, "q") do
  Some(term) -> Response.text(conn, 200, "Searching for " ++ term)
  None       -> Response.text(conn, 200, "All messages")
  end
end
```

`/messages?q=hi` answers `Searching for hi`.

## Grouping routes

`Router.scope` adds a prefix to every route in another router:

```march
fn router() : Router do
  Router.new()
  |> Router.scope("/messages", messages())
end
```

The routes are now `/messages` and `/messages/:id`.

## When nothing matches

By default, a request that matches no route gets an HTML 404 page. For an API, use `Router.fallback` to answer in JSON:

```march
fn api_router() : Router do
  Router.new()
  |> Router.fallback(fn conn -> fn result -> FallbackController.call_json(conn, result))
  |> Router.action(:get, "/api/messages/:id", fn conn -> show(conn))
end
```

The fallback also handles every `ActionError` from the `Router.action` routes added **after** it, so set it first. `/api/messages/abc` now gets a JSON 404.

Routes brought in with `scope` keep the fallback of the router they were defined in. The outer router's fallback handles paths that nothing matches.

> **March note:** `fn conn -> fn result -> ...` is a function that returns another function. The fallback takes its two arguments one at a time.

## Trying it

Save the module as `lib/message_routes.march`. In `lib/hello/router.march`, add `import MessageRoutes`, then add this step to the end of `build`: `|> Router.scope("", MessageRoutes.router())`. Open <http://localhost:4000/messages/42>. The JSON router, `api_router`, isn't part of this step.

To see every route in your app, run `forge bastion.routes`. It reads your source, so it only finds paths written as plain strings. In code, `Router.routes(router)` returns the list as `(method, path)` pairs.

## Common mistakes

- **A general route above a specific one.** `/:id` also matches `/new`, so put `/new` first.
- **Setting the fallback last.** Routes added before it keep the HTML error page.
- **Using `Router.get` for a handler that returns an `ActionResult`.** Use `Router.action(:get, ...)`.

## Next

[Controllers](controllers.md) covers what happens inside those functions.
