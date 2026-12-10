# 1M WebSockets on DigitalOcean

Terraform creates one server droplet and several load-generator droplets in a
private VPC. Ansible tunes the kernel, builds the March toolchain from source,
builds the `island_bench` server from this repo, and runs a sweep up to N
sockets (default 1,000,000). Everything is driven by `make` from this
directory. No token, address or state file is ever committed.

```
make up           # terraform apply, writes ansible/inventory.ini
make provision    # tune kernel, build March + island_bench, install load generator
make bench N=1000000 PUSHES=10
make results      # -> bench/ws_scale/results/<timestamp>/
make down         # terraform destroy   <- do not forget
```

`make all N=1000000 PUSHES=10` runs `up provision bench results` and then
reminds you that the droplets keep billing until `make down`. `make up` and
`make down` ask Terraform for confirmation; for an unattended `make all` use
`make all AUTO_APPROVE=1` (apply only; `make down` always asks). Each
`make provision` re-packs your checkout, rebuilds `island_bench` and restarts
the server.

## Prerequisites

- A DigitalOcean account, an API token with read+write scope, and at least one
  SSH key uploaded to the account (you need its fingerprint:
  `doctl compute ssh-key list`, or Settings > Security).
- `terraform` >= 1.6 and `ansible-core` >= 2.16 on your machine (`ansible-playbook`
  must be on `PATH`; no extra collections are needed). `git` and `make` too.
- The private key for the SSH key fingerprint you give Terraform must be loaded
  in `ssh-agent` or be at a default path (`~/.ssh/id_ed25519` etc.): Ansible
  logs in as root with it.
- Your public IP, for the SSH firewall rule.
- Droplet limit: the default fleet is 5 droplets (1 server + 4 clients). New
  accounts often have a lower limit; ask DigitalOcean support to raise it, or
  lower `client_count`.

```bash
export DIGITALOCEAN_TOKEN=...                       # environment only, never a file
cp terraform/terraform.tfvars.example terraform/terraform.tfvars
$EDITOR terraform/terraform.tfvars                  # ssh_key_fingerprints, allowed_ssh_cidr
```

`allowed_ssh_cidr` has no default and `0.0.0.0/0` is rejected.

## What gets created

| Resource | Notes |
|---|---|
| `digitalocean_vpc` | new `10.110.0.0/20`; all load traffic uses private IPs |
| `digitalocean_droplet.server` | `m-4vcpu-32gb`, Ubuntu 24.04 |
| `digitalocean_droplet.client[]` | `client_count` x `c-8` |
| `digitalocean_firewall` | SSH in only from `allowed_ssh_cidr`; bench ports 9000-9015 in only from the VPC range; all outbound open |
| `local_file.inventory` | `ansible/inventory.ini` (git-ignored) |

Variables (`terraform/variables.tf`): `ssh_key_fingerprints` and
`allowed_ssh_cidr` (required), `region = nyc3`, `server_size = m-4vcpu-32gb`,
`client_size = c-8`, `client_count = 4`, `image = ubuntu-24-04-x64`,
`march_ref`, plus `name_prefix`, `vpc_ip_range`, `bench_port_first` (9000) and
`bench_port_count` (16).

### Cost

You pay for every droplet by the hour until `make down`:

    hourly cost = server_hourly + client_count x client_hourly

Look up the hourly price of `m-4vcpu-32gb` and `c-8` on the DigitalOcean
pricing page (prices change; this README does not quote any). The March build
on the server takes a good part of an hour, so a full run is typically a few
hours of the whole fleet. Set a billing alert, and run `make down` the moment
you have your results.

## What each step does

- `up`: `terraform init` + `apply`. Writes `ansible/inventory.ini`
  (`[server]`, `[clients]`, and `tf_*` variables such as `tf_march_ref`).
- `provision` (`ansible/site.yml`):
  - **tune** (every host): `/etc/sysctl.d/90-ws-scale.conf` (`fs.nr_open` =
    `fs.file-max` = 2,200,000; `ip_local_port_range 1024 65535`; `somaxconn`,
    `tcp_max_syn_backlog`, `netdev_max_backlog` = 65535; `tcp_mem` = 12.5% /
    25% / 50% of RAM in pages; `tcp_rmem`/`tcp_wmem` = `4096 16384 4194304`),
    `nofile 2100000` in `limits.d` and as systemd's default, chrony for a
    shared clock, ufw disabled (the cloud firewall does the filtering and ufw
    would pull in conntrack), `nf_conntrack_max` raised to 2.5M if conntrack is
    loaded. Creates the `bench` user.
  - **loadgen** (clients): `load.py` and a small control-file helper.
  - **march** (server): see below.
  - **server** (server): packs your local checkout (`git archive` of tracked
    files, including uncommitted edits to them; new untracked files are not
    included), unpacks it to `/opt/bastion`, runs `forge deps` to fetch depot,
    builds `island_bench`, installs `ws-bench.service`.
