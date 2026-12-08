# WebSocket Scale (green threads, parallel broadcast, topic-indexed PubSub, WS limit) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one March/Bastion server hold ~1M island WebSockets and fan a broadcast out to all of them in about a second, with the broadcast's delivery guarantees proved by lemmas.

**Architecture:** The March runtime runs each upgraded WebSocket on a green thread (4 KB initial stack) instead of an OS thread. Each socket gets a FIFO send queue, so a broadcaster never parks on a slow client. Bastion's PubSub becomes a per-topic, copy-on-write subscriber snapshot with a single writer per topic. A broadcast reads one snapshot and splits it into index ranges, delivered by parallel `Task`s. Island pushes send one pre-built frame per (topic, module), shared by every subscriber. A verified model module states and proves exactly-once, exclusion and partition lemmas. Model-based `Check.all` tests tie the implementation to that model. A separate Bastion WebSocket connection limit, enforced at upgrade, sheds load with a 503.

**Tech Stack:** March (v0.9.0 pinned in Bastion; runtime work on march `main`), C runtime (`runtime/march_http.c`, `runtime/march_http_evloop.c`), `Array` (PVec trie), `Task`, `Vault` atomics (`incr`, `put_new`), `Simd` (U8x16), `Check`/`Gen`, `cap verified` lemmas.

