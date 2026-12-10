"""WebSocket scale load generator for island_bench.

Opens N island WebSockets (one server-mode island each, channel "bench"),
spread round-robin across one or more target ports, then times broadcasts
and prints ONE JSON object on stdout.

  python3 -I load.py --n 100000 --ports 9000,9001 [--host H] [--procs P]
                     [--pushes 3] [--server-pid PID] [--src-ips IP,IP]
                     [--src-base 2000] [--explicit-src|--no-explicit-src]
                     [--conc 256] [--platform NAME]
                     [--index-offset OFF --control-dir DIR]   (multi-host, see below)

  --procs P        run P client processes, each owning a contiguous slice of
                   the N connections (use ~1 per core on a client box). The
                   parent coordinates them so each broadcast is timed across
                   all slices.
  --explicit-src   bind each socket to a chosen source port, skipping ports
                   that are taken (retries only on EADDRINUSE/EADDRNOTAVAIL).
                   Default: on only for loopback with a single client IP
                   (macOS's ephemeral range is small). Off whenever --src-ips
                   is given or the target is remote: the kernel then picks
                   ephemeral ports. Source ports are allocated per (source
                   IP, server port) with SO_REUSEADDR, so each server port
                   adds a full range. Fails fast if a process's slice of the
                   source-port range cannot hold its share.
  --src-ips        local IPs to bind sockets to, round-robin (e.g. 16 client
                   source IPs on Linux to exceed ~64k conns per destination).
  --server-pid     local server pid: enables RSS sampling (macOS: ps rss peak;
                   Linux: VmHWM from /proc/<pid>/status). Omit for remote
                   servers (rss fields are then null).

Multi-host mode (used by bench/ws_scale/deploy; the harness coordinates several
client boxes through files in --control-dir instead of one parent process):
  --index-offset OFF  this box owns global connection indexes [OFF, OFF+n):
                      island ids and the round-robin port choice use the
                      global index, so shards of one run do not collide.
  --control-dir DIR   connect, then wait for external triggers. Files written
                      into DIR (atomically):
                        connected.json   once all sockets are opened/failed
                        ready.K          after go.K appears: every live socket
                                         is armed to receive push K
                        done.K.json      {t_done, dropped, alive} after push K
                                         has reached every live socket
                                         (t_done = wall-clock epoch seconds)
                        result.json      final JSON (also printed on stdout)
                        fail.json        on any error (result.json has `error`)
                      The coordinator creates go.1 .. go.PUSHES (in order),
                      waits for ready.K on every box, fires the broadcast
                      itself, then waits for done.K.json. No /push or /subs
                      request is made and no RSS is sampled by the client.

Timing fields:
  server_fanout_ms  time spent inside the server's push call (integer ms from
                    System.now_ms(); March v0.9.0 has no finer clock, so
                    resolution is 1 ms: us_per_conn is +/- 1000/subs us).
  all_received_ms   client side: from just before the /push HTTP request is
                    sent until the LAST client process has seen the frame on
                    every socket it still holds. Includes the request round
                    trip, so it is >= server_fanout_ms.
  subs              server's subscriber count; kb_per_conn and us_per_conn
                    divide by it (the *_client_ok variants divide by the
                    sockets this client believes are connected).
  receive_failures  sockets that dropped or timed out mid-run; they are
                    removed from later pushes. On failure the JSON carries an
                    "error" field and the exit code is 1.
"""
import argparse, asyncio, base64, errno, json, multiprocessing as mp, os, platform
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


def http_get(host, port, path, timeout=60):
    s = socket.create_connection((host, port), timeout=timeout)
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

    def close(self):
        if self.w is not None:
            try:
                self.w.close()
            except Exception:
                pass


