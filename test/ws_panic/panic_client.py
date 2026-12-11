"""Client for test/test_ws_panic.sh (see there). Prints one PASS/FAIL line per check.

usage: panic_client.py PORT LIMIT

For the channel socket (/chan) and the island socket (/ws) in turn:
  1. S survivors and P panickers connect and subscribe; then each panicker
     sends the message that makes its handler panic.
  2. The server must stay up, the endpoint's WsLimit count must fall back by
     exactly P, the topic's subscriber count must fall back by exactly P, and
     a broadcast must still reach every survivor.
  3. The survivors close normally: the count and the subscribers return to
     their starting values and no per-connection subscription record is left.
  4. LIMIT + 5 connections open, subscribe and panic one after another; the
     next upgrade must still be admitted (a leaked slot per panic would make
     it 503).
  6. BIG (600) island sockets on /wsbig subscribe to topic "big"; one sends
     a channel_push whose payload makes the module's render panic. More than
     512 subscribers means the broadcast fans out on delivery workers; the
     render must run once on the sender's task, so only the sender's
     connection closes, the server stays up, and a later push reaches the
     other BIG - 1.
  5. LIMIT connections held open at once: the next upgrade gets 503. The
     server records LIMIT with WsLimit.set_default_max AFTER building both
     plugs, as BastionServer.start_plug does with Opts.max_ws_connections, so
     this checks that a plug built earlier still enforces it.
"""
import base64, json, os, socket, struct, sys, time

S = 2   # survivors
P = 2   # panickers
failures = []


def check(ok, msg):
    print(("PASS: " if ok else "FAIL: ") + msg, flush=True)
    if not ok:
        failures.append(msg)


def frame(opcode, payload):
    mask = os.urandom(4)
    n = len(payload)
    hdr = bytes([0x80 | opcode]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n))
    return hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(payload))


def recv_exact(s, n):
    data = b""
    while len(data) < n:
        chunk = s.recv(n - len(data))
        if not chunk:
            raise EOFError
        data += chunk
    return data


def read_frame(s):
    h = recv_exact(s, 2)
    n = h[1] & 0x7F
    if n == 126:
        n = struct.unpack(">H", recv_exact(s, 2))[0]
    elif n == 127:
        n = struct.unpack(">Q", recv_exact(s, 8))[0]
    return h[0] & 0x0F, recv_exact(s, n)


def http_get(port, path):
    s = socket.create_connection(("127.0.0.1", port), timeout=10)
    s.sendall(f"GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n".encode())
    data = b""
    while chunk := s.recv(65536):
        data += chunk
    s.close()
    return data.split(b"\r\n\r\n", 1)[1].decode()


def stats(port):
    isl_slots, chan_slots, isl_subs, chan_subs, keys = map(int, http_get(port, "/stats").split())
    return {"isl_slots": isl_slots, "chan_slots": chan_slots,
            "isl_subs": isl_subs, "chan_subs": chan_subs, "keys": keys}


def upgrade(port, path):
    """Open a WebSocket on path. Returns (socket, status line)."""
    s = socket.create_connection(("127.0.0.1", port), timeout=10)
    key = base64.b64encode(os.urandom(16)).decode()
    s.sendall((f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\n"
               f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
               f"Sec-WebSocket-Version: 13\r\n\r\n").encode())
    resp = b""
    while b"\r\n\r\n" not in resp:
        chunk = s.recv(1)
        if not chunk:
            break
        resp += chunk
    return s, resp.split(b"\r\n")[0].decode(errors="replace")


def send_text(s, obj):
    s.sendall(frame(1, json.dumps(obj).encode()))


def read_text_until(s, pred, timeout=5.0):
    """Read text frames until pred(body) holds; True when it did."""
    s.settimeout(timeout)
    deadline = time.time() + timeout
    try:
        while time.time() < deadline:
            op, body = read_frame(s)
            if op == 8:
                return False
            if op == 1 and pred(body):
                return True
    except (socket.timeout, EOFError, OSError):
        return False
    return False


def wait_eof(s, timeout=5.0):
    """True once the server has closed the connection."""
    s.settimeout(timeout)
    deadline = time.time() + timeout
    try:
        while time.time() < deadline:
            if not s.recv(65536):
                return True
    except (socket.timeout, OSError):
        return False
    return False


def close_ws(s):
    try:
        s.sendall(frame(8, struct.pack(">H", 1000)))
    except OSError:
        pass
    wait_eof(s, 3.0)
    s.close()


def wait_stats(port, want, timeout=5.0):
    """Poll /stats until every key in want matches; returns the last stats."""
    deadline = time.time() + timeout
    st = stats(port)
    while time.time() < deadline:
        if all(st[k] == v for k, v in want.items()):
            return st
        time.sleep(0.05)
        st = stats(port)
    return st


