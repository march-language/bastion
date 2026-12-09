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
./build.sh                      # -> ./island_bench  (toolchain: Bastion's .march-version)
./run.sh ./island_bench 8000    # JSON on stdout, copy in results/8000.json
PROCS=4 ./run.sh ./island_bench 20000 9901,9902   # 4 client procs, 2 server ports
```

`build.sh` env: `TOOLCHAIN` (default: Bastion's `.march-version` pin), `MARCH_BIN`, `DEPOT_LIB`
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

Top-level keys: `n`, `ports`, `pushes` (count), `connect_failures`,
`receive_failures`, `kb_per_conn`, `server_fanout_ms`, `all_received_ms`,
`us_per_conn`, `server_rss_peak_kb`, `platform`. Also `connected`, `subs`,
`alive_at_end`, `open_s`, `procs`, `explicit_src`, `push_detail` and, on any
failure, `error` (the exit code is then 1 and the JSON is still printed).
Timing keys are medians over the pushes.

- `server_fanout_ms`: time spent inside the server's push call, as an integer
  number of milliseconds (March v0.9.0 has no sub-millisecond clock, so the
  resolution is 1 ms; `us_per_conn` is therefore +/- 1000/`subs` microseconds
  and meaningless at small N).
- `all_received_ms`: measured by the client. Zero is just before the `/push`
  HTTP request is sent; the end is the moment the last client process has seen
  the frame on every socket it still holds. It includes the HTTP round trip
  and client scheduling, so it is always at least `server_fanout_ms`.
- `subs`: the server's own subscriber count (`/subs`). `kb_per_conn`
  (server RSS growth / `subs`) and `us_per_conn` (`server_fanout_ms` * 1000 /
  `subs`) use it; `kb_per_conn_client_ok` and `us_per_conn_client_ok` divide by
  the sockets the client counted instead.
- `connect_failures`: sockets that failed to connect or handshake.
  `receive_failures`: sockets that dropped or timed out during pushes; they are
  removed from later pushes.
- `server_rss_peak_kb`: Linux `VmHWM` from `/proc/<pid>/status`; macOS peak of
  250 ms `ps -o rss` samples. RSS fields are `null` for a remote server (no
  `--server-pid`).

### Broadcast worker cap

`PubSub` can deliver one broadcast on several workers
(`PubSub.set_max_workers(n)`, `Bastion.with_max_broadcast_workers(opts, n)`).
`island_bench` reads `PUBSUB_MAX_WORKERS=<n>` at startup so a sweep needs no
rebuild:

```bash
PUBSUB_MAX_WORKERS=2 PUSHES=5 ./run.sh ./island_bench 8000
```

The default cap is **2**. Since broadcasts queue frames with
`WebSocket.send_queued` (`Bastion.WsSend`), `server_fanout_ms` measures
**enqueue** time; delivery happens on per-socket background writers and is
what `all_received_ms` measures. Judge a worker count by `all_received_ms`.
2026-12-09, March main-0093b7b4, macOS arm64 14 cores (shared machine),
`PORTS=9901,9902`, `PROCS=4`, `PUSHES=5`, 4 interleaved rounds (rounds at load
average > 100 left out); "blocking" is the same toolchain with the old
`WebSocket.send_frame` send_fns, 1 worker. Medians:

| N | metric | blocking | queued 1 | 2 | 4 | 8 |
|---|---|---|---|---|---|---|
| 10000 | server_fanout_ms (enqueue) | 168 | 168 | 105 | 67 | 56 |
| 10000 | all_received_ms (delivery) | 303 | 283 | 276 | 559 | 648 |
| 50000 | server_fanout_ms (enqueue) | 3436 | 2606 | 1049 | 945 | 340 |
| 50000 | all_received_ms (delivery) | 19334 | 15134 | 17841 | 15130 | 17105 |

At 10k delivery is best with 1-2 workers and about twice as slow with 4-8
(on loopback the clients share the server's CPUs); at 50k it is bound by the
4 Python client processes. See the `Bastion.PubSub` header.

### PubSub shards

Each topic can be split into S shards, each with its own writer lock
(`PubSub.set_shards(n)`, `Bastion.with_pubsub_shards(opts, n)`). S is
process-wide, frozen by the first subscribe, and **defaults to 1**
(unsharded): on loopback S=14 showed no end-to-end gain. `island_bench`
reads `PUBSUB_SHARDS=<n>` at startup:

```bash
PUBSUB_SHARDS=14 PROCS=4 PUSHES=5 ./run.sh ./island_bench 25000 9901,9902
```

2026-12-09, `local-abort-02aea8f`, macOS arm64 14 cores (shared machine),
`PORTS=9901,9902`, `PROCS=4`, `PUSHES=5`, interleaved rounds, medians:

| N | S | connect s | server_fanout_ms | all_received_ms |
|---|---|---|---|---|
| 25000 | 1 | 6.48 | 257 | 1357 |
| 25000 | 14 | 6.15 | 235 | 1596 |
| 50000 | 1 | 14.7 / 18.0 | 1226 / 1871 | 10882 / 13478 |
| 50000 | 14 | 27.6 / 39.0 | 963 / 1653 | 12064 / 13919 |

(50k: the two clean rounds; a third degraded both.) 25k teardown: idle
within 0.6 s with both; SIGTERM exit 1.28 s (S=1) / 1.57 s (S=14). At 50k
connect was about 2x slower with S=14, cause not established (possibly the
14 lock holders taking CPU from the client processes on the same machine);
re-measure with off-box clients before changing the default.

`../pubsub_small/small_topic.march` measures PubSub alone, in process:
small-topic broadcast latency and memory (`TOPICS`, `SUBS`, `CASTS`,
`NAMED=1`) and concurrent subscribe/unsubscribe storms on one topic
(`STORM=<n>`). Build it like `build.sh` does, with `MARCH_LIB_PATH` set to
`lib/` and its subdirectories.

### Teardown (every socket closing at once)

```bash
./teardown.sh ./island_bench 25000            # PORTS default 9901,9902
```

`teardown_hold.py` holds N island sockets and on SIGTERM resets them all at
once, so every handler unsubscribes in the same burst. `teardown.sh` prints
`idle_from` (CPU < 25% for 2 s), `subs_eq_estab_from`, `zero_at`, `peak_cpu`
and, on a fresh server with N connected, `sigterm_exit`. Killing a client
process instead is not a burst on macOS loopback: the kernel delivers the
closes over ~20 s and some server sockets stay ESTABLISHED for good, so their
subscriptions (correctly) stay too. 2026-12-09, 25k sockets, macOS arm64:
before the PubSub drain fix (e7b171e) 4 of 5 bursts spun at ~1100% CPU for
12 s to over 90 s; after it, subscriptions reach 0 and CPU is idle within
0.6 s.

### Source ports

- Single client IP on loopback (the default): `load.py` binds explicit source
  ports from `--src-base` upward, skipping taken ones, split evenly among
  `--procs`. It fails fast, before connecting, if a process's slice cannot hold
  its share (about 63k connections total per source IP).
- Several client IPs (`SRC_IPS`) or a remote server: the kernel chooses
  ephemeral ports (`--no-explicit-src` behaviour). Use one source IP per
  ~60k connections to any single destination port.

### Notes and limits

- macOS: the March runtime currently uses one OS thread per WebSocket, which
  limits a process to roughly 9,000 sockets, and costs about 130-220 KB per
  connection. Runs at 20k-100k need a runtime change that has not landed yet.
- `--procs P` gives each process a contiguous slice of N; the parent
  synchronises pushes so `all_received_ms` spans all slices. Use about one per
  client core. Several client *machines* are coordinated by the deploy kit
  (`--index-offset`, `--control-dir`, `push.py`): see `deploy/`.

## Reproduce the 1M run on DigitalOcean

`deploy/` has Terraform (server + client droplets, VPC, firewall) and Ansible
(kernel tuning, March toolchain build, deploy, multi-client sweep) behind a
Makefile: `make all N=1000000 PUSHES=10`. See `deploy/README.md`.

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

Loopback on one big box also works: omit `HOST` and set `SRC_IPS` to
`127.0.0.x` addresses (all of `127/8` is local on Linux), e.g.
`SRC_IPS=$(seq -s, -f '127.0.0.%g' 2 17) PROCS=16 ./run.sh ./island_bench 1000000 "$(seq -s, 9000 9015)"`.
With `SRC_IPS` set the kernel picks ephemeral ports.

Record the JSON for each run (results/ is git-ignored; copy into
`specs/performance.md`).