**Spec:** This conversation's request plus the measurements in `/Users/80197052/.claude/projects/-Users-80197052-code-bastion/memory/bastion-benchmarking.md` ("WebSocket scale" paragraph). Measured baseline at 8k island connections:
- ~215 KB RSS per connection.
- Hard cap of 9,187 WebSockets on macOS (`kern.num_taskthreads` = 9216).
- Broadcast fan-out of 48–71 µs per connection (Bastion PR #36), 28–41 µs with march PR #1452.

## Global Constraints

- Bastion stays pinned to `v0.9.0` (`.march-version`) until a March release ships Part A. Every Bastion task except B7 must build and pass on v0.9.0.
- Runtime work: a new march branch `perf/ws-green-threads` off `origin/main` (after #1452 merges, or stacked on `perf/ws-fast-path`). Work in a scratch worktree, never the shared `/Users/80197052/code/march` checkout.
- No change to the `WsFrame` type or to the meaning of `WebSocket.recv` / `send_frame`. New runtime API is additive.
- After every `.march` edit, run `forge check` (Bastion) or `dune build` (march) before moving on.
- Module filenames stay unique across Bastion's `lib/` tree.
- `cap verified` goes only on the pure model modules (`pubsub_model.march`, `ws_limit_model.march`).
  - Their theorems may use only Int, Bool, List and sum types: no String contents, no closures, and no `%` or `/` by a variable (not reflectable).
- Every new public function carries refinements on its numeric parameters and results:
  - counts and indexes: `{Int | _ >= 0}`;
  - sizes and limits: `{Int | _ > 0}`;
  - lane indexes: per `Simd`.
- Finish each Bastion task by running `forge refine --infer --diff`. Apply what it proposes for new code.
- Lemmas are never weakened or deleted to get a green build. A failing lemma means the change broke a law.
- New WebSocket defaults:
  - `max_ws_connections` default: **10_000**.
  - Send-queue cap per socket: **1 MiB** (`MARCH_WS_SENDQ_MAX`, bytes).
  - Parallel-broadcast threshold: **512** live subscribers. Chunk size: **512**. Worker count: `min(sys_cpu_count(), ceil(n / 512))`.
  - Compaction runs when dead slots exceed live slots **and** dead > 64.
- Escape hatch: `MARCH_WS_OS_THREADS=1` restores today's one-OS-thread-per-WebSocket behaviour, for handlers that call blocking FFI.

## Review Focus

1. **A client that stops reading during a broadcast** must not delay delivery to anyone else. Its queue hits the cap and that connection is closed with 1013; every other subscriber still receives the frame. (Test in A2 and B4.)
2. **Concurrent subscribe/unsubscribe from many tasks on one topic** must lose no subscription and leave no ghost. A subscribe that returned is in the next snapshot; an unsubscribe that returned is in no later snapshot. (Test in B3.)
3. **An abrupt disconnect (TCP reset, no Close frame)** must release the WS-limit slot and remove every subscription the connection held. (Test in B1 and B5.)
4. **A handler that panics on a green thread** must not kill the scheduler or other connections. (Test in A1.)
   - Known gap: a panic still skips Bastion's release path until `HttpServer.try_call` exists. B1 documents this and adds a reconciliation of the counter on close.
5. **A topic whose last subscriber leaves** must disappear from the topic table: no per-topic leak under churn of unique topics. (Test in B4.)

---

## Part A — March runtime (repo `march-language/march`)

### Task A1: Run upgraded WebSockets on green threads

**Files:**
- Modify: `runtime/march_http_evloop.c` (`ws_handler_thread`, `evloop_ws_handoff`, ~lines 47–90 and 468–505)
- Modify: `runtime/march_http.c` (pool-mode upgrade at the `upgrade_tag == 1` block in the connection handler, ~line 2034; the second site ~line 2420)
- Create: `test/test_ws_many.sh` and `test/ws_many_client.py`
- Create: `test/native/ws_green_echo.march` (echo server used by the script)

**Interfaces:**
- Produces: `static void ws_handler_task(void *arg)`, a green-thread entry with the same ownership as today's `ws_handler_thread` (sends 101, runs the closure, `march_ws_sock_done`, `march_ws_tls_teardown`).
- Produces: env `MARCH_WS_OS_THREADS` (`"1"` = old path).

- [ ] **Step 1: Write the failing scale test.** `test/test_ws_many.sh N` starts `ws_green_echo` on a free port, and `ws_many_client.py` opens N WebSockets, sends one text frame on each and expects the echo. It prints `ok=<k> rss_kb=<server RSS>`. The client binds explicit source ports from 2000 upward and skips ports that are in use; the islandbench `load.py` has the pattern. Assertions: with `N=12000`, `ok == 12000`, and `rss_kb / N < 48` (KB per connection).
- [ ] **Step 2: Run it on the current runtime.**
  - Run: `bash test/test_ws_many.sh 12000`.
  - Expected: FAIL with `ok=9187` on macOS.
- [ ] **Step 3: Implement the green handoff.**
  - **Spawn:** replace `pthread_create(... ws_handler_thread ...)` with `march_sched_spawn(ws_handler_task, targ)`, unless `MARCH_WS_OS_THREADS=1`. The env var is read once into a static.
  - **Spawning from a non-scheduler thread:** the evloop thread is not a scheduler thread. Before relying on `march_sched_spawn`, read `sched_spawn_common` (`runtime/march_scheduler.c` ~2201) to confirm a foreign OS thread may call it. If it may not, add `march_sched_spawn_foreign(fn, arg)`, which pushes onto a mutex-guarded inject queue that scheduler 0 drains in its run loop, and declare it in `march_scheduler.h`.
  - **`ws_handler_task` differences from the thread version:** keep the fd non-blocking (delete the `fcntl` that clears `O_NONBLOCK`) and drop `march_rc_set_thread_concurrent(1)`.
  - **Pool mode:** in `march_http.c`, the pool path currently calls the closure inline on the worker. Spawn the same task instead, and return the worker to the pool without closing the fd, because the task owns it now.
- [ ] **Step 4: Run the scale test.**
  - Run: `bash test/test_ws_many.sh 12000`.
  - Expected: PASS (`ok=12000`, under 48 KB per connection).
  - Then: `MARCH_WS_OS_THREADS=1 bash test/test_ws_many.sh 2000` → PASS (old path intact).
- [ ] **Step 5: Panic isolation test.** Add a `/panic` path to `ws_green_echo.march` whose handler calls `panic("boom")` after the first frame. In the script, open 100 normal connections and 1 `/panic` connection, then send a frame on each normal one. Expected: all 100 echo, and the server process is still alive.
- [ ] **Step 6: Run the existing WebSocket and HTTPS suites.**
  - Run: `bash test/test_ws_disconnect.sh`, then `dune exec test/run_stdlib.exe -- test "https server"` and `test "http server"`.
  - Expected: all pass (baseline 20/20, 17/17, 13/13).
- [ ] **Step 7: Commit.** `git commit -m "perf(ws): run upgraded WebSockets on green threads (MARCH_WS_OS_THREADS=1 keeps OS threads)"`

### Task A2: Per-socket FIFO send queue and `WebSocket.send_queued`

**Files:**
- Modify: `runtime/march_http.c` (WebSocket section: `march_ws_send`, `ws_send_bufs`, `march_ws_sock_new`, `march_ws_sock_done`)
- Modify: `stdlib/websocket.march` (new fn)
- Modify: typecheck and codegen builtin tables for `ws_send_queued`; follow the `compiler-builtin` skill.
- Test: `test/test_ws_sendq.sh`, `test/native/ws_sendq.march`

**Interfaces:**
- Produces (March): `WebSocket.send_queued(socket : WsSocket, frame : WsFrame) : Bool`.
  - Never parks.
  - Appends the frame to the socket's queue, holding a reference to the frame's String with no copy, and tries one non-blocking write.
  - Returns `false` only when queued bytes would exceed `MARCH_WS_SENDQ_MAX`. The frame is not queued then; the caller decides whether to close.
- Produces (C): `typedef struct ws_sendq ws_sendq_t;`, owned by the WsSocket handle box (aux pointer) and freed in `march_ws_sock_done`.
- Changes: `WebSocket.send_frame` also goes through the queue. It appends, then parks until its own frame is fully written, so per-socket order is FIFO across both calls.

- [ ] **Step 1: Write the failing tests.** `ws_sendq.march` serves `/slow`, where a peer never reads, and `/push`, where a broadcaster task loops `send_queued` over every connected socket 200 times with a 4 KB frame.
  - (a) With 50 reading clients and 1 non-reading client, every reading client receives all 200 frames, and broadcast wall time is under 2 s.
  - (b) `send_queued` to the non-reading socket returns `false` once about 1 MiB is queued.
  - (c) Frames interleaved through `send_frame` and `send_queued` on one socket arrive in call order. Each frame carries its sequence number and the client checks it.
- [ ] **Step 2: Run it.**
  - Run: `bash test/test_ws_sendq.sh`.
  - Expected: FAIL (`send_queued` is an unknown builtin).
- [ ] **Step 3: Implement the queue.**
  - **Structure:** a singly linked list of `{march_string *s; size_t off; uint8_t hdr[10]; uint8_t hdr_len;}` under a `pthread_mutex_t`, plus a `queued_bytes` counter.
  - **Who flushes:** a `flushing` flag ensures one flusher at a time. If a non-blocking `sendmsg` leaves bytes behind, a lazily spawned green "flusher" task parks on `march_sched_wait_fd(fd, 1, 0)` and drains the queue. Only one flusher exists per socket.
  - **Teardown:** decref every queued string.
  - **Where TLS differs:** the plain path uses `sendmsg` with two iovecs (header and payload). `wss://` appends to `mts_ws_send`'s existing queue path, so the TLS ordering stays as it is today.
- [ ] **Step 4: Vectorize unmasking.** Replace the 8-byte unmask loop in `march_ws_recv`:
  - aarch64: 16-byte NEON (`vld1q_u8`/`veorq_u8`/`vst1q_u8`) under `#if defined(__ARM_NEON)`;
  - x86-64: SSE2 (`_mm_loadu_si128`/`_mm_xor_si128`) under `#if defined(__SSE2__)`;
  - the 8-byte SWAR loop stays as the fallback and for the tail.
  - The existing wsbench boundary payload sizes (0…200,001 bytes) must still echo exactly.
- [ ] **Step 5: Run the tests.**
  - Run: `bash test/test_ws_sendq.sh && bash test/test_ws_many.sh 12000 && bash test/test_ws_disconnect.sh`.
  - Expected: all PASS.
- [ ] **Step 6: Commit.** `git commit -m "feat(ws): per-socket FIFO send queue, WebSocket.send_queued; SIMD unmask"`

---

## Part B — Bastion (repo `march-language/bastion`)

### Task B1: Separate WebSocket connection limit

**Files:**
- Create: `lib/security/ws_limit.march` (`mod Bastion.WsLimit`)
- Create: `lib/security/ws_limit_model.march` (`mod Bastion.WsLimitModel`, `cap verified`)
- Modify: `lib/islands/island_socket.march` (`SocketConfig` gains a limit; `plug` acquires; `ws_loop` releases)
- Modify: `lib/channels/channel_server.march` (same acquire/release around its `WebSocket.upgrade`, ~line 116)
- Modify: `lib/bastion.march` (`Opts` gains `max_ws_connections`; `with_max_ws_connections`)
- Modify: `lib/http/bastion_server.march:50` (HTTP limit = `mc + max_ws`, if Step 1 shows WebSockets count against it)
- Test: `test/test_ws_limit.march`

**Interfaces:**
- Produces:
  - `Bastion.WsLimit.acquire(name : String, max : {Int | _ > 0}) : Bool`
  - `Bastion.WsLimit.release(name : String) : Unit`
  - `Bastion.WsLimit.current(name : String) : {Int | _ >= 0}`
- Produces:
  - `IslandSocket.with_max_connections(cfg : SocketConfig, n : {Int | _ > 0}) : SocketConfig`
  - `IslandSocket.config_max_connections(cfg : SocketConfig) : {Int | _ > 0}`
  - Default: 10_000.
- Produces: `Bastion.with_max_ws_connections(opts : Opts, n : {Int | _ > 0}) : Opts` and `Bastion.opts_max_ws_connections`.
- Model: `type LimitState = LimitState(Int, Int)` (count, max), with `acquire_m`, `release_m`, and the projections `count_of(s : LimitState) : Int`, `fst`/`snd` on `(Bool, LimitState)` (define them in the model module; they must be reflectable).

- [ ] **Step 1: Find out whether upgraded WebSockets count toward `HttpServer.max_connections`.**
  - Method: a scratch build of the islandbench server (`/private/tmp/claude-502/s/663637751030/scratchpad/islandbench/`) with `HttpServer.max_connections(1000)`, then open 3000 WebSockets.
  - Record the answer in a comment at the top of `ws_limit.march`.
  - If WebSockets count, `bastion_server.march` must pass `mc + max_ws` to `HttpServer.max_connections`. If they don't, leave it alone.
- [ ] **Step 2: Write the model lemmas** (`ws_limit_model.march`, `cap verified`):

```march
fn acquire_m(s : LimitState) : (Bool, LimitState)   -- ok iff count < max; count+1 on ok
fn release_m(s : LimitState) : LimitState            -- count-1, floored at 0
@[lemma] fn acquire_bounded(c : {Int | _ >= 0}, m : {Int | _ > 0 && _ >= c}) : {Unit | count_of(snd(acquire_m(LimitState(c, m)))) <= m}
@[lemma] fn acquire_refuses_at_max(m : {Int | _ > 0}) : {Unit | fst(acquire_m(LimitState(m, m))) == false}
@[lemma] fn release_after_acquire(c : {Int | _ >= 0}, m : {Int | _ > c}) : {Unit | release_m(snd(acquire_m(LimitState(c, m)))) == LimitState(c, m)}
```
  Run: `march --check lib/security/ws_limit_model.march`. Expected: no `lemma_unproved`.
- [ ] **Step 3: Write the failing integration tests** (`test/test_ws_limit.march`):
  - `acquire` succeeds `max` times, then returns false.
  - `release` makes room again.
  - `current` never goes negative after an extra `release`.
  - `IslandSocket.plug` with `with_max_connections(cfg, 2)` answers a third upgrade with HTTP **503** and a `Retry-After: 1` header. Drive it with `Bastion.TestConn`, the same way the existing origin tests do.
  - Run: `forge test --filter="WsLimit"`. Expected: FAIL.
- [ ] **Step 4: Implement `Bastion.WsLimit`.**
  - `acquire`: `Vault.incr(table, name, 1)`. If the result is greater than `max`, call `Vault.incr(table, name, -1)` and return false.
  - `release`: `Vault.incr(table, name, -1)`, then clamp a negative result back to 0 with a second `incr`.
  - Release on every exit from `ws_loop`. In this version that's the `Close` arm, plus the `going away` close the runtime synthesises on a reset.
  - Document the panic gap, Review Focus 4.
- [ ] **Step 5: Run.** `forge check && forge test --filter="WsLimit"`. Expected: PASS.
- [ ] **Step 6: Run `forge refine --infer --diff`.** Apply its proposals for the new files and re-run `forge check`.
- [ ] **Step 7: Commit.** `git commit -m "feat(ws): separate WebSocket connection limit (default 10k) with 503 on overload"`

### Task B2: Verified PubSub model and broadcast lemmas

**Files:**
- Create: `lib/channels/pubsub_model.march` (`mod Bastion.PubSubModel`, `cap verified`)
- Test: `test/test_pubsub_model.march` (example cases; the lemmas carry the proof)

**Interfaces:**
- Produces:
  - `type MSlot = MLive(Int) | MDead`
  - `mlive(slots : List(MSlot)) : List(Int)` (ids of live slots, in order)
  - `msubscribe(slots : List(MSlot), id : Int) : List(MSlot)` (appends `MLive(id)`)
  - `munsubscribe(slots : List(MSlot), id : Int) : List(MSlot)` (marks that id dead, same length)
  - `mcompact(slots : List(MSlot)) : List(MSlot)`
  - `mexcept(ids : List(Int), e : Int) : List(Int)`
  - `ranges(lo : Int, hi : Int, size : {Int | _ > 0}) : List((Int, Int))`
  - `upto(lo : Int, hi : Int) : List(Int)`
  - `flat_ranges(rs : List((Int, Int))) : List(Int)`
  - `sorted_strict(xs : List(Int)) : Bool`
  - `all_lt(xs : List(Int), id : Int) : Bool`
- These names are what B3's model-based test compares against.

- [ ] **Step 1: Write the lemmas.** Each one is a law the broadcast relies on. Proofs are by structural induction; use `@[decreases(hi - lo)]` on `ranges`/`upto` and the lemmas that induct on them.

```march
-- no subscriber appears twice → each live subscriber is delivered once
@[lemma] fn subscribe_keeps_sorted(s : List(MSlot), id : Int) : {Unit | !(sorted_strict(mlive(s)) && all_lt(mlive(s), id)) || sorted_strict(mlive(msubscribe(s, id)))}
@[lemma] fn subscribe_adds(s : List(MSlot), id : Int) : {Unit | member(id, elts(mlive(msubscribe(s, id))))}
@[lemma] fn unsubscribe_removes(s : List(MSlot), id : Int) : {Unit | !sorted_strict(mlive(s)) || !member(id, elts(mlive(munsubscribe(s, id))))}
@[lemma] fn unsubscribe_keeps_others(s : List(MSlot), id : Int, y : Int) : {Unit | y == id || !member(y, elts(mlive(s))) || member(y, elts(mlive(munsubscribe(s, id))))}
@[lemma] fn compact_preserves_live(s : List(MSlot)) : {Unit | mlive(mcompact(s)) == mlive(s)}
-- broadcast_from: the sender never receives, everyone else does
@[lemma] fn except_excludes(xs : List(Int), e : Int) : {Unit | !member(e, elts(mexcept(xs, e)))}
@[lemma] fn except_keeps(xs : List(Int), e : Int, y : Int) : {Unit | y == e || !member(y, elts(xs)) || member(y, elts(mexcept(xs, e)))}
-- parallel fan-out: the chunks cover every index exactly once, in order
@[lemma] fn ranges_cover(lo : Int, hi : Int, size : {Int | _ > 0}) : {Unit | flat_ranges(ranges(lo, hi, size)) == upto(lo, hi)}
```

  `ranges` splits `[lo, hi)` into consecutive `[a, min(a + size, hi))` pieces using only `+`, `<` and `min`: no division. `ranges_cover`, combined with `sorted_strict` and `compact_preserves_live`, gives exactly-once, in-order delivery across workers.
- [ ] **Step 2: Check the lemmas.**
  - Run: `march --check lib/channels/pubsub_model.march`, then `march --check --lemma-test lib/channels/pubsub_model.march` (from a directory containing only this file; see the `march-lang` skill's note on `--lemma-test`).
  - Expected: no `lemma_unproved`; property tests report no counterexample.
  - When a lemma won't prove, follow the `march-lang` "When a lemma won't prove" table. Never weaken the statement.
- [ ] **Step 3: Add `cap verified` and re-check.** Run `forge check`. Expected: clean.
- [ ] **Step 4: Example tests** (`test_pubsub_model.march`):
  - `mlive(msubscribe(msubscribe([], 1), 2)) == [1, 2]`
  - `mlive(munsubscribe(msubscribe(msubscribe([], 1), 2), 1)) == [2]`
  - `ranges(0, 1100, 512) == [(0, 512), (512, 1024), (1024, 1100)]`
  - `ranges(5, 5, 512) == []`
  - Run: `forge test --filter="PubSubModel"`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(pubsub): verified model with exactly-once, exclusion and partition lemmas"`

### Task B3: `TopicSubs`, the copy-on-write subscriber snapshot

**Files:**
- Create: `lib/channels/topic_subs.march` (`mod Bastion.TopicSubs`)
- Test: `test/test_topic_subs.march`

**Interfaces:**
- Consumes: `Bastion.PubSubModel` (B2), only in the test.
- Produces:
  - `type Slot(f) = Live(Int, f) | Dead`
  - `type Subs(f) = Subs(Array.PVec(Slot(f)), Int, Int, Int)`, holding (slots, live_count, dead_count, generation)
  - `empty() : Subs(f)`
  - `add(s : Subs(f), id : Int, f : f) : (Subs(f), {Int | _ >= 0})` (returns the new slot position)
  - `remove(s : Subs(f), id : Int, pos : {Int | _ >= 0}, gen : Int) : Subs(f)`
    - When `gen` matches, it is an O(log n) `Array.set`.
    - When stale (compaction happened), it falls back to a linear search by id.
  - `maybe_compact(s : Subs(f)) : Subs(f)` (compacts when dead > live && dead > 64)
  - `live_count(s : Subs(f)) : {Int | _ >= 0}`
  - `slot_count(s : Subs(f)) : {Int | _ >= 0}`
  - `generation(s : Subs(f)) : Int`
  - `fold_range(s : Subs(f), lo : {Int | _ >= 0}, hi : {Int | _ >= lo}, acc : b, g : b -> Int -> f -> b) : b`
  - `to_model(s : Subs(f)) : List(Bastion.PubSubModel.MSlot)` (test bridge)
- Ids are allocated by the caller from `Vault.incr` and are strictly increasing, so `add` always appends.

- [ ] **Step 1: Write the model-based property test.**
  - Generator: `Gen.list(Gen.one_of([...]))` of ops `Add | Remove(k) | Compact`.
  - Fold the ops over both `TopicSubs` and `PubSubModel`, then assert `PubSubModel.mlive(TopicSubs.to_model(s))` equals the model's `mlive`.
  - Also assert `live_count(s) == List.length(mlive(...))`.
  - Use `Check.all(gen, prop)`.
  - Plus a unit test: 10_000 adds, then 9_000 removes, gives `slot_count < 2_000` after `maybe_compact`.
- [ ] **Step 2: Run.** `forge test --filter="TopicSubs"`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement `Bastion.TopicSubs`** on `Array.PVec`: `Array.push` for add, `Array.set` for remove, a rebuild for compaction that bumps generation. Refinements as in Interfaces.
- [ ] **Step 4: Run.** `forge check && forge test --filter="TopicSubs"`. Expected: PASS.
- [ ] **Step 5: Run `forge refine --infer --diff`** for the file and apply it. Commit: `git commit -m "feat(pubsub): TopicSubs copy-on-write snapshot, model-checked against PubSubModel"`

### Task B4: PubSub on TopicSubs with a single writer per topic and parallel delivery

**Files:**
- Modify: `lib/channels/pubsub.march` (rewrite internals; keep every current public fn)
- Test: `test/test_pubsub_scale.march`; extend `test/test_runtime_state.march` only if an existing assertion changes

**Interfaces:**
- Consumes: `Bastion.TopicSubs` (B3), `Bastion.PubSubModel.ranges` (B2) for chunking.
- Produces (new):
  - `type Subscription = Subscription(String, Int, Int, Int)` (topic, id, pos, gen)
  - `Bastion.PubSub.subscribe_handle(topic : String, send_fn : String -> String -> () needs c) : Subscription`
  - `Bastion.PubSub.unsubscribe_handle(sub : Subscription) : Unit`
- Keeps: `subscribe`, `unsubscribe`, `unsubscribe_all`, `broadcast`, `broadcast_from`, `subscriber_count`, `has_subscribers`.
  - The string-`sub_id` functions map to handles through a side table keyed by `sub_id`.
  - `unsubscribe_all` scans only that side table.
  - `subscriber_count` becomes O(1) via `live_count`.
- Storage:
  - Vault `_bastion_pubsub_topics` maps topic → `Subs(String -> String -> ())`.
  - Vault `_bastion_pubsub_locks` holds a per-topic writer lock.
  - Vault `_bastion_pubsub_ids` holds the id counter.

- [ ] **Step 1: Write the failing tests** (`test_pubsub_scale.march`):
  - (a) **Exactly once.** 2_000 subscribers each count deliveries into a `Vault.incr` cell; after one `broadcast`, every cell is 1. This size crosses the 512 threshold, so delivery is parallel.
  - (b) **`broadcast_from` exclusion.** The excluded subscriber's cell stays 0 and the others are 1.
  - (c) **Concurrent subscribe** (Review Focus 2). 8 tasks via `Task.async` each subscribe 500 to one topic; afterwards `subscriber_count == 4000`. Then the same 8 tasks unsubscribe concurrently; afterwards it is 0 and the topic key is gone (Review Focus 5).
  - (d) **Slow subscriber** (Review Focus 1). One `send_fn` sleeps 200 ms via `Task.await_ms` on a never-finishing task; the other 1_999 subscribers' deliveries complete before it does. Record a timestamp per cell.
  - (e) **Other topics aren't scanned.** 1_000 subscribers on topic A and 1 on topic B; broadcasting to B invokes exactly one `send_fn`.
  - Run: `forge test --filter="PubSubScale"`. Expected: (a), (b), (e) pass on today's code; (c), (d) and the key-removal check fail.
- [ ] **Step 2: Implement the writer discipline.**
  - `Vault.put_new(locks, topic, 1)` acquires the lock. If it's taken, `task_yield()` and retry.
  - With the lock held: read → `TopicSubs.add/remove/maybe_compact` → `Vault.set` the new snapshot (or `Vault.drop` when `live_count == 0`) → `Vault.drop(locks, topic)`.
  - This replaces `Vault.update`, which is not atomic (see `march_extras.c` `march_vault_update`).
- [ ] **Step 3: Implement delivery.**
  - Read the snapshot once.
  - At or under 512 live subscribers: `fold_range` over all slots on the calling task.
  - Otherwise: `PubSubModel.ranges(0, slot_count, chunk)`, with workers capped at `sys_cpu_count()` by merging adjacent ranges. One `Authority.must(Task.async(...))` per worker, then `Task.await_many`.
  - `broadcast_from` skips the excluded id inside `fold_range`, matching the model's `mexcept`.
  - Add `needs IO.Spawn` to `mod Bastion.PubSub`.
- [ ] **Step 4: Run.** `forge check && forge test --filter="PubSub"` (covers the old and new tests). Expected: PASS.
- [ ] **Step 5: Run `forge refine --infer --diff`**, apply it, and commit: `git commit -m "perf(pubsub): topic-indexed snapshots, single writer per topic, parallel delivery"`

### Task B5: Islands send one shared frame per (topic, module)

**Files:**
- Modify: `lib/islands/island_socket.march` (`subscribe_island`, `render_cached`, `handle_one` init/destroy, `unsubscribe_store`, store entry)
- Create: `lib/islands/json_escape.march` (`mod Bastion.JsonEscape`, SIMD fast path)
- Modify: `priv/js/march-islands.js`; regenerate `lib/islands/island_runtime_js.march` with `python3 scripts/gen_island_runtime.py`
- Test: `test/test_islands_dataflow.march`, `test/test_json_escape.march`

**Interfaces:**
- Consumes: `Bastion.PubSub.subscribe_handle` / `unsubscribe_handle` (B4).
- Produces:
  - Wire frame `{"type":"push","topic":T,"module":M,"html":H,"state":S}`. It has no `island` field, so its bytes are identical for every subscriber.
  - The client applies it to every instance whose `channelTopic == T && moduleName == M`.
- Produces:
  - Per connection, one subscription per (topic, module), refcounted by the islands that use it. The store keeps `List(((String, String), (Subscription, Int)))`.
  - Destroying the last island for a key unsubscribes.
  - Close unsubscribes every handle (Review Focus 3).
- Produces: `Bastion.JsonEscape.quote(s : String) : String`, byte-identical to `Json.to_string(Json.encode_string(s))`.

- [ ] **Step 1: Write the failing tests.**
  - (a) Two islands of module `Board` on topic `t` in one connection hold **one** PubSub subscription (`subscriber_count("t") == 1`). Destroying one keeps it at 1; destroying both makes it 0.
  - (b) **Shared bytes.** The frame string the cache returns is `==` across two connections for the same push.
  - (c) **Escape equivalence.** `JsonEscape.quote(s) == Json.to_string(Json.encode_string(s))` via `Check.all` over `Gen.string`, plus fixed cases: `""`, `"\n\t\r"`, a `"` and a `\`, 15-, 16- and 17-byte ASCII strings, a 4 KB HTML string, and UTF-8 `"é漢🙂"`.
  - (d) **Abrupt close.** Calling `unsubscribe_store` on a store holding three handles leaves `subscriber_count == 0` (Review Focus 3).
  - Run: `forge test --filter="IslandSocket"` and `--filter="JsonEscape"`. Expected: FAIL.
- [ ] **Step 2: Implement `JsonEscape.quote`.**
  - Fast path: convert with `Bytes.to_u8_arr(Bytes.from_string(s))`, then walk 16 bytes at a time with `Simd.load_u8x16`.
  - A chunk needs escaping when either is true:
    - `Simd.any_u8x16(Simd.lt_u8x16(v, Simd.splat_u8x16(32)))` (control characters);
    - `eq` against the splats of `"` (34) or `\` (92).
  - If no chunk needs escaping, return `"\"" ++ s ++ "\""`. Otherwise fall back to `Json.encode_string`.
  - Refinements: chunk index `{Int | _ >= 0}`.
- [ ] **Step 3: Speed gate for the SIMD path.**
  - Bench 100k `quote` calls on (i) the 4 KB HTML, which needs no escaping, and (ii) the multi-line HTML from `test_islands_dataflow`.
  - If `quote` is not at least 20% faster than `Json.encode_string` on (i), keep `JsonEscape.quote` but make it call `Json.encode_string` directly, and record the numbers in the commit message.
- [ ] **Step 4: Implement shared push frames and refcounted subscriptions** in `island_socket.march`, and handle `push` in `march-islands.js`'s `_handleMessage`, calling `onServerUpdate` for each matching instance. Then regenerate the bundled runtime.
- [ ] **Step 5: Run.**
  - Run: `forge check && forge test --filter="IslandSocket" && forge test --filter="bundled island runtime" && forge test --filter="JsonEscape"`, then `node --check priv/js/march-islands.js`.
  - Expected: all pass.
- [ ] **Step 6: Commit.** `git commit -m "perf(islands): one shared push frame per topic+module, refcounted subscriptions, SIMD JSON escape"`

### Task B6: ChannelServer uses subscription handles

**Files:**
- Modify: `lib/channels/channel_server.march` (~lines 146 and 214)
- Test: existing channel tests (`forge test --filter="Channel"`), plus one new test.

**Interfaces:**
- Consumes: `subscribe_handle` / `unsubscribe_handle` (B4).
- Produces: ChannelServer's per-connection loop state keeps its `List(Subscription)`. Close unsubscribes exactly those, and `PubSub.unsubscribe_all` is no longer called.

- [ ] **Step 1: Write the test.** One connection joins 3 topics and closes; afterwards each topic's `subscriber_count` is 0. Run it. Expected: PASS on today's code. This test guards the refactor rather than failing first.
- [ ] **Step 2: Refactor** to handles.
- [ ] **Step 3: Run.** `forge check && forge test --filter="Channel"`. Expected: PASS.
- [ ] **Step 4: Commit.** `git commit -m "refactor(channels): exact unsubscribe via PubSub handles"`

### Task B7: Use `send_queued` (blocked on a March release containing Part A)

**Files:**
- Modify: `.march-version`, `forge.lock` (toolchain bump)
- Modify: `lib/islands/island_socket.march` (`subscribe_island` send_fn), `lib/channels/channel_server.march` (push path)
- Test: `test/test_pubsub_scale.march` case (d) tightened.

**Interfaces:**
- Consumes: `WebSocket.send_queued` (A2).
- Behaviour: a broadcast `send_fn` calls `send_queued`. On `false` it closes that socket with code 1013 `"send queue full"`, and the connection's `ws_loop` cleans up through its normal Close arm.

- [ ] **Step 1: Bump the toolchain** to the release containing A1 and A2, then run `forge check && forge test`. Expected: all pass.
- [ ] **Step 2: Tighten test (d).** A socket whose peer never reads gets closed with 1013, and every other subscriber still receives all frames.
- [ ] **Step 3: Switch both `send_fn`s** to `send_queued` and run `forge test`. Expected: PASS.
- [ ] **Step 4: Commit.** `git commit -m "perf(ws): broadcasts use non-parking send_queued; close slow clients with 1013"`

### Task B8: Scale benchmark in the repo, plus the 1M run

**Files:**
- Create: `bench/ws_scale/island_bench.march`, `bench/ws_scale/load.py`, `bench/ws_scale/run.sh`, `bench/ws_scale/README.md`. Port these from `/private/tmp/claude-502/s/663637751030/scratchpad/islandbench/`, using `with_max_connections` from B1 instead of the raw HttpServer limit.
- Modify: `specs/performance.md` (results table)

- [ ] **Step 1: Port the harness.** `run.sh BIN N` prints JSON with `kb_per_conn`, `server_fanout_ms`, `all_received_ms` and `us_per_conn`.
- [ ] **Step 2: macOS sweep on the Part A toolchain** at N = 8k, 20k, 50k and 100k. The client is limited to about 63k source ports per destination, so above 60k run two client processes against two server ports, or bind to loopback aliases.
  - Pass if:
    - 100k connect with no failures;
    - `kb_per_conn ≤ 40`;
    - `us_per_conn` at 100k ≤ 5 on a 14-core M3 Max.
- [ ] **Step 3: Document the Linux 1M procedure** in `README.md`:
  - `ulimit -n 2000000`;
  - `fs.nr_open` and `fs.file-max` ≥ 2.1M;
  - `net.ipv4.ip_local_port_range=1024 65535`;
  - 16 client source IPs;
  - `net.core.somaxconn=65535`;
  - `MARCH_HTTP_EVLOOP=1`.
- [ ] **Step 4: Run 1M on a Linux box** with at least 32 GB RAM and 16 cores, and record RSS, `kb_per_conn` and fan-out time in `specs/performance.md`. If no box is available, record the 100k numbers and the extrapolation, marked as an extrapolation.
- [ ] **Step 5: Commit.** `git commit -m "bench: WebSocket scale harness and results"`

### Task B9: Reproducible 1M run on DigitalOcean (Terraform + Ansible)

Goal: anyone with a DigitalOcean token can stand up the server and load-generator droplets, deploy the B8 harness, tune the kernel, run a sweep up to 1M, collect results and tear everything down, using a handful of documented commands.

**Files:**
- Create: `bench/ws_scale/deploy/terraform/{main.tf,variables.tf,outputs.tf,versions.tf,inventory.tftpl}`
- Create: `bench/ws_scale/deploy/ansible/{site.yml,ansible.cfg,group_vars/all.yml}`, plus roles `tune` (kernel/limits), `march` (toolchain), `server` (build and run the bench app), `loadgen` (client).
- Create: `bench/ws_scale/deploy/Makefile`, `bench/ws_scale/deploy/README.md`
- Modify: `bench/ws_scale/README.md` (link to deploy/)

**Interfaces:**
- Consumes: B8's `island_bench.march`, `load.py`, `run.sh`, and its JSON result keys (`kb_per_conn`, `server_fanout_ms`, `all_received_ms`, `us_per_conn`).
- Produces (Make targets, run from `bench/ws_scale/deploy/`):
  - `make up`: `terraform apply`, then write the Ansible inventory.
  - `make provision`: `ansible-playbook site.yml`.
  - `make bench N=1000000 PUSHES=10`: run the sweep and leave results on the server.
  - `make results`: copy the results JSON into `bench/ws_scale/results/<timestamp>/`.
  - `make down`: `terraform destroy`.
  - `make all` runs up, provision, bench and results, and prints a reminder that droplets keep billing until `make down`.
- Produces (Terraform variables, with defaults):
  - `do_token` (sensitive, from `DIGITALOCEAN_TOKEN`), `ssh_key_fingerprints` (list, required), `region = "nyc3"`;
  - `server_size = "m-4vcpu-32gb"`, `client_size = "c-8"`, `client_count = 4`, `image = "ubuntu-24-04-x64"`;
  - `allowed_ssh_cidr` (required; no `0.0.0.0/0` default);
  - `march_ref` (git ref of the March toolchain to build; default: the release tag that contains A1 and A2, or the `perf/ws-green-threads` branch until it ships).
- Network: every droplet sits in a new VPC. A firewall allows SSH only from `allowed_ssh_cidr`, and allows the bench ports only from inside the VPC. Load traffic uses private IPs.

**Decisions:**
- **Getting past the ~64k port limit per destination:** the server listens on `K = 16` ports, one HttpServer per port serving the same app, so one client IP can open about 16 × 60k connections. `island_bench.march` accepts a port list; add that if B8 didn't. `load.py` processes spread across server ports, and each droplet runs `nproc` processes. If running several HttpServers in one process turns out not to be possible, fall back to `client_count = ceil(N / 60_000)` droplets, and record which approach was used.
- **Tuning** (`tune` role, applied to every host):
  - sysctls (in `/etc/sysctl.d/90-ws-scale.conf`):
    - `fs.nr_open = fs.file-max = 2_200_000`;
    - `net.ipv4.ip_local_port_range = 1024 65535`;
    - `net.core.somaxconn = 65535`, `net.ipv4.tcp_max_syn_backlog = 65535`;
    - `net.core.netdev_max_backlog = 65535`;
    - `net.ipv4.tcp_mem` sized to 50% of RAM;
    - `net.ipv4.tcp_rmem`/`tcp_wmem = 4096 16384 4194304`.
  - limits: `nofile 2_100_000` in limits.d, and `LimitNOFILE=2100000` in the server's systemd unit.
- **March toolchain:** build from source at `march_ref`. Find out whether the march repo has a Linux install path (an install script or release tarball), use it if so, and record the approach in deploy/README.md. Pin every version (OCaml/opam switch, dune, March ref).
- **Server:** a systemd unit `ws-bench.service` with `MARCH_HTTP_EVLOOP=1`. It runs as a non-root `bench` user and logs to the journal. `run.sh` records peak RSS from `/proc/<pid>/status` (`VmHWM`).
- **Results JSON:** B8's keys, plus `n`, `droplet sizes`, `march_ref`, `bastion_commit`, `kernel` and `server_rss_peak_kb`.
- **Secrets:** no token or IP in committed files. `terraform.tfvars` and the state files are git-ignored, and `terraform.tfvars.example` is committed.

- [ ] **Step 1: Write the Terraform** and run `terraform fmt -check && terraform init -backend=false && terraform validate`. Expected: valid. If terraform isn't installed locally, say so in the report and check the HCL with `tflint` or a careful read instead. Never run `apply`: it creates billed resources and needs the user's token.
- [ ] **Step 2: Write the Ansible roles** and run `ansible-playbook --syntax-check site.yml` and `ansible-lint` (via `uvx` if not installed). Expected: no errors.
- [ ] **Step 3: Local smoke test of the server and loadgen roles** against a disposable local Ubuntu 24.04 target, if one is available (Docker or a VM): provision, then `make bench N=2000` against it. If no target is available, say so; the user's first real run is then the integration test, and README gets a "first run" checklist.
- [ ] **Step 4: README.** Cover:
  - prerequisites (DO account, token, SSH key, terraform ≥ 1.6, ansible-core ≥ 2.16);
  - estimated hourly cost of the default fleet;
  - the commands in order;
  - how to read the results;
  - tear-down, and a warning about forgotten droplets;
  - troubleshooting (connection resets at the 64k-port limit, `EMFILE`, conntrack — the firewall role must not enable conntrack on the bench ports, or set `nf_conntrack_max` ≥ 2.2M).
- [ ] **Step 5: shellcheck** every script, then commit: `git commit -m "bench: Terraform + Ansible to reproduce the 1M WebSocket run on DigitalOcean"`

---

## Order and dependencies

- **A1 → A2:** this runtime PR series can start now.
- **B1:** independent; can start now.
- **B2 → B3 → B4 → B5 / B6:** can start now on v0.9.0.
- **B7:** needs a March release containing A1 and A2.
- **B8:** after A2 and B5. Step 4 needs a Linux box.
- **B9:** after B8. Running it needs the user's DigitalOcean token; this plan only writes and validates it.
