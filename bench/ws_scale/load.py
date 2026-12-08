"""WebSocket scale load generator for island_bench.

Opens N island WebSockets (one server-mode island each, channel "bench"),
spread round-robin across one or more target ports, then times broadcasts
and prints ONE JSON object on stdout.

  python3 -I load.py --n 100000 --ports 9000,9001 [--host H] [--procs P]
                     [--pushes 3] [--server-pid PID] [--src-ips IP,IP]
                     [--src-base 2000] [--explicit-src|--no-explicit-src]
                     [--conc 256] [--platform NAME]

  --procs P        run P client processes, each owning a contiguous slice of
                   the N connections (use ~1 per core on a client box). The
                   parent coordinates them so each broadcast is timed across
                   all slices.
  --explicit-src   bind each socket to a chosen source port, skipping ports
                   that are in use (needed on loopback, where the kernel's
                   ephemeral range is small on macOS). Default: on when the
                   host is loopback, off otherwise (plain ephemeral ports).
  --src-ips        local IPs to bind sockets to, round-robin (e.g. 16 client
                   source IPs on Linux to exceed ~64k conns per destination).
  --server-pid     local server pid: enables RSS sampling (macOS: ps rss peak;
                   Linux: VmHWM from /proc/<pid>/status). Omit for remote
                   servers (rss fields are then null).
"""
import argparse, asyncio, base64, json, multiprocessing as mp, os, platform
import socket, struct, subprocess, sys, threading, time


def frame(text):
    p = text.encode()
    mask = os.urandom(4)
    n = len(p)
    hdr = bytes([0x81]) + (bytes([0x80 | n]) if n < 126 else bytes([0x80 | 126]) + struct.pack(">H", n))
    return hdr + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(p))


async def read_frame(r):
    h = await r.readexactly(2)
    n = h[1] & 0x7F
    if n == 126:
        n = struct.unpack(">H", await r.readexactly(2))[0]
    elif n == 127:
        n = struct.unpack(">Q", await r.readexactly(8))[0]
    return h[0] & 0x0F, await r.readexactly(n)


def raise_nofile():
    try:
        import resource
        soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
        for want in (hard, 1048576, 262144, 65536, 10240):
            if want == resource.RLIM_INFINITY:
                continue
            try:
                resource.setrlimit(resource.RLIMIT_NOFILE, (min(want, hard) if hard != resource.RLIM_INFINITY else want, hard))
                return
            except (ValueError, OSError):
                continue
    except ImportError:
        pass


def http_get(host, port, path):
    s = socket.create_connection((host, port), timeout=60)
    s.sendall(f"GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n".encode())
    data = b""
    while chunk := s.recv(65536):
        data += chunk
    s.close()
    return data.split(b"\r\n\r\n", 1)[1].decode()


def want_patterns(k):
    # push frames carry state as an escaped JSON string; older builds send it raw
    return (f'"v":"{k}"'.encode(), f'\\"v\\":\\"{k}\\"'.encode())


class Conn:
    def __init__(self, i, port):
        self.i, self.port = i, port
        self.r = self.w = None


class SrcPorts:
    """Per-source-IP explicit source port allocator (skips in-use ports)."""
    def __init__(self, ips, lo, hi):
        self.ips = ips
        self.next = {ip: lo for ip in ips}
        self.hi = hi

    def take(self, ip):
        p = self.next[ip]
        self.next[ip] = p + 1
        return p


