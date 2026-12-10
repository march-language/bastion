# WebSocket TCP Keepalive Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close WebSockets whose peer has vanished, using kernel TCP keepalive, so Bastion frees their slot and subscriptions.

**Architecture:** The March runtime sets keepalive options on every upgraded WebSocket fd. When the kernel declares the peer dead, the parked `recv` fails and returns `Close(1001)`. Bastion's existing Close path (#47) then drops subscriptions and releases the slot. Bastion changes only docs, a CI test and the pin.

**Tech Stack:** C (March runtime, `runtime/march_http.c`), shell + Python test fixtures, GitHub Actions on Linux with `sudo iptables`.

**Spec:** `docs/superpowers/specs/2026-12-09-ws-keepalive-design.md` (Bastion repo)

## Global Constraints

- Defaults: idle **60 s**, interval **10 s**, count **3**. Linux `TCP_USER_TIMEOUT` = (idle + interval × count) × 1000 ms.
- Env vars: `MARCH_WS_KEEPALIVE_IDLE`, `MARCH_WS_KEEPALIVE_INTERVAL`, `MARCH_WS_KEEPALIVE_COUNT`. `IDLE=0` disables everything. Invalid values (non-numeric or ≤ 0, or IDLE < 0) fall back to the defaults. The variables are read once per process.
- Platform options:
  - Linux: `TCP_KEEPIDLE`, `TCP_KEEPINTVL`, `TCP_KEEPCNT` and `TCP_USER_TIMEOUT`.
  - macOS: `TCP_KEEPALIVE` (the idle time), `TCP_KEEPINTVL` and `TCP_KEEPCNT`.
  - Every option sits behind `#ifdef`, and a failed `setsockopt` is ignored.
- Keepalive is set on both upgrade paths: green threads (the default) and `MARCH_WS_OS_THREADS=1`. It is set over ws:// and wss://.
- No new timer in March or Bastion, and nothing on the per-frame path.
- The shared `/Users/80197052/code/march` checkout must not be modified. Use a worktree.

## Review Focus

1. **wss://:** a TLS socket must get keepalive too, because the fd is the same TCP socket. The Task 1 test covers this with a TLS case if the existing ws test fixtures support TLS; otherwise the reviewer checks it in code.
2. **The OS-thread path** (`MARCH_WS_OS_THREADS=1`), which resets the fd to blocking: keepalive must still be set there. A Task 1 test case runs with that variable.
3. **`IDLE=0`:** no `SO_KEEPALIVE` at all, and no `TCP_USER_TIMEOUT`. A user timeout without keepalive would still kill slow but live peers. A Task 1 test case covers this.
4. **Garbage env values** (`abc`, `-5`): the defaults apply and the server keeps running. Task 1 asserts that the 60 s idle shows in `ss`.
5. **A plain HTTP connection** on the same server must not get keepalive, which is out of scope. Task 1 asserts that `ss` shows no keepalive timer on a held-open HTTP keep-alive connection.

---

### Task 1: March runtime sets keepalive on upgraded WebSockets

Repo: March. Work in a new worktree off `origin/main` on branch `feat/ws-keepalive`.

**Files:**
- Modify: `runtime/march_http.c`. Add a `ws_keepalive_apply(int fd)` helper, called once per upgraded socket on both paths. Next to the `O_NONBLOCK`/`SO_NOSIGPIPE` setup in `ws_sendq_new` is the natural place, if that runs on both paths and for TLS; otherwise call it at the upgrade site.
- Create: `test/native/ws_keepalive.march`. A WebSocket server with these endpoints:
  - `/ws`: records "ended" plus the close code when `recv` returns Close.
  - `/ended?i`: reports what `/ws` recorded.
  - `/ok`: returns HTTP 200.

  Model it on `test/native/ws_abort.march`, and mark recv loops `@[diverges]`.
- Create: `test/test_ws_keepalive.sh`.
- Modify: `.github/workflows/ci.yml`. Add one step that runs `bash test/test_ws_keepalive.sh` in an existing Ubuntu job that already has the compiler built. Pick the cheapest such job.
- Modify: `CHANGELOG.md`, `stdlib/websocket.march` (a module-doc paragraph on dead-peer detection and the three env vars), and `test/refine_audit/corpus.baseline` if the new fixture adds lines. Regenerate it with `UPDATE_SNAPSHOTS=1 MARCH_TEST_GROUP=audit-baseline ./_build/default/test/test_refinecheck.exe`.

