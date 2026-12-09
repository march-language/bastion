"""teardown_hold.py N PORTS READYFILE -- open N island sockets on topic "bench"
(explicit source ports, round-robin over PORTS), write the count to READYFILE,
and hold them.  On SIGTERM reset every socket at once (SO_LINGER 0 + abort,
i.e. a TCP RST), so the server sees all N peers vanish in one burst, then exit.

Env: CLOSE_BATCH (sockets reset per step, default all), CLOSE_GAP (s between
steps, default 0), FIN_WAIT (s to linger before exiting, default 1).

A plain kill of the client (or a graceful FIN) does not give a burst on macOS
loopback: the kernel delivers the closes over ~20 s and a few thousand never
arrive (the server's socket stays ESTABLISHED), see teardown.sh."""
import asyncio, base64, json, os, resource, signal, socket, struct, sys

def frame(text):
    p = text.encode(); mask = os.urandom(4); n = len(p)
    hdr = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n))
    return hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(p))

async def read_frame(r):
    h = await r.readexactly(2); n = h[1] & 0x7F
    if n == 126: n = struct.unpack(">H", await r.readexactly(2))[0]
    elif n == 127: n = struct.unpack(">Q", await r.readexactly(8))[0]
    return await r.readexactly(n)

src = [2000]
async def one(i, port, sem, conns):
    async with sem:
        loop = asyncio.get_running_loop()
        while True:
            s = socket.socket(); s.setblocking(False)
            try:
                port_src = src[0]; src[0] += 1
                s.bind(("127.0.0.1", port_src))
                await loop.sock_connect(s, ("127.0.0.1", port)); break
            except OSError as e:
                s.close()
                if e.errno not in (48, 49, 98, 99): raise
        r, w = await asyncio.open_connection(sock=s)
        key = base64.b64encode(os.urandom(16)).decode()
        w.write((f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://127.0.0.1:{port}\r\nUpgrade: websocket\r\n"
                 f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        await r.readuntil(b"\r\n\r\n")
        w.write(frame(json.dumps({"island": f"H-{i}", "type": "init", "module": "Board", "payload": {"v": "0"}, "channel": "bench"})))
        await read_frame(r)
        conns.append((r, w))

async def main():
    n = int(sys.argv[1]); ports = [int(p) for p in sys.argv[2].split(",")]
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    resource.setrlimit(resource.RLIMIT_NOFILE, (min(hard, 200000), hard))
    sem = asyncio.Semaphore(256); conns = []
    res = await asyncio.gather(*(one(i, ports[i % len(ports)], sem, conns) for i in range(n)), return_exceptions=True)
    errs = [r for r in res if isinstance(r, BaseException)]
    print(f"connected {len(conns)} errors {len(errs)} {repr(errs[0])[:120] if errs else ''}", flush=True)
    open(sys.argv[3], "w").write(str(len(conns)))
    stop = asyncio.Event()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop.set)
    await stop.wait()
    batch = int(os.environ.get("CLOSE_BATCH", "0")) or len(conns) or 1
    for k in range(0, len(conns), batch):
        for r, w in conns[k:k+batch]:
            try:
                sock = w.get_extra_info("socket")
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
                w.transport.abort()
            except Exception:
                pass
        await asyncio.sleep(float(os.environ.get("CLOSE_GAP", "0")))
    await asyncio.sleep(float(os.environ.get("FIN_WAIT", "1")))

asyncio.run(main())