async def open_conn(c, sem, a, srcs, nconn_idx):
    async with sem:
        loop = asyncio.get_running_loop()
        ips = a.src_ips
        ip = ips[nconn_idx % len(ips)] if ips else None
        while True:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                if a.explicit_src:
                    src = srcs.take(ip or "0.0.0.0")
                    if src > srcs.hi:
                        s.close()
                        raise RuntimeError("out of source ports")
                    s.bind((ip or "0.0.0.0", src))
                elif ip:
                    s.bind((ip, 0))
                s.setblocking(False)
                await loop.sock_connect(s, (a.host, c.port))
                break
            except OSError:
                s.close()
                if not a.explicit_src:
                    raise  # ephemeral port: a failure is a real failure
        c.r, c.w = await asyncio.open_connection(sock=s, limit=1 << 16)
        key = base64.b64encode(os.urandom(16)).decode()
        c.w.write((f"GET /ws HTTP/1.1\r\nHost: {a.host}:{c.port}\r\nOrigin: http://{a.host}:{c.port}\r\n"
                   f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                   f"Sec-WebSocket-Version: 13\r\n\r\n").encode())
        resp = await c.r.readuntil(b"\r\n\r\n")
        assert b" 101 " in resp.split(b"\r\n")[0], resp[:80]
        c.w.write(frame(json.dumps({"island": f"B-{c.i}", "type": "init", "module": "Board",
                                    "payload": {"v": "0"}, "channel": "bench"})))
        _, body = await read_frame(c.r)
        assert b'"update"' in body or b'"render"' in body or b'"push"' in body, body[:100]


async def worker_async(a, idx, lo, hi, pipe):
    ports = a.ports
    span = (a.src_hi - a.src_base) // a.procs
    srcs = SrcPorts(a.src_ips or ["0.0.0.0"], a.src_base + idx * span, a.src_base + (idx + 1) * span - 1)
    if a.src_ips is None and a.explicit_src and a.host.startswith("127."):
        srcs = SrcPorts(["127.0.0.1"], a.src_base + idx * span, a.src_base + (idx + 1) * span - 1)
        a.src_ips = ["127.0.0.1"]
    conns = [Conn(i, ports[i % len(ports)]) for i in range(lo, hi)]
    sem = asyncio.Semaphore(a.conc)
    t0 = time.time()
    res = await asyncio.gather(*(open_conn(c, sem, a, srcs, c.i) for c in conns), return_exceptions=True)
    open_s = time.time() - t0
    live = [c for c, r in zip(conns, res) if not isinstance(r, BaseException)]
    errs = [r for r in res if isinstance(r, BaseException)]
    pipe.send(("connected", len(live), len(errs), open_s, repr(errs[0])[:200] if errs else None))
    loop = asyncio.get_running_loop()
    while True:
        msg = await loop.run_in_executor(None, pipe.recv)
        if msg[0] == "quit":
            break
        k = msg[1]
        pats = want_patterns(k)

        async def recv_one(c):
            while True:
                _, body = await read_frame(c.r)
                if any(p in body for p in pats):
                    return

        tasks = [asyncio.ensure_future(recv_one(c)) for c in live]
        pipe.send(("ready",))
        done = 0
        try:
            await asyncio.gather(*tasks)
        except Exception:
            done = 1
        pipe.send(("done", time.time(), done))
    for c in live:
        c.w.close()


def worker_main(a, idx, lo, hi, pipe):
    raise_nofile()
    asyncio.run(worker_async(a, idx, lo, hi, pipe))


def rss_kb(pid):
    if sys.platform.startswith("linux"):
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1])
    return int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)]).strip())


def hwm_kb(pid):
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                if line.startswith("VmHWM:"):
                    return int(line.split()[1])
    except OSError:
        pass
    return None


class RssSampler(threading.Thread):
    def __init__(self, pid):
        super().__init__(daemon=True)
        self.pid, self.peak, self.stop = pid, 0, threading.Event()

    def run(self):
        while not self.stop.is_set():
            try:
                self.peak = max(self.peak, rss_kb(self.pid))
            except Exception:
                pass
            self.stop.wait(0.25)