class SrcPorts:
    """Explicit source port allocator per (source IP, destination port).

    A TCP connection is the 4-tuple, so one source (ip, port) can serve one
    connection to each destination port: keying per destination port lets
    loopback runs with several server ports go past ~63.5k connections per
    source IP. The sockets set SO_REUSEADDR (and SO_REUSEPORT off Linux) so
    the kernel lets them share a bound source port. In-use ports are skipped by the caller's retry."""
    def __init__(self, lo, hi):
        self.lo = lo
        self.next = {}
        self.hi = hi

    def take(self, ip, dport):
        p = self.next.get((ip, dport), self.lo)
        self.next[(ip, dport)] = p + 1
        return p


def bind_ips_for(a):
    if a.src_ips:
        return a.src_ips
    return ["127.0.0.1"] if a.explicit_src else []


def slice_need(a, lo, hi):
    """Explicit source ports one process needs for its busiest (source IP,
    destination port) pair, given its connection indices [lo, hi)."""
    ips = bind_ips_for(a) or ["-"]
    counts = {}
    for i in range(lo + a.index_offset, hi + a.index_offset):
        k = (ips[i % len(ips)], a.ports[i % len(a.ports)])
        counts[k] = counts.get(k, 0) + 1
    return max(counts.values(), default=0)


def slice_span(a):
    """Explicit source ports available to one process per source IP."""
    return (a.src_hi - a.src_base + 1) // a.procs


RETRY_ERRNOS = (errno.EADDRINUSE, errno.EADDRNOTAVAIL)


async def open_conn(c, sem, a, srcs, idx):
    async with sem:
        loop = asyncio.get_running_loop()
        ips = bind_ips_for(a)
        ip = ips[idx % len(ips)] if ips else None
        while True:
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                if a.explicit_src:
                    src = srcs.take(ip, c.port)
                    if src > srcs.hi:
                        raise RuntimeError("out of explicit source ports in this slice")
                    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    # macOS/BSD refuse a second bind of a source (ip, port)
                    # held by a connected socket unless SO_REUSEPORT is set
                    # too, whatever the Python version; Linux needs only
                    # SO_REUSEADDR (its SO_REUSEPORT means load balancing).
                    if sys.platform != "linux" and hasattr(socket, "SO_REUSEPORT"):
                        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                    s.bind((ip, src))
                elif ip:
                    s.bind((ip, 0))
                s.setblocking(False)
                await asyncio.wait_for(loop.sock_connect(s, (a.host, c.port)), a.connect_timeout)
                break
            except OSError as e:
                s.close()
                # Only "this source port is taken" is retried (next port);
                # refused/timeout/etc. are real failures.
                if not (a.explicit_src and e.errno in RETRY_ERRNOS):
                    raise
            except BaseException:
                s.close()
                raise
        try:
            c.r, c.w = await asyncio.open_connection(sock=s, limit=1 << 16)
        except BaseException:
            s.close()
            raise
        try:
            key = base64.b64encode(os.urandom(16)).decode()
            c.w.write((f"GET /ws HTTP/1.1\r\nHost: {a.host}:{c.port}\r\nOrigin: http://{a.host}:{c.port}\r\n"
                       f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                       f"Sec-WebSocket-Version: 13\r\n\r\n").encode())
            resp = await asyncio.wait_for(c.r.readuntil(b"\r\n\r\n"), a.connect_timeout)
            if b" 101 " not in resp.split(b"\r\n")[0]:
                raise RuntimeError("handshake rejected: " + repr(resp[:80]))
            c.w.write(frame(json.dumps({"island": f"B-{c.i}", "type": "init", "module": "Board",
                                        "payload": {"v": "0"}, "channel": "bench"})))
            _, body = await asyncio.wait_for(read_frame(c.r), a.connect_timeout)
            if not (b'"update"' in body or b'"render"' in body or b'"push"' in body):
                raise RuntimeError("unexpected init reply: " + repr(body[:100]))
        except BaseException:
            c.close()
            raise


