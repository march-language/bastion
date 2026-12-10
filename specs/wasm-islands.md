# Bastion — WASM Islands

**Status:** Framework infrastructure complete. WASM compilation pending Tier 4 browser target.

## What is an island?

An _island_ is an interactive UI component that:
1. **Renders server-side** — producing static HTML included in the page response.
2. **Hydrates client-side** — a compiled March `.wasm` module loads in the browser and takes over the DOM node, enabling full interactivity without a full client-side framework.

Surrounding static content remains plain HTML. Only islands ship and execute JavaScript (well, WASM). This is the "Islands Architecture" pattern (Astro, Qwik, Fresh).

## Island declaration

Islands are regular March modules that implement the `Island(s)` interface:

```march
-- Counter.march
mod Counter do
  type State = { count : Int }
  type Msg = Increment | Decrement | SetValue(Int)

  fn render(state : State) : String do
    "<div class=\"counter\">" ++
    "  <button data-on-click=\"Decrement\">-</button>" ++
    "  <span>${state.count}</span>" ++
    "  <button data-on-click=\"Increment\">+</button>" ++
    "</div>"
  end

  fn update(state : State, msg : Msg) : State do
    match msg do
    | Increment        -> { state with count = state.count + 1 }
    | Decrement        -> { state with count = state.count - 1 }
    | SetValue(n)      -> { state with count = n }
    end
  end

  -- Called by the Island interface impl to decode JSON messages from the JS runtime.
  fn decode_msg(json : String) : Msg do
    -- TODO: derive Json.decode when the derive macro lands.
    -- For now, hand-write or use Json.parse.
    match json do
    | "\"Increment\""        -> Increment
    | "\"Decrement\""        -> Decrement
    | _                      -> Increment  -- fallback
    end
  end
end

-- Register as an island (connects to the Islands framework):
impl Island(Counter.State) do
  fn render(state) do Counter.render(state) end
  fn update(state, msg_json) do Counter.update(state, Counter.decode_msg(msg_json)) end
end
```

## Server-side rendering

Use `Islands.wrap` in your page template:

```march
fn counter_page(conn) do
  let initial = { count = 0 }
  let state_json = Json.to_string(Json.object([
    ("count", Json.number(int_to_float(initial.count)))
  ]))
  let island_html = Islands.wrap(
    "Counter",
    Islands.Eager,
    state_json,
    Counter.render(initial)
  )
  let page = "<!DOCTYPE html><html><head>" ++
             Islands.bootstrap_script("/_march/islands") ++
             "</head><body>" ++
             island_html ++
             "</body></html>"
  HttpServer.html(conn, 200, page)
end
```

## Hydration markers

`Islands.wrap` generates a `<div>` with these data attributes:

```html
<div data-march-island="Counter"
     data-march-dataflow="client"
     data-march-hydrate="eager"
     data-march-state='{"count":0}'>
  <!-- SSR content: shown immediately, replaced after WASM hydrates -->
  <div class="counter">
    <button data-on-click="Decrement">-</button>
    <span>0</span>
    <button data-on-click="Increment">+</button>
  </div>
</div>
```

| Attribute | Value | Purpose |
|-----------|-------|---------|
| `data-march-island` | `"Counter"` | Matches the `.wasm` filename |
| `data-march-dataflow` | `"client"` / `"server"` | Who owns state (see `islands-data-flow.md`). `wrap` always emits `client`; use `wrap_with_dataflow` / `wrap_server` for Server mode |
| `data-march-hydrate` | `"eager"` | Hydration strategy (absent or unknown → eager) |
| `data-march-state` | `'{"count":0}'` | JSON initial state (single-quoted to allow JSON double-quotes) |

In state JSON, `&` is escaped as `&amp;` and `'` as `&#39;` (by the private helper `Islands.escape_sq`). Other variants can add `data-march-island-css`, `data-march-channel`, `data-march-parent`, or `data-march-form` / `data-march-redirect`.

## Hydration strategies

| Attribute value | `HydrateOn` | Accessor | Trigger (`priv/js/march-islands.js`) |
|-----------------|-------------|----------|--------------------------------------|
| `eager` | `Eager` | `Islands.eager()` | As soon as the runtime starts (on `DOMContentLoaded`, or immediately if the DOM is already parsed) |
| `lazy` | `Lazy` | `Islands.lazy_hydrate()` | After the window `load` event (next tick if the page has already loaded) |
| `idle` | `OnIdle` | `Islands.on_idle()` | `requestIdleCallback` with a 2 s timeout; falls back to `setTimeout(200)` where it's unavailable (Safari) |
| `interaction` | `OnInteraction` | `Islands.on_interaction()` | First `click`, `focus`, `keypress`, `touchstart` or `pointerdown` on the island or its descendants |
| `on-visible` | `OnVisible` | `Islands.on_visible()` | Element enters the viewport (shared IntersectionObserver, 10% threshold); hydrates immediately if IntersectionObserver is unavailable |

