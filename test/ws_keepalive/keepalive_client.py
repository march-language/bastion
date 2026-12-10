"""Client for test/test_ws_keepalive.sh (see there). Prints one PASS/FAIL line per check.

usage: keepalive_client.py PORT RULES_FILE

Against test/ws_panic/panic_server.march, started with
MARCH_WS_KEEPALIVE_IDLE=2 _INTERVAL=1 _COUNT=2:
  1. Record /stats. One channel client (/chan) joins "room:1" and one island
     client (/ws) mounts a server-mode island on "isl". Both endpoints' WsLimit
     counts and both topics' subscriber counts rise by one.
  2. `ss` shows a keepalive timer on the server's side of both sockets.
  3. iptables drops every packet between the server and the two client ports,
     both ways, so the clients vanish without a FIN or RST. Within 15 s the
     kernel gives up on them, the parked recv returns Close(1001), and the
     slot counts, subscriber counts and per-connection records are back to
     their values from step 1.
  4. The server still serves HTTP.

Each iptables rule is appended to RULES_FILE before it is inserted, so the
shell's trap can delete it however this script ends.
"""
import os, re, subprocess, sys, time

sys.dont_write_bytecode = True   # importing panic_client must not leave __pycache__ in test/

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ws_panic"))
import panic_client as pc  # noqa: E402  (protocol helpers: upgrade, stats, Channel, Island)

DEADLINE = 15.0
failures = []


def check(ok, msg):
    print(("PASS: " if ok else "FAIL: ") + msg, flush=True)
    if not ok:
        failures.append(msg)


def ss_line(port, cport):
    """The server side of the connection from client port cport, as `ss`
    prints it (state ESTABLISHED, local port = the server's), or None."""
    out = subprocess.run(
        ["ss", "-tnoH", "state", "established", f"( sport = :{port} and dport = :{cport} )"],
        capture_output=True, text=True).stdout.strip()
    return out or None


def parse_ss_time(t):
    # iproute2 print_ms_timer: "1min", "1min5sec", "59sec", "1.900ms", "500ms".
    m = re.fullmatch(r"(?:(\d+)min)?(?:(\d+)(?:sec|\.))?(?:(\d+)ms)?", t)
    if not m or not any(m.groups()):
        return None
    mins, secs, ms = (int(g) if g else 0 for g in m.groups())
    return mins * 60 + secs + ms / 1000.0


def keepalive_remaining(line):
    """Seconds left on the keepalive timer in an `ss -o` line, or None."""
    m = re.search(r"timer:\(keepalive,([^,]+),", line or "")
    return parse_ss_time(m.group(1)) if m else None


def ipt(op, chain, spec):
    return subprocess.run(["sudo", "-n", "iptables", "-w", op, chain] + spec.split(),
                          capture_output=True, text=True)


def vanish(rules_file, cports):
    """Drop everything between the server and each client port, both ways:
    client->server at INPUT (--sport), server->client at OUTPUT (--dport)."""
    specs = []
    for c in cports:
        specs += [("INPUT", f"-p tcp --sport {c} -j DROP"),
                  ("OUTPUT", f"-p tcp --dport {c} -j DROP")]
    with open(rules_file, "a") as f:   # recorded first: the shell's trap deletes them
        for chain, spec in specs:
            f.write(f"{chain} {spec}\n")
    for chain, spec in specs:
        r = ipt("-I", chain, spec)
        if r.returncode != 0:
            raise SystemExit(f"iptables -I {chain} {spec}: {r.stderr.strip()}")
    return specs


def unvanish(specs):
    for chain, spec in specs:
        while ipt("-C", chain, spec).returncode == 0:
            if ipt("-D", chain, spec).returncode != 0:
                break


def connect(port, ep, i):
    s, status = pc.upgrade(port, ep.path)
    if " 101 " not in status + " ":
        raise SystemExit(f"{ep.name}: upgrade not admitted ({status!r})")
    if not ep.subscribe(s, i):
        raise SystemExit(f"{ep.name}: did not subscribe")
    return s


def main():
    port, rules_file = int(sys.argv[1]), sys.argv[2]
    keys = ("isl_slots", "chan_slots", "isl_subs", "chan_subs", "keys")

    base = pc.stats(port)
    chan = connect(port, pc.Channel, 1)
    isl = connect(port, pc.Island, 2)
    raised = {"chan_slots": base["chan_slots"] + 1, "chan_subs": base["chan_subs"] + 1,
              "isl_slots": base["isl_slots"] + 1, "isl_subs": base["isl_subs"] + 1}
    st = pc.wait_stats(port, raised)
    check(all(st[k] == v for k, v in raised.items()),
          f"a channel and an island connection each hold one slot and one subscription (before {base}, after {st})")

    time.sleep(0.2)                    # the clients' ACKs of the last frames land
    cports = {"channel": chan.getsockname()[1], "island": isl.getsockname()[1]}
    for name, c in cports.items():
        line = ss_line(port, c)
        left = keepalive_remaining(line)
        check(left is not None and left <= 2.0,
              f"{name}: a keepalive timer of at most 2 s on the server's socket (ss: {line!r})")

    specs = vanish(rules_file, cports.values())
    t0 = time.time()
    try:
        want = {k: base[k] for k in keys}
        st = pc.wait_stats(port, want, timeout=DEADLINE)
        took = time.time() - t0
    finally:
        unvanish(specs)
    for k in keys:
        check(st[k] == base[k], f"{k} is back to {base[k]} within {DEADLINE:.0f} s of the peers vanishing "
                                f"(now {st[k]}; {took:.1f} s after the drop)")

    try:
        alive = pc.http_get(port, "/stats") != ""
    except Exception as e:  # noqa: BLE001
        alive = repr(e)
    check(alive is True, f"the server still serves HTTP after the dead peers ({alive})")

    for s in (chan, isl):
        s.close()
    if failures:
        print(f"{len(failures)} check(s) failed", flush=True)
        sys.exit(1)


if __name__ == "__main__":
    main()
