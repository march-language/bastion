"""Fold one multi-host step into a single result JSON (same keys as load.py).

  python3 -I aggregate.py BUNDLE.json OUT.json

BUNDLE.json is written by bench.yml and holds:
  meta      n, step, droplet sizes, march_ref/sha, bastion_commit, kernel, ports
  server    rss_idle_kb, rss_conn_kb, hwm_kb, subs, subs_expected, pushes: [{seq, t1, server_fanout_ms}]
  clients   {host: {n, offset, connected: {...connected.json}, dones: [{t_done, dropped, alive}],
                    result: {...result.json}}}

Exit code: 0 ok, 2 result written but flagged with "error", 1 crash.

Rules: counts are summed over clients; all_received_ms for push K is
max(client t_done) - server t1 (wall clocks, chrony-synced, so a few ms of skew
is possible; negatives are clamped to 0); server metrics come from the server
host; timing keys are medians over the pushes, like load.py.
"""
import json, sys


NUMERIC = {"n", "offset", "step", "rss_idle_kb", "rss_conn_kb", "hwm_kb", "subs", "subs_expected",
           "t1", "server_fanout_ms", "t_done", "dropped", "alive", "connected", "connect_failures",
           "open_s", "client_count"}


def fix(obj):
    """Ansible renders nested template values as strings; turn the numeric fields back."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k in NUMERIC and isinstance(v, str):
                try:
                    v = float(v) if any(c in v for c in ".eE") else int(v)
                except ValueError:
                    v = None
            out[k] = fix(v)
        return out
    if isinstance(obj, list):
        return [fix(x) for x in obj]
    return obj


def med(vals):
    v = sorted(x for x in vals if x is not None)
    return v[len(v) // 2] if v else None


def main():
    bundle = fix(json.load(open(sys.argv[1])))
    meta, srv, clients = bundle["meta"], bundle["server"], bundle["clients"]
    errors = []
    connected = sum(c["connected"]["connected"] for c in clients.values())
    connect_failures = sum(c["connected"]["connect_failures"] for c in clients.values())
    subs = srv.get("subs")
    detail = []
    for k, push in enumerate(srv.get("pushes", [])):
        dones = [c["dones"][k] for c in clients.values() if k < len(c["dones"])]
        if len(dones) != len(clients):
            errors.append(f"push {k + 1}: only {len(dones)} of {len(clients)} clients reported")
        t_end = max((d["t_done"] for d in dones), default=push["t1"])
        fan = push["server_fanout_ms"]
        detail.append({
            "server_fanout_ms": fan,
            "all_received_ms": max(0, round((t_end - push["t1"]) * 1000)),
            "us_per_conn": round(fan * 1000 / subs, 2) if subs else None,
            "dropped": sum(d["dropped"] for d in dones),
        })
    alive = sum(c["dones"][-1]["alive"] for c in clients.values() if c["dones"])
    if subs is not None and subs < srv.get("subs_expected", 0):
        errors.append(f"server saw {subs} subscribers, clients connected {srv['subs_expected']}")
    idle, conn = srv.get("rss_idle_kb"), srv.get("rss_conn_kb")
    out = {
        "n": meta["n"],
        "ports": meta["ports"],
        "pushes": len(detail),
        "connect_failures": connect_failures,
        "receive_failures": connected - alive,
        "kb_per_conn": round((conn - idle) / subs, 1) if subs and idle is not None and conn is not None else None,
        "server_fanout_ms": med(d["server_fanout_ms"] for d in detail),
        "all_received_ms": med(d["all_received_ms"] for d in detail),
        "us_per_conn": med(d["us_per_conn"] for d in detail),
        "server_rss_peak_kb": srv.get("hwm_kb"),
        "platform": "linux-x86_64",
        "connected": connected,
        "subs": subs,
        "alive_at_end": alive,
        "kb_per_conn_client_ok": round((conn - idle) / connected, 1) if connected and idle is not None and conn is not None else None,
        "server_fanout_resolution_ms": 1,
        "droplet_sizes": meta["droplet_sizes"],
        "march_ref": meta["march_ref"],
        "march_sha": meta["march_sha"],
        "bastion_commit": meta["bastion_commit"],
        "bastion_dirty": meta["bastion_dirty"],
        "kernel": meta["kernel"],
        "step": meta["step"],
        "clock_offset_s": meta.get("clock_offset_s"),
        "clients": {h: {"n": c["n"], "offset": c["offset"], "connected": c["connected"]["connected"],
                        "open_s": c["connected"]["open_s"]} for h, c in clients.items()},
        "push_detail": detail,
    }
    if errors:
        out["error"] = "; ".join(errors)[:400]
    json.dump(out, open(sys.argv[2], "w"), indent=2)
    print(json.dumps(out))
    sys.exit(2 if errors else 0)


if __name__ == "__main__":
    main()