- `bench` (`ansible/bench.yml`): see "How the multi-client run works".
- `results`: copies the result JSON files and the server journal into
  `bench/ws_scale/results/<timestamp>/` (git-ignored).
- `down`: `terraform destroy`.

### March toolchain

March has prebuilt Linux release tarballs and `install.sh`, but the benchmark
needs a runtime that is not in a release yet (A1/A2: green-thread WebSockets),
so the `march` role builds from source at `march_ref` and installs into
`~/.march/versions/bench-<sha12>` using the same layout as `install.sh`
(`current` symlink, `bin/march` and `bin/forge` wrappers). This mirrors the
March repo's `.github/workflows/build.yml` for `ubuntu-24.04`:

- apt: `build-essential clang llvm-dev libbrotli-dev libzstd-dev libgmp-dev ...`
- `libblake3` built from the BLAKE3 repo (not packaged for Ubuntu 24.04), same
  source list as CI, pinned to `blake3_ref = 1.5.4`
- opam (Ubuntu's package, sandbox disabled) with switch `march-5.3.0`
  (`ocaml-base-compiler.5.3.0`, the compiler CI uses), then
  `dune.3.21.1 menhir.20260209 js_of_ocaml.6.3.2` pinned, then
  `opam install --deps-only .` for the rest
- `dune build --force bin/main.exe forge/bin/main.exe`, then copy `bin/`,
  `stdlib/*.march`, `runtime/*.c *.h`

Pinned versions live in `ansible/group_vars/all.yml`. opam package versions
other than the four above are whatever the opam repository resolves that day.
Bastion's own `.march-version` pin is overwritten on the droplet's copy
with the toolchain name so `forge deps` resolves it. `forge deps` needs
network access to the forge registry.

`march_ref` defaults to `80d6af8d8e5ab938cde4cb83038f800b3fae9261`, the March main commit that Bastion's
`.march-version` pins (`main-80d6af8d`). It has the green-thread WebSocket
runtime, `send_queued`, `WebSocket.abort`, TCP keepalive on upgraded
WebSockets (march-language/march#1470) and the per-socket send queue on
wss:// (march-language/march#1473). To test something else, pass
`make up MARCH_REF=<tag, branch or SHA>` and the same ref to `make provision`,
or set it in `terraform.tfvars`. Branches and tags are checked with
`git ls-remote` before any droplet is created; a full or short commit SHA skips
that check. Releases up to v0.9.0 lack `WebSocket.abort` and no longer build
Bastion. The role checks that the ref exists upstream before starting
the long build.

### How the multi-client run works

`island_bench` serves the same app on 16 ports (one `HttpServer` per port in
one process, `PORTS=9000,...,9015`), so a single client IP can hold about
16 x 60k sockets: the 64k limit is per (source IP, destination IP, destination
port). No more than one client droplet per 60k connections is needed; the
default 4 clients each hold about 250k sockets (about 15.6k per port).

`bench` runs, for each step N' of the sweep (`N x 0.01, 0.1, 0.5, 1`; change
with `make bench STEPS="0.5 1"`):

1. Restart `ws-bench` on the server (fresh process, so `VmHWM` covers only this
   step) and record its RSS from `/proc/<pid>/status`.
2. Split N' evenly across clients: client i opens connections
   `[offset_i, offset_i + n_i)` of the global index space
   (`load.py --index-offset`), round-robin over the 16 ports, one process per
   vCPU, as a transient `systemd-run` unit with `LimitNOFILE=2100000`.
3. Barrier 1: wait until every client wrote `connected.json`, then poll the
   server's `/subs` until it equals the sum of what the clients report.
4. For each push K (1..`PUSHES`): the playbook touches `go.K` on every client,
   waits for `ready.K` on every client (all sockets armed), fires `/push?K`
   once from the server host (recording `t1`, wall-clock epoch, and the
   server's own fan-out ms), then waits for `done.K.json` on every client
   (`t_done`, dropped, alive).
5. Read the server's RSS and peak RSS, write one bundle JSON on the server, and
   run `aggregate.py`: counts are summed, `all_received_ms` is
   `max(client t_done) - t1`, server metrics come from the server, timing keys
   are medians over the pushes.

The control protocol is documented in `load.py`'s docstring (`--control-dir`).
It reuses the same connection and timing code as the single-box mode, whose
behaviour and JSON are unchanged.

## Reading the results

`make results` puts these in `bench/ws_scale/results/<timestamp>/`:
`<N>-<ts>.json` (one aggregated result per step), `bundle.<N>-<ts>.json` (raw
per-client data), and `ws-bench.journal.log`.

Keys (see `../README.md` for the single-box definitions): `n`,
`connected`, `subs`, `connect_failures`, `receive_failures`, `pushes`,
`kb_per_conn` (server RSS growth / `subs`), `server_fanout_ms` (time inside
the server's push call, 1 ms resolution), `all_received_ms` (from just before
the `/push` request until the last client saw the frame), `us_per_conn`
(`server_fanout_ms` x 1000 / `subs`), `server_rss_peak_kb` (`VmHWM`, read on the
server host), `droplet_sizes`, `march_ref`, `march_sha`, `bastion_commit`,
`bastion_dirty`, `kernel`, `platform`, `clients`, `push_detail`. A non-empty
`error` means something was off (a client dropped sockets, or the server's
subscriber count was below what the clients connected); the numbers are still
reported.

Caveats: `all_received_ms` spans two clocks (server `t1`, client `t_done`), so
it carries the chrony skew between droplets; each result records
`clock_offset_s`, every host's `chronyc tracking` system-time offset at the end
of the step, so you can see how big that skew was; `us_per_conn` is +/- 1000/`subs` microseconds
because of the 1 ms clock; copy the numbers you keep into `specs/performance.md`.

## Tear-down

```bash
make down
```

Then check <https://cloud.digitalocean.com/droplets> and the VPC, firewall and
tag lists: anything named `ws-scale-*` should be gone. A failed `make all`
does not destroy anything: **droplets keep billing until `make down` succeeds**.
If Terraform state is lost, delete the `ws-scale-*` droplets, firewall and VPC
by hand.

## Troubleshooting

- **Connection resets or `EADDRNOTAVAIL` at about 64k per client**: one source
  IP can only hold ~60k sockets per (destination IP, destination port). Make
  sure the server really listens on all 16 ports (`ss -ltn | grep :90` on the
  server), `bench_port_count` matches on both sides, and the clients' ephemeral
  range is `1024 65535` (`sysctl net.ipv4.ip_local_port_range`). Add clients
  (`client_count`) if a slice is above ~900k.
- **`EMFILE` / "Too many open files"**: check `cat /proc/$(pgrep island_bench)/limits`
  (server) and `systemctl show ws-load -p LimitNOFILE` (clients) show 2,100,000,
  and that `sysctl fs.nr_open` is 2,200,000.
- **conntrack**: nothing in this kit enables conntrack (ufw is disabled and there
  is no host firewall). If `dmesg` shows `nf_conntrack: table full`, something
  loaded it: raise `net.netfilter.nf_conntrack_max` to at least 2.2M (the
  `tune` role sets 2.5M whenever the module is loaded) or unload it. The
  DigitalOcean cloud firewall is separate, managed by DO, and I have not
  verified how it behaves at 1M connections; if failures start at a suspiciously
  round number while the hosts look healthy, suspect it and compare with the
  bench-port rule loosened.
- **A step failed**: `bench.yml` aborts on the first failed host (any failure is
  fatal for all hosts). `make bench` then runs `ansible/cleanup.yml` as a
  separate playbook against every host, so it does not depend on which host
  failed or how Ansible aborted the others. It stops `ws-load` on the clients
  and `ws-bench` on the server, saves each client's `ws-load` journal and a
  listing of the control files (`/var/lib/ws-bench/ws-load.journal.log`,
  `/var/lib/ws-bench/run.listing.txt`), and writes
  `/var/lib/ws-bench/results/FAILED.<timestamp>.json` on the server (it says
  the sweep failed and where to look; the failing task is in the Ansible output
  above it). `make results` fetches the server files and the clients' journals.
  If you run `ansible-playbook bench.yml` by hand, run `cleanup.yml` yourself
  after a failure. Unreachable hosts cannot be cleaned up; the droplets stay up
  and billing until `make down`.
- **Clients time out connecting**: run with fewer `conc` (`-e connect_conc=128`)
  or check `journalctl -u ws-load` on a client (the load generator's stderr).
- **`march_ref ... not found`**: the default branch has not been pushed or has
  been renamed; pass an existing ref with `make provision MARCH_REF=...`.
- Server logs: `ssh root@<server> journalctl -u ws-bench -f` (`make ssh-server`).

## First run checklist

Terraform and the Ansible roles were validated statically (`ansible-playbook
--syntax-check`, `ansible-lint` at the production profile, `shellcheck`); the
Terraform was reviewed by reading, and none of it has been applied. Your first
real run is the integration test:

1. `make up`; confirm 5 droplets, 1 VPC and 1 firewall in the console. Check
   `terraform -chdir=terraform fmt -check` and `validate` pass on your version.
2. `make provision`; the March build is the long step (it runs async, with
   progress printed every 30 s). If `forge deps` fails, run it by hand on the
   server in `/opt/bastion` as user `bench` (`su - bench`) and look at the
   error before retrying.
3. Smoke: `make bench N=2000 PUSHES=3`, expect all steps `error`-free and
   `connected == n`.
4. `make bench N=1000000 PUSHES=10`, then `make results`, then `make down`.
5. Commit the numbers you want to keep (not the raw state) into
   `specs/performance.md`.