class Channel:
    name = "channel"
    path = "/chan"
    slots = "chan_slots"
    subs = "chan_subs"

    @staticmethod
    def subscribe(s, i):
        send_text(s, {"topic": "room:1", "event": "join", "payload": {}, "ref": "j%d" % i})
        return read_text_until(s, lambda b: b'"j%d"' % i in b)

    @staticmethod
    def panic(s, i):
        send_text(s, {"topic": "room:1", "event": "boom", "payload": {}, "ref": "b%d" % i})

    @staticmethod
    def got_push(n):
        return lambda b: b'"ev"' in b and (b'"n":"%d"' % n) in b.replace(b'\\"', b'"')


class Island:
    name = "island"
    path = "/ws"
    slots = "isl_slots"
    subs = "isl_subs"

    @staticmethod
    def subscribe(s, i):
        send_text(s, {"island": "P-%d" % i, "type": "init", "module": "Board",
                      "payload": {"v": "0"}, "channel": "isl"})
        return read_text_until(s, lambda b: True)

    @staticmethod
    def panic(s, i):
        send_text(s, {"island": "P-%d" % i, "type": "msg", "payload": {"x": "boom"}})

    @staticmethod
    def got_push(n):
        return lambda b: ('"v":"%d"' % n).encode() in b.replace(b'\\"', b'"')


def run_endpoint(port, limit, ep, seq):
    base = stats(port)
    check(base[ep.slots] == 0 and base[ep.subs] == 0,
          f"{ep.name}: starts with no slots and no subscribers ({base})")

    socks = []
    for i in range(S + P):
        s, status = upgrade(port, ep.path)
        if " 101 " not in status + " ":
            check(False, f"{ep.name}: upgrade {i} admitted (got {status!r})")
            return
        if not ep.subscribe(s, i):
            check(False, f"{ep.name}: connection {i} subscribed")
            return
        socks.append(s)
    st = wait_stats(port, {ep.slots: S + P, ep.subs: S + P})
    check(st[ep.slots] == S + P and st[ep.subs] == S + P,
          f"{ep.name}: {S + P} connections hold {S + P} slots and subscriptions ({st})")

    survivors, panickers = socks[:S], socks[S:]
    for i, s in enumerate(panickers):
        ep.panic(s, S + i)
    closed = [wait_eof(s) for s in panickers]
    for s in panickers:
        s.close()
    check(all(closed), f"{ep.name}: each panicking connection is closed by the server")

    st = wait_stats(port, {ep.slots: S, ep.subs: S})
    check(st[ep.slots] == S, f"{ep.name}: slots drop by exactly the {P} panicked connections ({st})")
    check(st[ep.subs] == S, f"{ep.name}: subscribers drop by exactly the {P} panicked connections ({st})")
    check(http_get(port, "/stats") != "", f"{ep.name}: server still serves after the panics")

    http_get(port, "/push?%d" % seq)
    got = [read_text_until(s, ep.got_push(seq)) for s in survivors]
    check(all(got), f"{ep.name}: a broadcast after the panics reaches all {S} survivors ({got})")

    for s in survivors:
        close_ws(s)
    st = wait_stats(port, {ep.slots: 0, ep.subs: 0, "keys": 0})
    check(st[ep.slots] == 0 and st[ep.subs] == 0 and st["keys"] == 0,
          f"{ep.name}: normal closes return slots, subscribers and records to zero ({st})")

    # Fill past the limit with panics, one after another.
    n = limit + 5
    refused = None
    for i in range(n):
        s, status = upgrade(port, ep.path)
        if " 101 " not in status + " ":
            refused = (i, status)
            s.close()
            break
        if not ep.subscribe(s, 100 + i):
            refused = (i, "subscribe failed")
            s.close()
            break
        ep.panic(s, 100 + i)
        wait_eof(s)
        s.close()
    check(refused is None, f"{ep.name}: {n} panicking connections in a row are all admitted (limit {limit}; refused: {refused})")
    s, status = upgrade(port, ep.path)
    check(" 101 " in status + " ", f"{ep.name}: the next upgrade after {n} panics is admitted ({status!r})")
    s.close()
    st = wait_stats(port, {ep.slots: 0, ep.subs: 0, "keys": 0})
    check(st[ep.slots] == 0 and st[ep.subs] == 0 and st["keys"] == 0,
          f"{ep.name}: nothing is left behind after the panics ({st})")


def check_limit_enforced(port, limit, ep):
    held = []
    for i in range(limit):
        s, status = upgrade(port, ep.path)
        if " 101 " not in status + " ":
            check(False, f"{ep.name}: upgrade {i} of {limit} admitted (got {status!r})")
            s.close()
            break
        held.append(s)
    s, status = upgrade(port, ep.path)
    s.close()
    check(" 503 " in status + " ",
          f"{ep.name}: with {limit} sockets open the next upgrade gets 503 (got {status!r})")
    for h in held:
        close_ws(h)
    st = wait_stats(port, {ep.slots: 0})
    check(st[ep.slots] == 0, f"{ep.name}: closing the {limit} sockets returns every slot ({st})")