async def worker_async(a, idx, lo, hi, pipe):
    span = slice_span(a)
    base = a.src_base + idx * span
    srcs = SrcPorts(base, base + span - 1)
    conns = [Conn(i, a.ports[i % len(a.ports)]) for i in range(lo + a.index_offset, hi + a.index_offset)]
    sem = asyncio.Semaphore(a.conc)
    t0 = time.time()
    res = await asyncio.gather(*(open_conn(c, sem, a, srcs, c.i) for c in conns), return_exceptions=True)
    open_s = time.time() - t0
    live = [c for c, r in zip(conns, res) if not isinstance(r, BaseException)]
    errs = [r for r in res if isinstance(r, BaseException)]
    pipe.send(("connected", len(live), len(errs), open_s, repr(errs[0])[:200] if errs else None))
    loop = asyncio.get_running_loop()
    try:
        while True:
            msg = await loop.run_in_executor(None, pipe.recv)
            if msg[0] == "quit":
                break
            pats = want_patterns(msg[1])

            async def recv_one(c):
                while True:
                    _, body = await read_frame(c.r)
                    if any(p in body for p in pats):
                        return

            tasks = [asyncio.ensure_future(recv_one(c)) for c in live]
            pipe.send(("ready",))
            # Wait for every task (no early abort on one failure); stragglers
            # are cancelled AND awaited so no task keeps reading a stream.
            await asyncio.wait(tasks, timeout=a.push_timeout) if tasks else None
            t_done = time.time()
            for t in tasks:
                if not t.done():
                    t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            survivors = []
            for c, t in zip(live, tasks):
                if t.cancelled() or t.exception() is not None:
                    c.close()
                else:
                    survivors.append(c)
            dropped = len(live) - len(survivors)
            live = survivors
            pipe.send(("done", t_done, dropped, len(live)))
    finally:
        for c in live:
            c.close()


def worker_main(a, idx, lo, hi, pipe):
    try:
        raise_nofile()
        asyncio.run(worker_async(a, idx, lo, hi, pipe))
    except BaseException as e:
        try:
            pipe.send(("error", repr(e)[:300]))
        except Exception:
            pass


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
    ap.add_argument("--connect-timeout", dest="connect_timeout", type=float, default=30.0)
    ap.add_argument("--push-timeout", dest="push_timeout", type=float, default=120.0,
                    help="seconds a push may take to reach every socket before stragglers count as dropped")
    ap.add_argument("--msg-timeout", dest="msg_timeout", type=float, default=900.0,
                    help="seconds the parent waits for a worker message / the /push reply")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--explicit-src", dest="explicit_src", action="store_true", default=None)
    g.add_argument("--no-explicit-src", dest="explicit_src", action="store_false")
    ap.add_argument("--platform", default=None)
    ap.add_argument("--index-offset", dest="index_offset", type=int, default=0,
                    help="global index of this box's first connection (multi-host runs)")
    ap.add_argument("--control-dir", dest="control_dir", default=None,
                    help="multi-host mode: coordinate with an external driver through files here")
    a = ap.parse_args()
    a.ports = [int(p) for p in a.ports.split(",") if p]
    a.src_ips = [x for x in a.src_ips.split(",") if x] if a.src_ips else None
    if a.host == "localhost":
        a.host = "127.0.0.1"
    if a.explicit_src is None:
        # Explicit source ports only for the single-IP loopback case.
        a.explicit_src = a.host.startswith("127.") and not a.src_ips
    return a


class RunError(Exception):
    pass


def recv_from(pp, proc, timeout, expect):
    """Receive one worker message with a timeout; fail clearly on a dead or silent worker."""
    deadline = time.time() + timeout
    while True:
        if pp.poll(1.0):
            m = pp.recv()
            if m[0] == "error":
                raise RunError("worker failed: " + m[1])
            if m[0] != expect:
                raise RunError(f"protocol error: wanted {expect}, got {m[0]}")
            return m
        if not proc.is_alive() and not pp.poll(0):
            raise RunError(f"worker exited unexpectedly (exitcode {proc.exitcode})")
        if time.time() > deadline:
            raise RunError(f"timed out after {timeout:.0f}s waiting for worker ({expect})")