def parse():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--n", type=int, required=True)
    ap.add_argument("--ports", required=True)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--pushes", type=int, default=3)
    ap.add_argument("--procs", type=int, default=1)
    ap.add_argument("--conc", type=int, default=int(os.environ.get("CONC", "256")),
                    help="connect concurrency per process")
    ap.add_argument("--server-pid", type=int, default=int(os.environ.get("SERVER_PID", "0")) or None)
    ap.add_argument("--src-ips", default=None)
    ap.add_argument("--src-base", type=int, default=int(os.environ.get("SRC", "2000")))
    ap.add_argument("--src-hi", type=int, default=65535)
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--explicit-src", dest="explicit_src", action="store_true", default=None)
    g.add_argument("--no-explicit-src", dest="explicit_src", action="store_false")
    ap.add_argument("--platform", default=None)
    a = ap.parse_args()
    a.ports = [int(p) for p in a.ports.split(",") if p]
    a.src_ips = [x for x in a.src_ips.split(",") if x] if a.src_ips else None
    if a.explicit_src is None:
        a.explicit_src = a.host.startswith("127.") or a.host == "localhost"
    if a.host == "localhost":
        a.host = "127.0.0.1"
    return a


def main():
    a = parse()
    raise_nofile()
    N = a.n
    rss0 = rss_kb(a.server_pid) if a.server_pid else None
    sampler = None
    if a.server_pid:
        sampler = RssSampler(a.server_pid)
        sampler.start()
    ctx = mp.get_context("spawn")
    per = N // a.procs
    pipes, procs = [], []
    for i in range(a.procs):
        lo = i * per
        hi = N if i == a.procs - 1 else lo + per
        parent, child = ctx.Pipe()
        p = ctx.Process(target=worker_main, args=(a, i, lo, hi, child))
        p.start()
        pipes.append(parent)
        procs.append(p)

    msgs = [pp.recv() for pp in pipes]
    ok = sum(m[1] for m in msgs)
    failed = sum(m[2] for m in msgs)
    open_s = max(m[3] for m in msgs)
    first_err = next((m[4] for m in msgs if m[4]), None)
    time.sleep(1.0)
    rss1 = rss_kb(a.server_pid) if a.server_pid else None
    # topic "bench" is process-wide, so any one port reports every subscriber
    subs = int(http_get(a.host, a.ports[0], "/subs"))
    results = []
    for k in range(1, a.pushes + 1):
        for pp in pipes:
            pp.send(("push", k))
        for pp in pipes:
            assert pp.recv()[0] == "ready"
        t1 = time.time()
        server_ms = int(http_get(a.host, a.ports[0], f"/push?{k}"))
        dones = [pp.recv() for pp in pipes]
        all_ms = (max(d[1] for d in dones) - t1) * 1000
        results.append({"server_fanout_ms": server_ms, "all_received_ms": round(all_ms),
                        "us_per_conn": round(server_ms * 1000 / max(ok, 1), 2),
                        "worker_errors": sum(d[2] for d in dones)})
    for pp in pipes:
        pp.send(("quit",))
    for p in procs:
        p.join(timeout=30)

    peak = None
    if a.server_pid:
        sampler.stop.set()
        peak = hwm_kb(a.server_pid) or max(sampler.peak, rss_kb(a.server_pid))

    def med(key):
        v = sorted(r[key] for r in results)
        return v[len(v) // 2] if v else None

    out = {
        "n": N,
        "ports": a.ports,
        "pushes": a.pushes,
        "connect_failures": failed,
        "connected": ok,
        "subs": subs,
        "kb_per_conn": round((rss1 - rss0) / max(ok, 1), 1) if rss0 is not None else None,
        "server_fanout_ms": med("server_fanout_ms"),
        "all_received_ms": med("all_received_ms"),
        "us_per_conn": med("us_per_conn"),
        "server_rss_peak_kb": peak,
        "platform": a.platform or f"{platform.system().lower()}-{platform.machine()}",
        "open_s": round(open_s, 2),
        "procs": a.procs,
        "rss_idle_kb": rss0,
        "rss_conn_kb": rss1,
        "push_detail": results,
    }
    if first_err:
        out["first_error"] = first_err
    print(json.dumps(out))


if __name__ == "__main__":
    main()