Choose based on the island's priority:
- **Eager**: above-the-fold, immediately interactive components (nav, search, primary CTA).
- **Lazy**: visible but non-urgent components. Lets the rest of the page (images, fonts) finish loading first.
- **Idle**: analytics widgets, non-critical enhancements.
- **Interaction**: rarely used but heavy components that only need to work once touched (date pickers, rich editors).
- **OnVisible**: below-the-fold components (comments, carousels, infinite-scroll items, accordions).

Prefer the latest strategy that still feels instant. The SSR HTML is visible
before hydration, so deferring costs nothing visible.

From outside the `Islands` module, use the accessor functions, not the
constructors. A constructor like `Islands.Eager` doesn't carry its fully
qualified type across module boundaries.

## Event binding

The JS runtime scans the island's DOM after every render for `data-on-*` attributes:

| Attribute | Event | Message sent to actor |
|-----------|-------|-----------------------|
| `data-on-click="Increment"` | click | `{ tag: "Increment" }` |
| `data-on-input="SetQuery"` | input | `{ tag: "SetQuery", value: "..." }` |
| `data-on-change="Toggle"` | change | `{ tag: "Toggle", checked: true }` |
| `data-on-submit="Save"` | submit | `{ tag: "Save", data: { ... } }` |

The actor's `update` function receives a JSON-encoded message string. The Island interface impl is responsible for decoding it into the proper `Msg` type.

## Actor-per-island model

Each hydrated island runs as a `IslandActor` in the JS runtime:

```
User event (click "Increment")
    │
    ▼
IslandActor.send({ tag: "Increment" })
    │  queued via queueMicrotask (cooperative scheduler)
    ▼
WASM: update(stateJson, msgJson) → newStateJson
    │
    ▼
WASM: render(newStateJson) → htmlString
    │
    ▼
element.innerHTML = htmlString
attachEventHandlers(element, actor)
```

Islands are isolated — state is owned by the actor. Cross-island messaging goes through the global `window.marchIslands.send(name, msg)` API, which routes to the named actor.

## WASM compilation (TODO)

**Current status:** Tier 1 WASM (pure compute, `wasm64-wasi`) is code-complete, awaiting toolchain. Browser target (`wasm32-unknown-unknown`) is Tier 4 on the roadmap.

When Tier 4 lands, the compiler will:
1. Accept `--target wasm32-unknown-unknown` for island modules.
2. Emit a JS glue sidecar (`Counter.glue.js`) alongside `Counter.wasm`.
3. Export `march_island_render`, `march_island_update`, `march_island_init`.
4. Generate `march_alloc` / `march_dealloc` for string passing across the WASM boundary.

The `loadWasmModule` stub in `march-islands.js` has the exact integration point documented:

```js
// TODO (Tier 4): Replace with real loading:
// const { instance } = await WebAssembly.instantiateStreaming(
//   fetch(`${baseUrl}/${name}.wasm`), { env: buildMarchImports() }
// );
// return wrapWasmExports(instance.exports, name);
```

## Island registry (server startup)

```march
let registry =
  Islands.empty_registry()
  |> Islands.register(Islands.Descriptor("Counter", Islands.eager(),      "/_march/Counter.wasm"))
  |> Islands.register(Islands.Descriptor("Clock",   Islands.on_visible(), "/_march/Clock.wasm"))

-- In your page template:
let preloads = Islands.registry_preload_hints(registry, "/_march")
-- → <link rel="modulepreload" href="/_march/Counter.wasm">
--   <link rel="modulepreload" href="/_march/Clock.wasm">
```

## Island socket topic policy

The topic in a channel island's `init` and in a `channel_push` comes from the
client, and island sockets share PubSub topics with channels and app code. So
an island endpoint refuses every topic until it is given a policy; the Origin
check on the upgrade stops other sites' pages, not a client of this one.

```march
let cfg = IslandSocket.default_config()
          |> IslandSocket.with_topic_policy(
               fn conn -> MyApp.current_user_id(conn),
               fn (user, action, topic) -> match action do
                 IslandSocket.Subscribe -> topic == "scores" || (user != "" && topic == "user:" ++ user)
                 IslandSocket.Push      -> user != "" && topic == "user:" ++ user
               end)
```

- The first function runs once per connection, on the upgrade request, and
  returns the client's identity; `""` means nobody. It sees the request as it
  is at the island plug, so session and auth plugs go before it. The app
  `forge bastion.new` generates runs the island plug first: move it.
- The second decides each `Subscribe` (an `init` naming a channel) and each
  `Push` (a `channel_push`). Keep them apart: a live scoreboard is something
  clients watch, not write.
- A refused topic is answered with `{"type":"error","payload":{"code":
  "topic_denied","topic":…}}` (a warning in the browser console). A refused `init` still mounts the island, without a
  channel.
- A connection's identity is fixed when it opens, and a subscription is not
  checked again: logging a user out does not cut off a socket they hold.
- `IslandServer.push` and `PubSub.broadcast` from app code are not checked.
- `IslandSocket.allow_all_topics(cfg)` turns the check off.

## Island socket at scale

