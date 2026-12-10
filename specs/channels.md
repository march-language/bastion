# Bastion: Channels (WebSocket Integration)

**Status**: Draft | **Version**: 0.1 | **Part of**: [Bastion Design Spec](README.md)

---

## Overview

Channels are being implemented separately but integrate tightly with Bastion. They provide real-time bidirectional communication between the server and client, used by WASM islands for server communication and by the framework itself for live reload in development.

---

## Server-Side Channel

```march
mod MyApp.RoomChannel do
  import Bastion.Channel

  fn join(conn, "room:" <> room_id, params) do
    if authorized?(conn.assigns.current_user, room_id) do
      conn
      |> assign(:room_id, room_id)
      |> Ok()
    else
      Error(:unauthorized)
    end
  end

  fn handle_in(conn, "message:new", %{body: body}) do
    message = MyApp.Messages.create(conn.assigns.db, %{
      room_id: conn.assigns.room_id,
      user_id: conn.assigns.current_user.id,
      body: body
    })

    # Broadcast to all users in the room
    Bastion.PubSub.broadcast("room:" <> conn.assigns.room_id, "message:new", message)

    conn
  end

  fn handle_in(conn, "typing:start", _params) do
    Bastion.PubSub.broadcast_from(conn, "room:" <> conn.assigns.room_id, "typing:start", %{
      user: conn.assigns.current_user.name
    })
    conn
  end
end
```

---

## Client-Side Channel Usage (in WASM Islands)

```march
mod MyApp.Islands.ChatRoom do
  import Bastion.Island
  import Bastion.Channel.Client

  type State = {
    messages: List(Message),
    input: String,
    typing: List(String)
  }

  type Msg =
    | NewMessage(Message)
    | UpdateInput(String)
    | SendMessage
    | UserTyping(String)
    | ChannelJoined

  fn init(props) do
    channel = Channel.join("room:" <> props.room_id)
    Channel.on(channel, "message:new", fn msg -> NewMessage(msg) end)
    Channel.on(channel, "typing:start", fn msg -> UserTyping(msg.user) end)
    %{messages: [], input: "", typing: []}
  end

  fn update(state, msg) do
    case msg do
      NewMessage(message) ->
        {%{state | messages: List.append(state.messages, message)}, Cmd.none()}
      SendMessage ->
        {%{state | input: ""},
         Cmd.channel_push("message:new", %{body: state.input})}
      UpdateInput(text) ->
        {%{state | input: text},
         Cmd.channel_push("typing:start", %{})}
      UserTyping(name) ->
        {%{state | typing: List.append(state.typing, name)}, Cmd.none()}
      _ ->
        {state, Cmd.none()}
    end
  end

  fn view(state) do
    ~H"""
    <div class="chat-room">
      <div class="messages">
        {List.map(state.messages, fn msg ->
          <div class="message">
            <strong>{msg.user_name}:</strong> {msg.body}
          </div>
        end)}
      </div>
      {if List.length(state.typing) > 0 do
        <div class="typing">{String.join(state.typing, ", ")} typing...</div>
      else
        <span></span>
      end}
      <input
        type="text"
        value={state.input}
        @input={fn e -> UpdateInput(e.target.value)}
        @keydown.enter={fn _ -> SendMessage}
      />
    </div>
    """
  end
end
```

---

## Channel Testing

Test WebSocket channel handlers without a real WebSocket connection:

```march
mod MyApp.RoomChannelTest do
  import Bastion.Test.Channel

  fn test "joining a room succeeds for authorized users"() do
    user = TestFixtures.create_user()
    {status, conn} = join(MyApp.RoomChannel, "room:general", %{}, as: user)

    assert status == :ok
    assert conn.assigns.room_id == "general"
  end

  fn test "sending a message broadcasts to the room"() do
    user = TestFixtures.create_user()
    {_, conn} = join(MyApp.RoomChannel, "room:general", %{}, as: user)

    push(conn, "message:new", %{body: "Hello!"})

    assert_broadcast("room:general", "message:new", %{body: "Hello!"})
  end
end
```

---

## Connection limits

Every WebSocket endpoint has its own limit on open sockets: each channel path
(`ChannelServer.plug_at`, counter `channel:<path>`) and each island socket
path (`IslandSocket.plug`, counter `island:<path>`) counts separately, so a
flood of channel sockets cannot use up the islands' budget or the other way
round. The default is **10,000 per endpoint**. Upgraded WebSockets do not
count toward `HttpServer.max_connections`; they are limited only here (see
the header of `lib/security/ws_limit.march`).

An upgrade over the limit is answered `503 Service Unavailable` with
`Retry-After: 1`, and nothing is held for it. A slot is given back when the
socket's loop ends: on a Close frame, on a reset or vanished peer (the
runtime turns both into `Close(1001)`), on slow-client eviction, and on a
handler panic.

Configure it:

- `Bastion.with_max_ws_connections(opts, n)` sets the process-wide default
  for every endpoint without an explicit limit. `BastionServer.start_plug`
  (and `start`, `spawn_n`) record it at startup with
  `WsLimit.set_default_max`; endpoints read it on every upgrade, so plugs
  built before the server starts follow it. A default Opts value (10,000)
  does not overwrite a `WsLimit.set_default_max` call made by the app.
- `IslandSocket.with_max_connections(cfg, n)` gives one island endpoint an
  explicit limit, which wins over the default. Channel endpoints use the
  default.

An upgrade whose `Sec-WebSocket-Key` is missing, empty or longer than 256
bytes is answered `400` before any slot is taken (the runtime would drop it).

## Delivery: non-blocking broadcasts and slow clients