def check_topic_policy(port):
    """An island socket cannot reach "room:1", which the channel route guards
    and the island endpoint's topic policy does not allow."""
    chan, _ = upgrade(port, Channel.path)
    Channel.subscribe(chan, 0)
    isl, _ = upgrade(port, Island.path)
    denied = lambda b: b"topic_denied" in b
    send_text(isl, {"island": "T-1", "type": "init", "module": "Board",
                    "payload": {"v": "0"}, "channel": "room:1"})
    check(bool(read_text_until(isl, denied)), "policy: an island init on a guarded topic is refused")
    st = stats(port)
    check(st["chan_subs"] == 1, f"policy: ... and subscribes to nothing ({st})")
    for topic in ("room:1", "isl"):
        send_text(isl, {"island": "T-1", "type": "channel_push", "topic": topic, "payload": {"v": "forged"}})
        check(bool(read_text_until(isl, denied)), f"policy: a channel_push to {topic!r} is refused")
    # Identity comes from the upgrade request and lasts the connection.
    ann, _ = upgrade(port, Island.path + "?ann")
    push = lambda t: send_text(ann, {"island": "T-1", "type": "channel_push", "topic": t, "payload": {}})
    push("own:bob")
    check(bool(read_text_until(ann, denied)), "policy: one client cannot push to another's topic")
    push("own:ann")
    push("own:eve")
    first = []
    read_text_until(ann, lambda b: first.append(b) or True)
    check(bool(first) and b"own:eve" in first[0], f"policy: a client's own topic is allowed ({first!r})")
    close_ws(ann)
    http_get(port, "/push?41")
    seen = []
    ok = read_text_until(chan, lambda b: seen.append(b) or Channel.got_push(41)(b))
    check(bool(ok) and not any(b"forged" in b for b in seen),
          "policy: the channel client gets the app's broadcast and never the forged push")
    close_ws(isl)
    close_ws(chan)
    wait_stats(port, {"chan_slots": 0, "isl_slots": 0})


BIG = 600


def big_stats(port):
    slots, subs = map(int, http_get(port, "/bigstats").split())
    return slots, subs


def wait_big(port, want, timeout=10.0):
    deadline = time.time() + timeout
    st = big_stats(port)
    while time.time() < deadline and st != want:
        time.sleep(0.05)
        st = big_stats(port)
    return st


def check_render_panic_on_fanout(port):
    socks = []
    for i in range(BIG):
        s, status = upgrade(port, "/wsbig")
        if " 101 " not in status + " ":
            check(False, f"big: upgrade {i} admitted (got {status!r})")
            s.close()
            break
        send_text(s, {"island": "B-%d" % i, "type": "init", "module": "Big",
                      "payload": {"v": "0"}, "channel": "big"})
        if not read_text_until(s, lambda b: True):
            check(False, f"big: connection {i} initialised")
            s.close()
            break
        socks.append(s)
    st = wait_big(port, (BIG, BIG))
    check(st == (BIG, BIG), f"big: {BIG} sockets subscribed to one topic ({st})")
    if st != (BIG, BIG):
        for s in socks:
            s.close()
        return
    sender, others = socks[0], socks[1:]
    send_text(sender, {"island": "B-0", "type": "channel_push", "topic": "big",
                       "payload": {"x": "rboom"}})
    check(wait_eof(sender), "big: the connection whose channel_push made render panic is closed")
    sender.close()
    time.sleep(1.0)   # a worker's panic would exit the process within this
    alive = True
    try:
        http_get(port, "/stats")
    except OSError:
        alive = False
    check(alive, f"big: the server survives a render panic on a {BIG}-subscriber broadcast")
    if not alive:
        return
    st = wait_big(port, (BIG - 1, BIG - 1))
    check(st == (BIG - 1, BIG - 1), f"big: only the sender's slot and subscription are gone ({st})")
    http_get(port, "/bigpush?77")
    got = sum(1 for s in others if read_text_until(s, lambda b: b'"state":{"v":"77"}' in b))
    check(got == len(others), f"big: a later push reaches all {len(others)} other sockets (got {got})")
    for s in others:
        s.close()
    st = wait_big(port, (0, 0))
    check(st == (0, 0), f"big: closing every socket returns slots and subscribers to zero ({st})")


def main():
    port = int(sys.argv[1])
    limit = int(sys.argv[2])
    run_endpoint(port, limit, Channel, 1)
    run_endpoint(port, limit, Island, 2)
    check_topic_policy(port)
    check_limit_enforced(port, limit, Channel)
    check_limit_enforced(port, limit, Island)
    check_render_panic_on_fanout(port)
    if failures:
        print(f"{len(failures)} check(s) failed", flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