The island socket (`IslandSocket.plug`, default path `/_bastion/ws`) shares
the WebSocket machinery described in `specs/channels.md` ("Connection
limits", "Delivery", "Error Handling and Reconnection"). In short:

- **Limit.** Each island endpoint has its own limit, 10,000 by default,
  counted apart from channel endpoints and from
  `HttpServer.max_connections`. Over it, an upgrade gets `503` with
  `Retry-After: 1`. Set the default with `Bastion.with_max_ws_connections`
  (applied by `BastionServer` at startup and read on every upgrade, so a plug
  built earlier follows it) or one endpoint's limit with
  `IslandSocket.with_max_connections(cfg, n)`. A missing, empty or
  over-256-byte `Sec-WebSocket-Key` gets `400` before a slot is taken.
- **One push frame per (topic, module).** A connection holds one PubSub
  subscription per island module on a topic, however many instances it
  shows. A broadcast (`IslandServer.push`, an island's `channel_push`, or any
  `PubSub.broadcast` on the topic) renders
  `{"type":"push","topic":T,"module":M,"html":…,"state":…}` once per
  (endpoint, module), on the broadcasting task, before the fan-out
  (`PubSub.subscribe_prepared`, keyed `"island:<path>|<module>"`), and every
  connection on that endpoint is sent the same String. The browser applies
  it to every instance of the module on that topic. Two endpoints that
  register the same module name with different render functions each render
  with their own; two `IslandSocket.plug`s on the same path count as one
  endpoint and must share a registry.
- **Render panics.** Because the render runs on the broadcasting task, never
  on a delivery worker, a render that panics on a payload unwinds the
  broadcaster only: for `channel_push`, the sending client's connection;
  for `IslandServer.push`, its caller. Called from an HTTP handler, that
  most likely still exits the process: only WebSocket handlers run under a
  panic catcher, so validate state before pushing it. A render panic for
  one module aborts the whole broadcast on that topic, before anything is
  sent: channel subscribers and other modules' islands get nothing either.
  A panic in an island's `update` or `render` while handling that
  connection's own message closes that connection only, after its
  subscriptions and slot are released.
- **Reserved topics.** Topics starting with `\x01prep:` belong to PubSub's
  prepared subscriptions. PubSub refuses them on every public function, and
  the island socket refuses a `channel_push` or channel `init` naming one.
- **Slow clients.** Frames are queued, never waited for; a client more than
  `MARCH_WS_SENDQ_MAX` bytes (1 MiB) behind is closed with
  `Close(1013, "send queue full")`. wss:// behaves like ws://.
- **Delivery workers.** Above 512 subscribers a broadcast fans out on up to
  `max_broadcast_workers` (default 2) workers; sharding is optional
  (`Bastion.with_pubsub_shards`, default 1).
- **Reconnect.** The JS runtime reconnects after an unclean close with
  exponential backoff and re-sends `init` for every live island, which
  re-subscribes it; islands keep their local state.

## Dead peers

A browser whose island socket vanishes without closing (machine gone, network
dropped) is noticed by the kernel: the March runtime turns on TCP keepalive for
every upgraded WebSocket (march-language/march#1470). When the probes go
unanswered, the socket's `recv` returns `Close(1001, "going away")`, and
`IslandSocket`'s Close path drops the islands' channel subscriptions and gives
back the connection's `WsLimit` slot. Bastion runs no timer of its own for
this.

Defaults: the first probe after 60 s of silence, then one every 10 s, and
the peer is dead after 3 unanswered probes, so about 90 s. Tune with
`MARCH_WS_KEEPALIVE_IDLE` (default 60; `0` turns keepalive off),
`MARCH_WS_KEEPALIVE_INTERVAL` (default 10) and `MARCH_WS_KEEPALIVE_COUNT`
(default 3). They are read once per process. Valid ranges are IDLE 0..32767,
INTERVAL 1..32767 and COUNT 1..127; other values fall back to the defaults.

On Linux the runtime also sets `TCP_USER_TIMEOUT` to idle + interval × count.
That catches a peer that dies with data still unacknowledged, but it means a
live client that stops reading for longer than that total (90 s by default)
may be closed like a dead one. Keepalive does not catch a client whose machine
is up but whose app has hung. See the header of `lib/security/ws_limit.march`
and `test/test_ws_keepalive.sh`.

## Testing islands

```march
-- Test server-side rendering without WASM:
test "counter renders initial state" do
  let html = Counter.render({ count = 0 })
  assert (String.contains(html, "0"))
end

-- Test hydration wrapping:
test "wrap produces correct attributes" do
  let html = Islands.wrap("Counter", Islands.Eager, "{\"count\":0}", "<span>0</span>")
  assert (String.contains(html, "data-march-island=\"Counter\""))
  assert (String.contains(html, "data-march-hydrate=\"eager\""))
end

-- Test state update logic (pure, no WASM needed):
test "increment increases count" do
  let s = Counter.update({ count = 5 }, Counter.Increment)
  assert (s.count == 6)
end
```