`PubSub.broadcast` never waits on a client. Every frame to a channel or
island socket (broadcasts, pushes, replies, Pong) goes through
`Bastion.WsSend.send`, which appends it to the socket's send queue
(`WebSocket.send_queued`) and returns; a background task per socket writes
it. A slow reader delays nobody else.

A client that falls too far behind is evicted. When its queue holds more
than `MARCH_WS_SENDQ_MAX` bytes (runtime default 1 MiB, read once per
process), the next frame is refused and the connection is aborted with
`Close(1013, "send queue full")`; its loop ends through the normal Close
path, dropping its subscriptions and giving back its slot. A single frame
larger than the cap is accepted only when the queue is empty, so one big
frame never evicts a client that has kept up. wss:// behaves exactly like
ws:// here (march-language/march#1473): frames are encrypted as they are
queued, and the same cap and eviction apply.

Fan-out: a broadcast to at most 512 subscribers runs on the calling task.
Above that the subscribers are cut into 512-slot chunks and dealt to at most
`min(max_broadcast_workers, CPU count)` workers, the first group on the
calling task. The cap defaults to 2; set it with
`Bastion.with_max_broadcast_workers(opts, n)` (or
`PubSub.set_max_workers`). With queued sends, workers speed up enqueueing,
not delivery; measure with `bench/ws_scale` before raising it.

Panic semantics: a panic inside a send function on a spawned delivery
worker exits the process (March has no task-level catch yet). Bastion's own
send functions cannot panic: channel frames are built from the payload
without user code, and island push frames are rendered by
`PubSub.subscribe_prepared` once per broadcast, on the broadcasting task,
before any worker starts. So a render that panics on a payload unwinds the
broadcaster only: for an island's `channel_push`, that client's connection;
for `IslandServer.push`, the caller. When that caller is an HTTP handler
(not a WebSocket handler), the panic most likely still exits the process:
only WebSocket handlers run under a panic catcher. A render panic for one
module aborts the whole broadcast on that topic, before anything is sent:
channel subscribers and the other modules' islands get nothing either. If
you subscribe your own send function with `PubSub.subscribe`, keep code that
can panic out of it.

Sharding (optional): `Bastion.with_pubsub_shards(opts, n)` (or
`PubSub.set_shards`) splits every topic's subscribers over `n` shards so
concurrent subscribes and unsubscribes on one hot topic take different
locks. The default is 1 (unsharded). The count is process-wide and frozen by
the first subscribe; a later change is refused with a warning. On loopback
it showed no end-to-end win (see the `lib/channels/pubsub.march` header),
so leave it at 1 unless subscribe/unsubscribe storms on one topic are your
bottleneck.

---

## Error Handling and Reconnection

There is no supervisor and no restart. Each WebSocket connection runs on a
green thread of its own (an OS thread under `MARCH_WS_OS_THREADS=1`), and
its state lives in that thread's loop.

When a channel's `join` or `handle_in` panics, the runtime ends that one
connection; the server keeps running. Before the panic leaves the loop,
Bastion drops every PubSub subscription the connection held and gives back
its `WsLimit` slot (`try_finally` in `ChannelServer`, `ConnSubs`,
`WsLimit.hold`). Other connections are not affected. Under
`MARCH_WS_OS_THREADS=1` the runtime still exits the process after that
cleanup. A panic in a send function running on a delivery worker exits the
process (see "Delivery" above).

The connection is not restarted: the client reconnects. The island JS
runtime (`priv/js/march-islands.js`) reconnects after any unclean close
with exponential backoff and jitter, re-sends `init` for its islands (so the
server re-subscribes them), and the islands keep their local state. Bastion
ships no channel JS client: a channel client must reconnect and re-join its
topics itself.

On SIGTERM the server stops accepting, then shuts down every open WebSocket
(no Close frame is sent; clients see an unclean close and reconnect,
possibly to another node).

### Upgrades the runtime drops (known limit)

Each WebSocket endpoint takes a `WsLimit` slot in its plug and gives it back
from inside the socket closure. If the March runtime discards that closure
without running it, the slot leaks. The case a client controls is closed:
both the channel and the island endpoint answer `400` to an upgrade whose
`Sec-WebSocket-Key` is missing, empty or longer than 256 bytes (the runtime's
own rule) before taking a slot.

Three drops remain and leak one slot each until the process restarts: a
wss:// connection that closes while its upgrade waits behind earlier
pipelined responses, the runtime failing to spawn the socket's handler, and
a later plug rewriting the halted upgrade response.

**The first is an attacker-reachable denial of service on wss://** (TLS
served by Bastion's event loop): a client pipelines a GET and an upgrade on
one connection, then stalls or resets; the runtime drops the pending
closure and the slot leaks. About 10,000 such attempts (the default limit)
leave the endpoint answering 503 to everyone until a restart. Until the
March runtime fix lands, terminate TLS at a reverse proxy in front of
Bastion (plain ws:// to Bastion has no such window), or monitor
`WsLimit.current` and restart. Keep the WebSocket plug last in the
pipeline. The fix belongs in March: a cancel callback run when an upgrade
closure is dropped, or a runtime live count of upgraded sockets for
`WsLimit` to reconcile against.

### Dead peers

A client that vanishes without closing (machine gone, network dropped) is
noticed by the kernel: the March runtime turns on TCP keepalive for every
upgraded WebSocket (march-language/march#1470). When the probes go
unanswered, the socket's `recv` returns `Close(1001, "going away")`, and the
channel socket's Close path drops the connection's topic subscriptions and
gives back its `WsLimit` slot. Bastion runs no timer of its own for this.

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