**Interfaces:**
- Produces: the env vars and defaults above. Task 2 relies on them, and on the fact that a dead peer makes `WebSocket.recv` return `Close(1001, _)`.

- [ ] **Step 1: Write `test/test_ws_keepalive.sh` and the fixture.** On a non-Linux system, or without `sudo -n iptables -L`, the test prints `SKIP: needs Linux + sudo iptables` and exits 0. Otherwise it runs these cases against a compiled fixture:
  - (a) `IDLE=2 INTERVAL=1 COUNT=2`: open a WebSocket. Assert that `ss -tnoH state established '( sport = :PORT )'` shows `timer:(keepalive` for the server side. Then run `sudo iptables -I INPUT -p tcp --sport <client port> -j DROP` and `sudo iptables -I OUTPUT -p tcp --dport <client port> -j DROP`. Assert that `/ended` reports ended with code 1001 within 15 s, and that `/ok` still answers. Always delete the rules in a `trap`.
  - (b) `IDLE=0`: assert that `ss` shows no keepalive timer on the WebSocket.
  - (c) `IDLE=abc INTERVAL=-5`: assert that `ss` shows a keepalive timer with about 60 s remaining (between 50 and 60 s).
  - (d) `MARCH_WS_OS_THREADS=1` plus case (a)'s settings: repeat case (a).
  - (e) An HTTP keep-alive connection held open on the same server shows no keepalive timer.
- [ ] **Step 2: Run it on the current runtime and confirm it fails.** Run `bash test/test_ws_keepalive.sh`. Expected: FAIL in (a), because no keepalive timer is shown. This needs a Linux box with sudo. If none is available locally, record that the Linux CI run is the only check, and still confirm the SKIP path on macOS.
- [ ] **Step 3: Implement `static void ws_keepalive_apply(int fd)` in `runtime/march_http.c`.** It reads the env once with a `pthread_once` (or the file's existing once-pattern) and applies the options from Global Constraints.
- [ ] **Step 4: Verify.** Run `dune build`. Then run `bash test/test_ws_keepalive.sh`: PASS on Linux, SKIP on macOS. Then run `bash test/test_ws_abort.sh`, `bash test/test_ws_sendq.sh` and `bash test/test_ws_many.sh 2000`: all PASS. Run the refine `termination-diverges` and `audit-baseline` groups: both PASS.
- [ ] **Step 5: Commit** on `feat/ws-keepalive`. Do not push.

### Task 2: Bastion test, docs and pin

Repo: Bastion. Branch `feat/ws-keepalive` (worktree `scratchpad/bastion-keepalive`).

**Files:**
- Create: `test/test_ws_keepalive.sh`. Model it on `test/test_ws_panic.sh`, with the same SKIP rule as Task 1.
- Modify: `.github/workflows/ci.yml`. Run it on Linux next to `test_ws_panic.sh`.
- Modify: the `lib/security/ws_limit.march` header (how vanished peers are released), `specs/channels.md` and `specs/wasm-islands.md`. Add a short "Dead peers" note to each, covering the defaults and the env vars.
- Modify: `.march-version` and the ws_scale deploy-kit `march_ref`, once Task 1 is merged into March main. Until then, use a local toolchain built from Task 1's branch.

**Interfaces:**
- Consumes: Task 1's env vars and its `Close(1001)` on a dead peer.

- [ ] **Step 1: Write the test.** Start a compiled Bastion server with keepalive `IDLE=2 INTERVAL=1 COUNT=2`. Connect one channel client that joins a topic and one island client that mounts an island subscribed to a topic. Record the topic subscriber counts and `WsLimit.current` before and after the connects. Drop each client's packets with `iptables`, as in Task 1. Assert that within 15 s both subscriber counts and both `WsLimit.current` values are back to their values before the connects, and that the server still serves HTTP. Use a `trap` that removes the rules.
- [ ] **Step 2: Confirm it fails on the current pin.** Run it on Linux against March main without Task 1. Expected: the counts stay raised. If no Linux box is available locally, state that and rely on CI.
- [ ] **Step 3: Write the docs.**
- [ ] **Step 4: Verify.** Run `forge check`, `forge test` (all pass), and `bash test/test_ws_keepalive.sh` against Task 1's toolchain (PASS on Linux, SKIP on macOS).
- [ ] **Step 5: Commit.** Do not push. The pin bump is a separate commit after March merges.