def spawn_workers(a, N, per, out):
    ctx = mp.get_context("spawn")
    pipes, procs = [], []
    out["_procs"] = procs
    for i in range(a.procs):
        lo = i * per
        hi = N if i == a.procs - 1 else lo + per
        parent, child = ctx.Pipe()
        p = ctx.Process(target=worker_main, args=(a, i, lo, hi, child), daemon=True)
        p.start()
        pipes.append(parent)
        procs.append(p)
    return pipes, procs


def write_ctl(a, name, obj=None):
    """Atomically create control file `name` (JSON body if obj is given)."""
    path = os.path.join(a.control_dir, name)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        f.write(json.dumps(obj) if obj is not None else "")
    os.replace(tmp, path)


def wait_ctl(a, name):
    path = os.path.join(a.control_dir, name)
    deadline = time.time() + a.msg_timeout
    while not os.path.exists(path):
        if time.time() > deadline:
            raise RunError(f"timed out after {a.msg_timeout:.0f}s waiting for control file {name}")
        time.sleep(0.2)


def run_controlled(a, out, pipes, procs):
    """Multi-host mode: connect, then follow go.K / ready.K / done.K.json."""
    os.makedirs(a.control_dir, exist_ok=True)
    msgs = [recv_from(pp, p, a.msg_timeout, "connected") for pp, p in zip(pipes, procs)]
    ok = sum(m[1] for m in msgs)
    out["connected"] = ok
    out["connect_failures"] = sum(m[2] for m in msgs)
    out["open_s"] = round(max(m[3] for m in msgs), 2)
    first_err = next((m[4] for m in msgs if m[4]), None)
    if first_err:
        out["first_error"] = first_err
    write_ctl(a, "connected.json", {"connected": ok, "connect_failures": out["connect_failures"],
                                    "open_s": out["open_s"], "first_error": first_err})
    alive, details = ok, []
    for k in range(1, a.pushes + 1):
        wait_ctl(a, f"go.{k}")
        for pp in pipes:
            pp.send(("push", k))
        for pp, p in zip(pipes, procs):
            recv_from(pp, p, a.msg_timeout, "ready")
        write_ctl(a, f"ready.{k}")
        dones = [recv_from(pp, p, a.msg_timeout, "done") for pp, p in zip(pipes, procs)]
        alive = sum(d[3] for d in dones)
        d = {"t_done": max(x[1] for x in dones), "dropped": sum(x[2] for x in dones), "alive": alive}
        details.append(d)
        write_ctl(a, f"done.{k}.json", d)
    for pp in pipes:
        try:
            pp.send(("quit",))
        except Exception:
            pass
    out["receive_failures"] = ok - alive
    out["alive_at_end"] = alive
    out["push_detail"] = details


