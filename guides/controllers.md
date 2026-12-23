---
title: Controllers
description: Read what a request sent, and answer with HTML, JSON, text or an error.
---

# Controllers

A controller is an ordinary module of functions that answer requests. There is nothing to inherit from or register. This page builds a small `NoteController`; here is [the full module](examples/controllers/note_controller.march).

## Sending a response

```march
fn page(conn : Conn) : Conn do
  Response.html(conn, 200, "<h1>Notes</h1>")
end

fn status(conn : Conn) : Conn do
  Response.json(conn, 200, "{\"status\":\"ok\"}")
end

fn old_page(conn : Conn) : Conn do
  Response.redirect(conn, "/notes")
end
```

Each takes the `Conn` and, except for the redirect, a status code and a body. `Response.html`, `json` and `text` set the content type for you. `Response.redirect` sends a 302.

For anything containing data from a user, build the HTML with a [template](templates.md) rather than a string. Templates make the data safe to display.

There are shortcuts for common statuses. These take a message: `bad_request` (400), `unauthorized` (401), `forbidden` (403), `not_found` (404) and `unprocessable` (422). `Response.no_content` sends an empty 204.

## Reading the request

| To get | Call | You receive |
|---|---|---|
| Part of the path | `Request.path_param(conn, "id")` | `Option(String)` |
| A query value | `Request.get_query_param(conn, "q")` | `Option(String)` |
| A header | `Request.get_header(conn, "accept")` | `Option(String)` |
| Form fields | `Request.body_params(conn)` | a list of name and value pairs |
| A JSON body | `Request.json_body(conn)` | `Result(JsonValue, String)` |
| The raw body | `Request.body(conn)` | `String` |

## Handling failure

An action that can fail returns a `Controller.ActionResult`. That is either `ActionOk(conn)` with a finished response, or `ActionError(status, message)`:

```march
fn create(conn : Conn) : Controller.ActionResult do
  match Request.json_body(conn) do
  Err(_)   -> Controller.ActionError(400, "Body must be JSON")
  Ok(json) ->
    match Json.get(json, "title") do
    Some(Json.Str(title)) -> Controller.ActionOk(Response.text(conn, 201, "Saved " ++ title))
    _                     -> Controller.ActionError(422, "title is required")
    end
  end
end
```

The action says what went wrong, and something else decides how to show it.

> **March note:** patterns can look inside each other. `Some(Json.Str(title))` means "there is a value, and it is a string, which I'll call `title`". The `_` line covers everything else, including a title that is a number.

## Showing errors

If you register the action with `Router.action`, the router shows errors as an HTML page. For an API, turn them into JSON:

```march
fn create_api(conn : Conn) : Conn do
  FallbackController.call_json(conn, create(conn))
end
```

A body that isn't JSON now gets a 400 with:

```json
{"error":{"status":400,"message":"Body must be JSON"}}
```

To do the same for a whole router, see [When nothing matches](routing.md#when-nothing-matches).

## Common mistakes

- **Building JSON by joining strings.** That breaks as soon as a value contains a quote. `Json.to_string(Json.encode_string(text))` gives you a safely quoted string.
- **Showing internal errors to users.** The message in `ActionError` goes on the page. Log the details, and send something a visitor can act on.

## Next

[Templates](templates.md) shows how to build real pages.
