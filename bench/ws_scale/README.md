# WebSocket scale benchmark

Measures what N idle island WebSockets cost a Bastion server and how long one
broadcast takes to reach all of them.

- `island_bench.march`: server. A server-mode `Board` island on topic `bench`.
  `GET /push?<seq>` broadcasts once and returns the in-server fan-out time in
  ms; `GET /subs` returns the subscriber count.
- `load.py`: client. Opens N sockets across one or more ports, times
  broadcasts, prints one JSON object.
- `build.sh`, `run.sh`: build and drive them.

## Quick start (macOS or Linux, loopback)

```bash
./build.sh                      # -> ./island_bench  (toolchain v0.9.0)
./run.sh ./island_bench 8000    # JSON on stdout, copy in results/8000.json
PROCS=4 ./run.sh ./island_bench 20000 9901,9902   # 4 client procs, 2 server ports
```

`build.sh` env: `TOOLCHAIN` (default `v0.9.0`), `MARCH_BIN`, `DEPOT_LIB`
(default: newest semver dir under `~/.march/cas/deps/depot/`).

`run.sh BIN N [PORTS]` env: `PROCS`, `PUSHES` (default 3), `SRC` (first
explicit source port), `SRC_IPS`, `HOST` (non-loopback: do not start a server,
only drive load at it), `OUT`. Extra args go to `load.py`.

### Multi-port

`island_bench` serves the same app on every port in `PORTS=9000,9001,...`
(or `PORT=n`), one `HttpServer` per port, each in its own task in one process.
They share the island registry and the `bench` topic, so one `/push` reaches
sockets on all ports. `load.py --ports` spreads connections round-robin across
the ports. This is what lets a single client IP exceed ~64k connections: the
limit is per (source IP, destination IP, destination port).

### Result JSON

`n`, `ports`, `pushes` (count), `connect_failures`, `kb_per_conn`
(server RSS growth / connected sockets), `server_fanout_ms`, `all_received_ms`,
`us_per_conn` (medians over the pushes), `server_rss_peak_kb` (Linux: `VmHWM`
from `/proc/<pid>/status`; macOS: peak of 250 ms `ps -o rss` samples),
`platform`, plus `connected`, `subs`, `open_s`, `procs` and `push_detail`.
RSS fields are `null` when the server is remote (no `--server-pid`).

### Notes and limits

- macOS: every WebSocket is an OS thread in the March runtime today, which caps
  a process at roughly 9,187 sockets. 20k-100k needs the runtime change
  (Task A1). Expect ~130-220 KB per connection there until then.
- Loopback: `load.py` binds explicit source ports (`--src-base`, skipping
  in-use ones), split among `--procs`. Remote targets use plain ephemeral ports.
- `--procs P` gives each process a contiguous slice of N; the parent
  synchronises pushes so `all_received_ms` spans all slices. Use about one per
  client core. Coordinating several client *machines* is not built in; run one
  `load.py` per box with its own slice only if you add that sync (planned for
  the B9 deploy kit).

## Linux 1M-connection procedure

Hardware: server with at least 32 GB RAM and 16 cores; one or more client
boxes (or the same box for a loopback run) with 16 cores.

On **both** server and client boxes (as root):

```bash
ulimit -n 2000000                       # per shell; also persist in limits.conf
sysctl -w fs.nr_open=2100000
sysctl -w fs.file-max=2100000
sysctl -w net.ipv4.ip_local_port_range="1024 65535"
sysctl -w net.core.somaxconn=65535
sysctl -w net.ipv4.tcp_max_syn_backlog=65535
sysctl -w net.ipv4.tcp_tw_reuse=1
```

`ulimit -n` cannot exceed `fs.nr_open`, so set the sysctl first. For a service
run, also set `LimitNOFILE=2000000` in the systemd unit. Raise
`net.netfilter.nf_conntrack_max` (or unload conntrack) if a firewall/NAT is
in the path.

Server:

```bash
./build.sh
export MARCH_HTTP_EVLOOP=1             # event loop, not thread-per-connection
ulimit -n 2000000
PORTS=$(seq -s, 9000 9015) ./island_bench      # 16 ports, ~63k conns each
```

(`MARCH_HTTP_EVLOOP=0` selects the thread pool; WebSockets then count against
`HttpServer.max_connections`, which the bench sets to 2,000,000, as it does
`IslandSocket.with_max_connections`.)

Client: one source IP per ~60k connections, 16 for 1M. Add the IPs to the NIC
(`ip addr add 10.0.0.<i>/24 dev eth0`) and pass them in `SRC_IPS`. Using 16
server ports and 16 source IPs keeps every (src IP, dst port) pair under the
ephemeral range.

```bash
ulimit -n 2000000
HOST=<server-ip> SRC_IPS=$(seq -s, -f '10.0.0.%g' 11 26) PROCS=16 \
  CONC=512 ./run.sh ./island_bench 1000000 "$(seq -s, 9000 9015)"
```

When `HOST` is remote, run `run.sh` without a local server, set
`SERVER_PID` only if the client box is the server; otherwise read peak RSS on
the server with `grep VmHWM /proc/$(pgrep island_bench)/status`.

Loopback on one big box also works: omit `HOST` and `SRC_IPS` bind to
`127.0.0.x` aliases (all of `127/8` is local on Linux), e.g.
`SRC_IPS=127.0.0.2,...,127.0.0.17 PROCS=16 ./run.sh ./island_bench 1000000 "$(seq -s, 9000 9015)"`
with `--no-explicit-src` appended.

Record the JSON for each run (results/ is git-ignored; copy into
`specs/performance.md`).
