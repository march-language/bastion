"""Tiny driver for multi-host runs: fire one broadcast or read the subscriber count.

  python3 -I push.py --host H --port P --subs
      -> {"subs": N}
  python3 -I push.py --host H --port P --seq K
      -> {"seq": K, "t1": <epoch s just before the request>, "server_fanout_ms": ms}

`t1` is the zero point for all_received_ms in a multi-host run (the clients
report wall-clock `t_done`; all hosts should be chrony-synced). Always prints
one JSON object; on failure it carries "error" and the exit code is 1.
"""
import argparse, json, socket, sys, time


def http_get(host, port, path, timeout):
    s = socket.create_connection((host, port), timeout=timeout)
    try:
        s.sendall(f"GET {path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n".encode())
        data = b""
        while chunk := s.recv(65536):
            data += chunk
    finally:
        s.close()
    return data.split(b"\r\n\r\n", 1)[1].decode()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--timeout", type=float, default=600.0)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--subs", action="store_true")
    g.add_argument("--seq", type=int)
    a = ap.parse_args()
    out = {}
    try:
        if a.subs:
            out["subs"] = int(http_get(a.host, a.port, "/subs", a.timeout))
        else:
            out["seq"] = a.seq
            out["t1"] = time.time()
            out["server_fanout_ms"] = int(http_get(a.host, a.port, f"/push?{a.seq}", a.timeout))
    except Exception as e:  # always emit JSON
        out["error"] = f"{type(e).__name__}: {e}"[:300]
        print(json.dumps(out))
        sys.exit(1)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
