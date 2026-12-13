# Bastion vs Axum, Fastify and Phoenix: CPU per request

Measured 2026-12-13 on one Mac. Bastion runs on March `main` @ `cb87e37e`,
the commit `.march-version` pins, with Depot 0.8.1. That commit includes the
Vault change (march-language/march#1490), partials rendering into their
caller's buffer (march-language/march#1492), buffered log writes
(march-language/march#1500; logging is off in these runs) and concatenated
Strings written into the buffer piece by piece (march-language/march#1501).

## Setup

- **Machine:** Apple Silicon, 14 cores, macOS 26.6. Everything
  ran on one machine over loopback: the server, Postgres and `wrk`.
- **One core per server:**

  | Server | Single-core setting |
  |---|---|
  | Bastion | `MARCH_NUM_SCHEDULERS=1 MARCH_HTTP_EVLOOP_THREADS=1` |
  | Axum | Tokio `current_thread` runtime |
  | Fastify | one Node process |
  | Phoenix | `+S 1:1 +SDcpu 1:1` |

- **Database pool:** 8 connections for every server.
- **Database:** Postgres 18.4 on port 55433, with `fsync=off` and
  `synchronous_commit=off`. It holds TechEmpower-style tables:
  - `world`: 10,000 rows;
  - `fortune`: 12 rows.
- **Load:** `wrk -t2 -c32`, a 3 s warm-up, then 8 s measured. Two rounds per
  server; the tables show the mean.
- **Metric:** server CPU time per request, from the change in the process's
  `ps` user and system time divided by the requests `wrk` completed. Postgres's
  own CPU is not included; it was about 37–39 µs per query for every server.
- **Logging** was off in every app.

Versions:

| Server | Stack |
|---|---|
| Axum | 0.8, Tokio 1.54, tokio-postgres 0.7 + deadpool-postgres 0.15, askama 0.16. Release build with LTO |
| Fastify | 5.12 on Node 26.7, `pg` 8.23, `eta` 4.6 |
| Phoenix | 1.8.15 on Elixir 1.20.5 / OTP 29, Bandit, Ecto SQL with raw `Repo.query!` |
| Bastion | Bastion `main`, Depot 0.8.1, `forge build --release` |

## Routes

| Route | What it does |
|---|---|
| `/json` | `{"message":"Hello, World!"}` |
| `/db` | one `SELECT id, randomnumber FROM world WHERE id = $1`, returned as JSON |
| `/fortunes` | all fortunes plus one added at request time, sorted, rendered as an escaped HTML table |
| `/queries` | 20 serial `world` queries on one checked-out connection |

Every server uses prepared statements: Depot's `Db.exec`, `prepare_cached`,
named `pg` queries and Ecto's `cache_statement`. Phoenix uses a minimal
endpoint, with only the router.

## Results: µs of server CPU per request

| Route | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| `/json` total | 28.9 | 33.7 | **28.4** | 40.2 |
| ↳ user | 2.7 | 8.8 | 2.5 | 14.7 |
| ↳ kernel | 26.2 | 24.9 | 25.9 | 25.5 |
| `/db` total | 67.4 | 76.9 | **83.9** | 92.1 |
| ↳ user | 6.3 | 19.2 | 16.5 | 33.2 |
| ↳ kernel | 61.2 | 57.7 | 67.4 | 59.0 |
| `/fortunes` total | 69.9 | 84.2 | **91.9** | 100.4 |
| ↳ user | 9.2 | 25.4 | 23.0 | 40.9 |
| ↳ kernel | 60.8 | 58.8 | 69.0 | 59.5 |
| `/queries` total | 719.6 | 818.6 | **768.3** | 870.2 |
| ↳ user | 46.5 | 176.6 | 87.2 | 223.6 |
| ↳ kernel | 673.1 | 642.1 | 681.1 | 646.7 |

Throughput and memory, against one core:

| | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| `/json` requests/s | 27,585 | 27,889 | 27,631 | 24,017 |
| `/db` requests/s | 12,998 | 13,229 | 12,866 | 10,540 |
| `/fortunes` requests/s | 13,062 | 12,054 | 12,803 | 9,538 |
| `/queries` requests/s | 1,252 | 1,229 | 1,255 | 1,121 |
| RSS under load | 8 MB | 94–175 MB | 5–14 MB | 97–105 MB |

All four servers ran back to back, two rounds each. Each server's run
started only once the machine's load average was below 7 (it was 5.6–6.7),
and the two rounds agreed within about 1 µs except Fastify's `/queries`
(813 and 824). Machine load moves every number a few µs, so compare servers
only within one run.

### `/json`: Bastion against Axum, 12 alternating rounds

In every run above Bastion's `/json` came out slightly below Axum's, but by
less than the 1 µs that rounds of one server differ by. To check whether
that edge is real, the two servers ran `/json` back to back in 12 more
rounds, swapping which went first each round so drifting machine load
favours neither. Each run started once the load average was below 7 (it
was 5.0–6.8).

| µs of server CPU per request | Axum | Bastion |
|---|---|---|
| Mean | 28.75 | **28.47** |
| Spread across rounds (sd) | 0.29 | 0.21 |
| Range | 28.3–29.1 | 28.1–28.8 |
| ↳ user | 2.7 | 2.6 |
| ↳ kernel | 26.1 | 25.9 |
| RSS under load | 7.8 MB | **5.4 MB** |

- **Bastion is about 1% cheaper.** It is lower by 0.28 µs per request on
  average (95% confidence interval 0.06–0.51 µs lower, paired t = 2.8):
  lower in 8 rounds, tied in 3, higher in 1.
- **The edge is small next to the kernel.** Both frameworks spend only
  about 2.6 µs per request in their own code; the other ~26 µs is macOS
  loopback, the same for both. Bastion's 0.28 µs splits into 0.11 µs of
  user CPU and 0.18 µs of kernel time.
- **Throughput can't separate them:** both stay near 27,500 requests/s,
  the loopback limit here.

### Cost per request vs. cost per query

`/db` is one query per request; `/queries` is 20 serial queries on one
checked-out connection. Taken together they split each server's cost into
a fixed part per request and a part per query, (`/queries` − `/db`) / 19:

| µs of server CPU | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| Per request, one query (`/db`) | 67.4 | 76.9 | 83.9 | 92.1 |
| Each extra query | 34.3 | 39.0 | **36.0** | 40.9 |
| ↳ user CPU | 2.1 | 8.3 | **3.7** | 10.0 |
| ↳ kernel | 32.2 | 30.8 | 32.3 | 30.9 |
| Estimated cost at 5 queries | 204.6 | 232.9 | **227.9** | 255.7 |
| Estimated cost at 10 queries | 376.1 | 427.9 | **407.9** | 460.2 |

- **Bastion's fixed cost per request is higher than Fastify's (by about
  7 µs) but each query is cheaper (by about 3 µs)**, so Bastion uses less
  CPU than Fastify from about 4 queries per request. At 20 queries it is
  about 50 µs cheaper. It is cheaper than Phoenix at every count, and Axum
  is cheapest at every count.
- **The framework's own work per query** is the user-CPU row. Bastion's is
  less than half of Fastify's and about a third of Phoenix's; only Axum's
  is lower. Kernel time per query is about the same for all four, because
  it is mostly macOS loopback.
- **Which matters more** depends on the page. Pages that run several
  queries are where the per-query cost dominates, and that is where Bastion
  leads Fastify and Phoenix. Bastion's extra fixed cost is paid once per
  request, at Depot's pool and the handoff between threads (see below), so
  a page that runs its queries concurrently or checks out the pool several
  times pays it more than once.
- **Not counted:** Postgres's own CPU, about 37 µs per query for every
  server, and network latency. On Linux or a real network card the kernel
  share is smaller, so the user-CPU row is the better guide there.

## Where the CPU goes on `/db`

The breakdown comes from on-CPU samples taken with Instruments' Time
Profiler (`xctrace`) during the load, bucketed by stack and scaled to
µs per request. These figures are from the run before the Vault change.

Every server does four socket operations per request: read the request,
send the query, read the reply, send the response. On macOS loopback
that costs about 57 µs whichever server does it:
- about 15–20 µs per send, because the kernel delivers the data to the
  receiving process within the sender's call;
- about 10 µs per receive.

The rest is each framework's own work:

| Above the socket floor | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| `/json` | 5.0 | 9.4 | 4.0 | 15.1 |
| `/db` | 8.9 | 19.2 | 30.7 | 33.0 |

How each spends it on `/db`:
- **Axum:** event polling 3.6, Postgres driver 1.3, allocation 1.0, clock 0.9,
  Hyper 0.7, Tokio 0.7, routing 0.5.
- **Fastify:** JavaScript execution 13.8 (Fastify, the `pg` driver and JSON,
  mostly JIT code and V8 property-lookup builtins), Node bindings 1.9,
  GC/allocation 1.5. `llhttp` parsing costs only 0.2.
- **Phoenix:** Elixir/Erlang code 8.8, GC/allocation 8.3, VM helpers 6.6,
  message passing 3.5 (DBConnection checkout), `gen_tcp` port I/O 2.3,
  ETS 1.4.
- **Bastion, before #1490:** `kevent` 9.0 (mostly the two threads sleeping
  and waking each other), allocation 6.5, scheduler and event loop 5.3,
  clock 3.5, Depot pool bookkeeping in Vault 3.4, HTTP 0.9, Postgres
  driver 0.7.

### Syscalls and context switches per `/db` request

Counted with an interposed library and `top`:

| | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| syscalls | 6.2 | 5.1 | 12.7 | 4.4 |
| ↳ `kevent` | 0.8 | 0.5 | 4.8 | 0.4 |
| ↳ `recv` returning `EAGAIN` | 0 | 0 | 1.0 | 0.02 |
| context switches | 1.0 | 0.1 | 2.5 | 0.4 |
| `/queries` syscalls | 67 | 51 | 149 | 48 |

Bastion's extra syscalls are cheap: an `EAGAIN` `recv` costs ~0.2 µs and a
failing `EV_DELETE` ~0.16 µs, about 0.5 µs per request in all. Its extra
kernel time comes from the context switches.

## What's left for Bastion

- **User CPU on `/db`** is now slightly below Fastify's and about half
  Phoenix's.
  march-language/march#1490 cut system `malloc` calls per `/db` request from
  90 to 13, and clock reads from 65 to 20.
- **Kernel time on `/db`** is 6–10 µs above every other server. A request is
  read on the event-loop thread, and its handler and Depot's pool actor run on
  the scheduler thread, so the two threads wake each other several times per
  request. Resuming handlers on the event loop
  (`MARCH_HTTP_HANDLER_RESUME=loop`) was about 10 µs worse, because the pool
  actor still runs on the scheduler thread. Closing the gap means running a
  request's handler, its pool and its socket I/O on one thread: a runtime
  redesign, not more tuning.
- **`/json`, partials and memory** are at or close to Axum's level. On
  `/json` Bastion is about 1% cheaper than Axum over 12 alternating rounds,
  and it uses less memory.

## Caveats

- **macOS loopback is expensive.** Sends are much cheaper on Linux and over a
  real network card, so there the framework's own share of the total is far
  larger. The "above the floor" numbers carry over between machines better
  than the totals.
- **Single core.** Every server ran on one core, under 32 connections.
- **Shared machine.** The client, the server and Postgres all ran on one Mac,
  which had other load at the time.
- **Profiler limits.** The profiler samples at 1 kHz and records user stacks
  only, so kernel time is credited to the syscall that entered the kernel.
  BEAM's and V8's JIT frames have no symbols, so their buckets are coarser.

## Rendering a page built from partials

Measured 2026-12-12 with the same setup, on route `/partials`, in the same
run as the tables above. There's no database involved. The first
measurement, on March `616e7dae`, before march-language/march#1492, is kept
for comparison.

### The page

All four servers render the same page:

- **Layout:** `<!DOCTYPE html>…<title>`, then the nav, `<main>` and the footer.
- **Nav partial:** loops over 5 links, with a conditional `class="active"`.
- **50 product cards.** Each card has:
  - a linked, escaped name and an escaped description; every fifth
    description is `A <b>great</b> "item" & more #N`;
  - a **price** partial that formats cents as `$12.34`;
  - a **tags** loop of 3 tag partials;
  - a **stock badge** partial, which is a conditional.
- **Footer partial.**

The data is a constant list of 50 items, built once at startup.

Each server uses its framework's normal idiom for partials:

| Server | Partials |
|---|---|
| Bastion | functions returning `~H"""…"""` (an IOList), nested with `${child(x)}`, a `List.map` loop for the cards, the layout taking the page body as an argument, and `IOList.to_string` at the end |
| Axum | Askama macros, called with `{% call %}`, in one template |
| Fastify | Eta templates registered with `loadTemplate`, nested with `include()` |
| Phoenix | HEEx function components with `attr`, `:for`, `:if` and a slot for the layout |

The outputs are byte-identical between Bastion and Fastify (15,245 bytes).
They also match Axum's (15,265 bytes; Askama writes numeric entities such as
`&#60;`) and Phoenix's (17,105 bytes) once entities are decoded and HEEx's
`phx-r` markers are removed. HEEx adds `phx-r` to each component's root tags
even without LiveView.

### Results: µs of server CPU per request

| | Axum | Fastify | Bastion | Bastion before #1501 | Bastion before #1492 | Phoenix |
|---|---|---|---|---|---|---|
| `/partials` total | **34.7** | 87.8 | **35.3** | 37.4 | 67.9 | 176.5 |
| ↳ user | 9.5 | 61.1 | 10.0 | 12.6 | 40.9 | 137.9 |
| ↳ kernel | 25.2 | 26.8 | 25.3 | 24.7 | 27.1 | 38.6 |
| `/json` user, same run | 2.7 | 8.8 | 2.5 | 2.6 | 2.6 | 14.7 |
| **Rendering** (user CPU above `/json`) | **~7** | ~52 | **~7.5** | ~10 | ~38 | ~123 |
| Requests/s | 27,792 | 11,579 | 27,539 | 27,248 | 14,921 | 4,913 |
| RSS | 8 MB | 161–175 MB | 11–14 MB | 13 MB | 5.5 MB | 102–105 MB |

The two "before" columns are from the earlier runs on March `f0db296d` and
`616e7dae`.

Each server ran all its routes in one process, so the RSS here is after the
`/db` and `/fortunes` runs; Bastion's was 5.4 MB after `/json` alone.

### Where the rendering time goes

From Time Profiler, in µs per request:

- **Axum (~7):** Askama compiles the whole page, macros included, into one
  function that writes into a single growing `String`. The time goes to
  `fmt::write`, buffer growth (`realloc`) and escaping (0.4).
- **Bastion (~7.5, was ~38):** since march-language/march#1492 the whole
  page renders into one buffer, through the layout, its slot, the card loop
  and every partial, so `IOList.to_string` returns that buffer without
  copying. Since march-language/march#1501 the price and link Strings
  (`"$" ++ int_to_string(cents / 100) ++ "." ++ cs`,
  `"/products/" ++ int_to_string(id)`) are written into it piece by piece
  instead of being built first. What's left is `march_hb_render` walking
  each template's parts (~3.4) and escaping (~2). Before #1492:
  - `march_html_render` ~17: built each partial's IOList and escaped its
    fields (escaping was about 6 of that).
  - Flattening the finished IOList tree with `IOList.to_string` ~12:
    walking the tree, copying, then freeing every node.
  - The `price` partial ~4 (`int_to_string` and concatenation).
  - Every partial allocated its own IOList, so a page of 50 cards built a
    tree of several hundred nodes, then flattened and freed it.
- **Fastify (~51):** Eta's compiled template functions as JIT-compiled
  JavaScript, with each `include()` called through Eta's template lookup.
- **Phoenix (~131):**
  - Erlang code ~62;
  - garbage collection ~43;
  - sending the iodata response ~21: `gen_tcp` sizes the list and converts
    it to an iovec.

  Its kernel time is also ~12 µs higher than the others, because the response
  goes out as a `writev` with many small segments.

### What closed Bastion's gap to Axum

Most of Bastion's ~31 µs over Axum came from building an IOList tree and
then flattening it. march-language/march#1492 adds a compiler pass that
renders a partial called in a `${…}` hole, a `List.map` loop of partials, an
`if`/`case` over templates, and a layout's body argument straight into the
caller's buffer. That is Askama's model: one buffer per page, no per-partial
allocations, no tree walk and no flattening copy. Bastion's
`.march.html` lowering (march-language/bastion#56) emits the shapes the pass
recognises, so templates written as files get the same treatment, except
that only one slot per component call renders in place; a second slot is
built separately and copied in.

march-language/march#1501 then took the price and link Strings out of the
picture: a String hole bound to a concatenation is written as its pieces,
with literals escaped at compile time and `int_to_string(n)` written as the
Int. That cut Bastion's user CPU on the page from 12.6 to 10.0 µs.

What's left between Bastion and Axum, about 0.5 µs, is `march_hb_render`'s
per-part loop and escaping. Keeping its write cursor in registers and a
two-digits-at-a-time integer formatter were both tried and were about
0.4 µs slower, so they were not kept.
