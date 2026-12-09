"""Client for test/test_ws_slow_peer.sh (see there). Prints one PASS/FAIL line per check.

usage: slow_peer_client.py MODE PORT
  MODE drain  server started with a long WS_CHECK_MS: the slow peer stops
              reading, then drains and must find Close(1013, "send queue full").
  MODE timer  server started with WS_CHECK_MS=1000: the slow peer never reads
              and the server must drop its subscription within a few seconds.
In both modes every reader must receive every push in order, in lockstep with
the pushes, while the slow peer sits on a full queue.
"""
import asyncio, base64, os, re, socket, struct, sys, time

R = 10            # readers
K = 320           # pushes
PAD = 32 * 1024   # filler bytes per push (the frame carries it about twice)
SEQ = re.compile(rb'\\?"v\\?":\\?"(\d+)\\?"')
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


async def read_frame(r):
    h = await r.readexactly(2)
    n = h[1] & 0x7F
    if n == 126:
        n = struct.unpack(">H", await r.readexactly(2))[0]
    elif n == 127:
        n = struct.unpack(">Q", await r.readexactly(8))[0]
    return h[0] & 0x0F, await r.readexactly(n)


def http_get(port, path):
    s = socket.create_connection(("127.0.0.1", port), timeout=30)
    s.sendall(f"GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n".encode())
    data = b""
    while chunk := s.recv(65536):
        data += chunk
    s.close()
    return data.split(b"\r\n\r\n", 1)[1].decode()


async def connect(port, i, small_rcvbuf):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if small_rcvbuf:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
    s.setblocking(False)
    await asyncio.get_running_loop().sock_connect(s, ("127.0.0.1", port))
    r, w = await asyncio.open_connection(sock=s, limit=1 << 22)
    key = base64.b64encode(os.urandom(16)).decode()
    w.write((f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\n"
             f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
             f"Sec-WebSocket-Version: 13\r\n\r\n").encode())
    resp = await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 10)
    assert b" 101 " in resp.split(b"\r\n")[0], resp[:80]
    msg = ('{"island":"S-%d","type":"init","module":"Board","payload":{"v":"0"},"channel":"slow"}' % i).encode()
    w.write(frame(1, msg))
    await asyncio.wait_for(read_frame(r), 10)          # the init reply
    return r, w


async def reader(idx, r, last, order_errors):
    try:
        while True:
            op, body = await read_frame(r)
            if op != 1:
                continue
            m = SEQ.search(body)
            if not m:
                continue
            k = int(m.group(1))
            if k == 0:
                continue
            if k != last[idx] + 1:
                order_errors.append((idx, last[idx], k))
            last[idx] = k
    except (asyncio.IncompleteReadError, ConnectionError):
        return


async def main(mode, port):
    loop = asyncio.get_running_loop()
    readers = []
    slow = None
    for i in range(R + 1):
        if i == R // 2:
            slow = await connect(port, i, True)     # in the middle of the slot order
        else:
            readers.append(await connect(port, i, False))
    subs0 = int(await loop.run_in_executor(None, http_get, port, "/subs"))
    check(subs0 == R + 1, f"{R + 1} sockets subscribed (server says {subs0})")

    last = [0] * R
    order_errors = []
    tasks = [asyncio.ensure_future(reader(i, rw[0], last, order_errors)) for i, rw in enumerate(readers)]
    push_ms, lag_fail = [], None
    t_evicted = None
    for k in range(1, K + 1):
        try:
            ms = int(await loop.run_in_executor(None, http_get, port, f"/push?{k}-{PAD}"))
        except OSError as e:
            check(False, f"push {k} returned within 30 s ({e!r}: the broadcast is parked on the slow peer)")
            return 1
        push_ms.append(ms)
        deadline = time.time() + 10
        while min(last) < k and time.time() < deadline:
            await asyncio.sleep(0.002)
        if min(last) < k:
            lag_fail = (k, [i for i in range(R) if last[i] < k])
            break
    t_pushed = time.time()
    check(lag_fail is None, f"every reader got each of {K} pushes before the next one (first miss: {lag_fail})")
    check(not order_errors, f"readers saw pushes in order (errors: {order_errors[:3]})")
    print(f"INFO: push fan-out ms max {max(push_ms)} median {sorted(push_ms)[len(push_ms) // 2]}", flush=True)
    check(max(push_ms) < 5000, "no push waited on the slow peer (max fan-out < 5000 ms)")

    r, w = slow
    if mode == "drain":
        got, close = [], None
        try:
            while True:
                op, body = await asyncio.wait_for(read_frame(r), 20)
                if op == 8:
                    code = struct.unpack(">H", body[:2])[0] if len(body) >= 2 else None
                    close = (code, body[2:].decode(errors="replace"))
                    break
                m = SEQ.search(body)
                if op == 1 and m and int(m.group(1)) > 0:
                    got.append(int(m.group(1)))
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, ConnectionError) as e:
            close = ("no close frame", repr(e))
        print(f"INFO: slow peer drained {len(got)} pushes, then {close}", flush=True)
        check(got == list(range(1, len(got) + 1)) and 0 < len(got) < K,
              f"slow peer's queue was refused part-way: got pushes 1..{len(got)} of {K}, in order")
        check(close == (1013, "send queue full"), f"slow peer closed with 1013 \"send queue full\" (got {close})")
        w.write(frame(8, struct.pack(">H", 1000)))
        try:
            await w.drain()
            rest = await asyncio.wait_for(r.read(), 10)
            check(rest == b"", "server closed the TCP connection after the Close handshake")
        except (asyncio.TimeoutError, ConnectionError) as e:
            check(isinstance(e, ConnectionError), f"server closed the TCP connection ({e!r})")
    else:
        dropped_at = None
        while time.time() < t_pushed + 15:
            subs = int(await loop.run_in_executor(None, http_get, port, "/subs"))
            if subs == R:
                dropped_at = time.time() - t_pushed
                break
            await asyncio.sleep(0.1)
        print(f"INFO: slow peer's subscription dropped {dropped_at} s after the last push", flush=True)
        check(dropped_at is not None and dropped_at < 5,
              "server evicted the never-reading peer within 5 s (check interval 1 s)")
        # Draining now must end in EOF: the connection is gone server-side.
        ended = False
        try:
            while True:
                chunk = await asyncio.wait_for(r.read(1 << 20), 10)
                if chunk == b"":
                    ended = True
                    break
        except ConnectionError:
            ended = True
        except asyncio.TimeoutError:
            pass
        check(ended, "the evicted peer's stream ends (EOF or reset) once read")

    subs1 = int(await loop.run_in_executor(None, http_get, port, "/subs"))
    deadline = time.time() + 5
    while subs1 != R and time.time() < deadline:
        await asyncio.sleep(0.1)
        subs1 = int(await loop.run_in_executor(None, http_get, port, "/subs"))
    check(subs1 == R, f"only the {R} readers stay subscribed (server says {subs1})")
    for t in tasks:
        t.cancel()
    for _, w2 in readers:
        w2.close()
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1], int(sys.argv[2]))))
