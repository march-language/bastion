# WebSocket dead-peer detection with TCP keepalive

Approved 2026-12-09. A small change, so this is the short design.

## Intent

A WebSocket whose client has vanished (machine gone, network dropped, a FIN or
RST lost on the way) must be closed. That frees its `WsLimit` slot and its
PubSub subscriptions. Today nothing notices such a peer: the socket stays
`ESTABLISHED` forever and its handler stays parked in `recv`. At 1M sockets
those half-open connections pile up.

## Goals, non-goals, anti-goals

- **Goal:** detect a dead peer within about 90 s by default, on idle
  sockets, and on sockets with data still queued for the peer.
- **Non-goal:** catching a client whose machine is up but whose app has hung.
  The user ruled this out for now. A runtime Ping sweeper would cover it later.
- **Non-goal:** plain HTTP keep-alive connections.
- **Anti-goal:** a timer per socket in March or Bastion, or anything added to
  the per-message path. Bastion just removed per-socket polling (B7).

## Approaches

| Approach | Trade-off | Verdict |
|---|---|---|
| **Kernel TCP keepalive** on each upgraded socket | No timers of ours, no per-message cost; the kernel does the probing. Misses hung-but-reachable clients. | **Chosen** |
| One runtime task sends Pings to quiet sockets | Also catches hung clients. Needs a last-received store per frame and a sweep over every socket; a bigger March change. | Later, if hung clients matter |
| Bastion-level timer task with last-seen times | Needs a Vault write per message. | Rejected |

## Design

**March runtime**, at upgrade, on both the green-thread and OS-thread paths.
For example, where `ws_sendq_new` already sets `O_NONBLOCK` and
`SO_NOSIGPIPE`, it sets:

- `SO_KEEPALIVE` = 1.
- **Idle time** = `MARCH_WS_KEEPALIVE_IDLE` seconds, default **60**. This is
  `TCP_KEEPIDLE` on Linux and `TCP_KEEPALIVE` on macOS.
- `TCP_KEEPINTVL` = `MARCH_WS_KEEPALIVE_INTERVAL`, default **10**.
- `TCP_KEEPCNT` = `MARCH_WS_KEEPALIVE_COUNT`, default **3**.
- On Linux, `TCP_USER_TIMEOUT` = (idle + interval × count) × 1000 ms. This
  catches a dead peer while unacknowledged data is outstanding, which
  keepalive alone does not.
- `MARCH_WS_KEEPALIVE_IDLE=0` turns all of this off. Invalid values fall back
  to the defaults. The environment is read once per process.
- A failed `setsockopt` is ignored. Some platforms lack an option, and
  detection is best effort.

When the kernel gives up on a peer, the socket gets an error. The parked
reader wakes, the read fails, and `march_ws_recv` returns
`Close(1001, "going away")` as it does for any failed read. A send to the
socket fails as well.

**Bastion:** no code change. The Close arm of the socket loop drops the
connection's subscriptions, and `WsLimit.hold` releases its slot (#47). Bastion
needs:

- the docs: the `ws_limit.march` header, and a short note in the channels and
  islands docs on the defaults and the environment variables;
- the pin bump once the March change merges.

## Tests

- **March, Linux CI (sudo):** start a WebSocket server with
  `MARCH_WS_KEEPALIVE_IDLE=2`, `_INTERVAL=1`, `_COUNT=2`. Connect a client.
  Check that `ss -tno` shows a keepalive timer on the server's socket. Then
  `iptables -I INPUT -p tcp --sport <client port> -j DROP` so the client
  vanishes silently. Assert that the handler sees a Close within about 10 s,
  and that the server still serves. Also check that
  `MARCH_WS_KEEPALIVE_IDLE=0` leaves no keepalive timer. Skip with a message
  where `sudo iptables` is unavailable, such as macOS or a dev box without
  root.
- **Bastion, Linux CI:** the same packet drop on a channel connection and on an
  island connection. Assert that the topic's subscriber count and
  `WsLimit.current` return to their values from before the connection.

## Left to the builder

- Exactly where the `setsockopt` calls go.
- The shape of the test fixtures.
- How the env parsing is shared.