def run(a, out):
    N = a.n
    if a.procs < 1 or not a.ports:
        raise RunError("need --procs >= 1 and at least one port")
    per = N // a.procs
    if a.explicit_src:
        worst = max(slice_need(a, i * per, N if i == a.procs - 1 else (i + 1) * per)
                    for i in range(a.procs))
        have = slice_span(a)
        if worst > have:
            raise RunError(
                f"explicit source ports cannot fit: a process needs {worst} ports for one "
                f"(source IP, server port) pair but only {have} exist per process in "
                f"[{a.src_base},{a.src_hi}]. Use more --src-ips or server ports, "
                f"fewer --procs, or --no-explicit-src with real client IPs.")
    raise_nofile()
    rss0 = rss_kb(a.server_pid) if a.server_pid else None
    if a.server_pid:
        sampler = RssSampler(a.server_pid)
        out["_sampler"] = sampler
        sampler.start()
    pipes, procs = spawn_workers(a, N, per, out)
    if a.control_dir:
        return run_controlled(a, out, pipes, procs)

    msgs = [recv_from(pp, p, a.msg_timeout, "connected") for pp, p in zip(pipes, procs)]
    ok = sum(m[1] for m in msgs)
    out["connected"] = ok
    out["connect_failures"] = sum(m[2] for m in msgs)
    out["open_s"] = round(max(m[3] for m in msgs), 2)
    first_err = next((m[4] for m in msgs if m[4]), None)
    if first_err:
        out["first_error"] = first_err
    time.sleep(1.0)
    rss1 = rss_kb(a.server_pid) if a.server_pid else None
    # topic "bench" is process-wide, so any one port reports every subscriber
    subs = int(http_get(a.host, a.ports[0], "/subs"))
    out["subs"] = subs
    out["rss_idle_kb"], out["rss_conn_kb"] = rss0, rss1
    if rss0 is not None:
        out["kb_per_conn"] = round((rss1 - rss0) / subs, 1) if subs else None
        out["kb_per_conn_client_ok"] = round((rss1 - rss0) / ok, 1) if ok else None
    results = []
    alive = ok
    for k in range(1, a.pushes + 1):
        for pp in pipes:
            pp.send(("push", k))
        for pp, p in zip(pipes, procs):
            recv_from(pp, p, a.msg_timeout, "ready")
        t1 = time.time()  # zero point: just before the /push HTTP request is sent
        server_ms = int(http_get(a.host, a.ports[0], f"/push?{k}", a.msg_timeout))
        dones = [recv_from(pp, p, a.msg_timeout, "done") for pp, p in zip(pipes, procs)]
        all_ms = max(0.0, (max(d[1] for d in dones) - t1) * 1000)
        dropped = sum(d[2] for d in dones)
        alive = sum(d[3] for d in dones)
        results.append({"server_fanout_ms": server_ms, "all_received_ms": round(all_ms),
                        "us_per_conn": round(server_ms * 1000 / subs, 2) if subs else None,
                        "dropped": dropped})
        out["push_detail"] = results
    for pp in pipes:
        try:
            pp.send(("quit",))
        except Exception:
            pass
    out["receive_failures"] = ok - alive
    out["alive_at_end"] = alive

    def med(key):
        v = sorted(r[key] for r in results if r[key] is not None)
        return v[len(v) // 2] if v else None

    out["server_fanout_ms"] = med("server_fanout_ms")
    out["all_received_ms"] = med("all_received_ms")
    out["us_per_conn"] = med("us_per_conn")
    out["us_per_conn_client_ok"] = round(out["server_fanout_ms"] * 1000 / ok, 2) if ok and out["server_fanout_ms"] is not None else None


def main():
    a = parse()
    out = {
        "n": a.n, "ports": a.ports, "pushes": a.pushes,
        "connect_failures": None, "receive_failures": None,
        "kb_per_conn": None, "server_fanout_ms": None, "all_received_ms": None, "us_per_conn": None,
        "server_rss_peak_kb": None,
        "platform": a.platform or f"{platform.system().lower()}-{platform.machine()}",
        "procs": a.procs, "explicit_src": a.explicit_src,
        "server_fanout_resolution_ms": 1,
    }
    rc = 0
    try:
        run(a, out)
    except BaseException as e:  # always emit JSON
        out["error"] = f"{type(e).__name__}: {e}"[:400]
        rc = 1
    finally:
        sampler = out.pop("_sampler", None)
        procs = out.pop("_procs", [])
        if sampler is not None:
            sampler.stop.set()
            try:
                out["server_rss_peak_kb"] = hwm_kb(a.server_pid) or max(sampler.peak, rss_kb(a.server_pid))
            except Exception:
                out["server_rss_peak_kb"] = sampler.peak or None
        for p in procs:
            p.join(timeout=5)
            if p.is_alive():
                p.terminate()
    print(json.dumps(out))
    if a.control_dir:
        try:
            os.makedirs(a.control_dir, exist_ok=True)
            if rc:
                write_ctl(a, "fail.json", {"error": out.get("error")})
            write_ctl(a, "result.json", out)
        except OSError:
            pass
    sys.exit(rc)


if __name__ == "__main__":
    main()
