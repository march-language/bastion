# Bastion vs Axum, Fastify and Phoenix: CPU per request

Measured 2026-12-12 on one Mac. Bastion runs on March `main` @ `f0db296d`,
the commit `.march-version` pins, with Depot 0.8.1. That commit includes the
Vault change (march-language/march#1490) and partials rendering into their
caller's buffer (march-language/march#1492).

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
| `/json` total | 28.8 | 33.4 | **28.6** | 40.0 |
| ↳ user | 2.6 | 8.6 | 2.6 | 14.4 |
| ↳ kernel | 26.1 | 24.9 | 26.1 | 25.5 |
| `/db` total | 65.7 | 76.3 | **83.8** | 90.2 |
| ↳ user | 5.9 | 19.0 | 16.8 | 32.3 |
| ↳ kernel | 59.8 | 57.3 | 66.9 | 58.0 |
| `/fortunes` total | 67.7 | 84.3 | **90.1** | 100.3 |
| ↳ user | 8.6 | 25.6 | 21.9 | 40.2 |
| ↳ kernel | 59.1 | 58.6 | 68.2 | 60.1 |

Throughput and memory, against one core:

| | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| `/json` requests/s | 27,568 | 27,895 | 27,465 | 24,198 |
| `/db` requests/s | 13,244 | 13,318 | 12,866 | 10,765 |
| `/fortunes` requests/s | 13,274 | 12,037 | 12,660 | 9,499 |
| RSS under load | 8 MB | 94–150 MB | 5–13 MB | 96–104 MB |

All four servers ran back to back in one window, two rounds each, with the
machine's load average at about 5 throughout; the two rounds agreed within
about 3 µs. Earlier the same day, before the Vault change, Bastion's `/db`
was 88–91 µs; a run on a quieter machine measured 77–78. Machine load moves
every number a few µs, so compare servers only within one run.

`/queries`, from an earlier run the same day (March `616e7dae`):

| | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| Total per request | 713 | 829 | 774 | 890 |
| Cost of each extra query | ~34 | ~40 | ~36 | ~42 |

Bastion's per-query cost on a held connection is close to Axum's. Its extra
`/db` cost is paid once per request, at the pool and the handoff between
threads.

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
- **Kernel time on `/db`** is 9–10 µs above every other server. A request is
  read on the event-loop thread, and its handler and Depot's pool actor run on
  the scheduler thread, so the two threads wake each other several times per
  request. Resuming handlers on the event loop
  (`MARCH_HTTP_HANDLER_RESUME=loop`) was about 10 µs worse, because the pool
  actor still runs on the scheduler thread. Closing the gap means running a
  request's handler, its pool and its socket I/O on one thread: a runtime
  redesign, not more tuning.
- **`/json`, partials and memory** are at or close to Axum's level.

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

| | Axum | Fastify | Bastion | Bastion before #1492 | Phoenix |
|---|---|---|---|---|---|
| `/partials` total | **35.0** | 87.3 | **37.4** | 67.9 | 180.3 |
| ↳ user | 9.7 | 61.4 | 12.6 | 40.9 | 141.9 |
| ↳ kernel | 25.4 | 26.0 | 24.7 | 27.1 | 38.4 |
| `/json` user, same run | 2.6 | 8.6 | 2.6 | 2.6 | 14.4 |
| **Rendering** (user CPU above `/json`) | **~7** | ~53 | **~10** | ~38 | ~128 |
| Requests/s | 27,609 | 11,634 | 27,248 | 14,921 | 4,803 |
| RSS | 8 MB | 150 MB | 13 MB | 5.5 MB | 102 MB |

Each server ran all its routes in one process, so the RSS here is after the
`/db` and `/fortunes` runs; Bastion's was 5.4 MB after `/json` alone.

### Where the rendering time goes

From Time Profiler, in µs per request:

- **Axum (~7):** Askama compiles the whole page, macros included, into one
  function that writes into a single growing `String`. The time goes to
  `fmt::write`, buffer growth (`realloc`) and escaping (0.4).
- **Bastion (~10, was ~38):** since march-language/march#1492 the whole
  page renders into one buffer, through the layout, its slot, the card loop
  and every partial, so `IOList.to_string` returns that buffer without
  copying. What's left is `march_hb_render` walking each template's parts,
  escaping (one pass, into a worst-case reservation), copying the literal
  text and the price partial's `int_to_string`. Before #1492:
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

The ~3 µs still between Bastion and Axum is per-part bookkeeping in
`march_hb_render`, escaping, and number formatting in the price partial.
