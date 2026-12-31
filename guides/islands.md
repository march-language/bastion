---
title: Islands
description: Write the interactive parts of a page in March and run them in the browser as WebAssembly.
---

# Islands

An island is a part of a page that responds without loading a new page. The rest of the page stays plain HTML. You write an island in March, and Bastion compiles it to WebAssembly for the browser.

This page builds a ticket counter with two buttons. Here is [the whole island](examples/islands/quantity.march).

## Who owns the state?

Decide this first.

| The state belongs to | Use | Good for |
|---|---|---|
| this visitor's page | a client island | tabs, toggles, counters |
| everyone, so all pages must agree | a server island | scores, dashboards, notifications |

A client island runs in the browser as WebAssembly. A server island runs on your server, which sends new HTML over a WebSocket. The counter in a new app's `lib/counter.march` is a server island. This page builds a client island.

## Install the compiler tools

Compiling to WebAssembly needs Clang and `wasm-ld`. On Debian or Ubuntu:

```sh
sudo apt-get install clang lld
```

On macOS, Apple's Clang can't build WebAssembly, so run `brew install llvm lld`. March finds that one by itself.

If your usual `clang` can't build WebAssembly, set `MARCH_WASM_CLANG` to the path of one that can.

## Write the island

Create `lib/quantity.march`. The `-- @island` line above the module tells Bastion to compile it for the browser.

An island has a starting state, a function that changes it, and a function that draws it:

```march
-- @island
mod Quantity do

  fn initial_state() : String do "1" end

  fn update(state_json : String, msg_json : String) : String do
    let count = read(state_json)
    match msg_json do
    "{\"tag\":\"More\"}" -> int_to_string(count + 1)
    "{\"tag\":\"Less\"}" -> int_to_string(if count > 1 do count - 1 else 1 end)
    _                    -> state_json
    end
  end

  fn render(state_json : String) : IOList do
    let count = read(state_json)
    ~H"""
    <button type="button" data-on-click="Less">Less</button>
    <output>${count}</output>
    <button type="button" data-on-click="More">More</button>
    """
  end

  fn render_html(state_json : String) : String do
    IOList.to_string(render(state_json))
  end

  pfn read(state_json : String) : Int do
    Result.unwrap_or(String.to_int(state_json), 1)
  end

end
```

- **State is JSON text.** This island's whole state is one number, such as `3`.
- **Clicks become messages.** `data-on-click="More"` sends `{"tag":"More"}` to `update`, which returns the new state.
- **`render` draws the state in the browser.** `~H` escapes the values you put in it, as it does on the server. `render_html` gives the server the same HTML, so visitors see the counter before the WebAssembly has loaded.

> **March note:** `match` can compare whole strings. The `_` line catches every other message and leaves the state alone.

## Put it on a page

`Islands.wrap` puts the server's HTML in an element that names the island and holds its starting state. This is `lib/ticket_page.march`:

```march
fn show(conn : Conn) : Conn do
  let state  = Quantity.initial_state()
  let island = Islands.wrap("Quantity", Islands.eager(), state, Quantity.render_html(state))
  let html = ~H"""
  <!DOCTYPE html>
  <html lang="en">
  <head><meta charset="utf-8"><title>Tickets</title></head>
  <body>
    <h1>How many tickets?</h1>
    ${IOList.Str(island)}
    <script src="/_bastion/islands.js"></script>
  </body>
  </html>
  """
  Response.html(conn, 200, IOList.to_string(html))
end
```

`IOList.Str` inserts text as HTML without escaping it. That is safe here because `~H` already escaped the value inside it. The script tag loads Bastion's island code, and a new app already serves it.

Import `TicketPage` in `lib/hello/router.march`, and add a route beside the others:

```text
|> Router.get("/tickets", fn conn -> TicketPage.show(conn))
```

## Compile and run it

```sh
forge bastion.build.islands
forge bastion.server
```

The first command writes `priv/static/islands/quantity-<hash>.wasm` and a `manifest.json` that names it. This counter comes to about 34 KB. Run it again whenever you change an island.

Open <http://localhost:4000/tickets> and press the buttons. The count changes without waiting for the server. The page does send each message to the server afterwards, marked as already handled.

`forge bastion.release` compiles the islands for you.

## Choose when it starts

The second argument to `Islands.wrap` says when the browser starts the island. Visitors see its HTML either way, so pick the latest moment that still feels instant.

| Call | The island starts |
|---|---|
| `Islands.eager()` | straight away |
| `Islands.lazy_hydrate()` | when the page has loaded |
| `Islands.on_idle()` | when the browser has nothing else to do |
| `Islands.on_visible()` | when it scrolls into view |
| `Islands.on_interaction()` | at the first click, focus or key press |

## What an island can't do

An island runs inside a browser tab, so it has no access to a server's files, sockets or processes. These don't compile for the browser:

- files, sockets, `HttpClient` and running other programs
- actors, tasks, timers and `Vault`
- catching a panic, which stops the island instead
- gzip, zstd and brotli compression

If an island uses one, `forge bastion.build.islands` fails and names the function and the line. Keep that work on the server.

Most other code works, including `~H`, `Json`, `Map` and `Crypto`. `println` compiles but prints nothing.

An island contains only the March code it uses. `Json.parse` adds about 36 KB, so a small island can compare the whole message, as `update` does here.

## Start from a generated island

This writes a small on/off switch to `lib/islands/switch.march` and compiles it:

```sh
forge bastion.gen.island Switch --compile
```

## Common mistakes

- **The buttons do nothing.** The page is missing the `islands.js` script, or you haven't run `forge bastion.build.islands`.
- **The name doesn't match.** The first argument to `Islands.wrap` has to be the module's name, such as `"Quantity"`.
- **Trusting the state.** A visitor can change anything in their own browser. Check the number again on the server when they buy the tickets.

## Next

See the [guide index](README.md) for what's coming next.
