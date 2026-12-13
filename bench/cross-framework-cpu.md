# Bastion vs Axum, Fastify and Phoenix: CPU per request

Measured 2026-12-12 on one Mac. Bastion runs on March `main` @ `616e7dae`
plus the Vault change in march-language/march#1490, with Depot 0.8.1.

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
| `/json` total | 29.2 | 34.2 | **29.0** | 40.8 |
| ↳ user | 2.6 | 8.8 | 2.7 | 14.9 |
| ↳ kernel | 26.6 | 25.5 | 26.3 | 25.9 |
| `/db` total | 64.6 | 74.4 | **85.5** | 89.9 |
| ↳ user | 5.8 | 18.4 | 18.4 | 32.7 |
| ↳ kernel | 58.8 | 56.1 | 67.2 | 57.3 |
| `/fortunes` total | 66.8 | 83.6 | **89.8** | 98.5 |
| ↳ user | 8.4 | 25.3 | 23.1 | 40.5 |
| ↳ kernel | 58.4 | 58.3 | 66.8 | 58.0 |

Throughput and memory, against one core:

| | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| `/json` requests/s | 27,346 | 27,714 | 27,342 | 23,712 |
| `/db` requests/s | 13,400 | 13,592 | 13,168 | 10,772 |
| `/fortunes` requests/s | 13,332 | 11,974 | 13,226 | 9,708 |
| RSS under load | 8 MB | 94–138 MB | 5–13 MB | 96–100 MB |

Earlier the same day, before the Vault change, Bastion's `/db` was 88–91
µs; a later run on a quieter machine measured 77–78. Machine load moves
every number a few µs, so compare servers only within one run.

`/queries`, from the earlier run on the same day:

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

- **User CPU on `/db`** is now level with Fastify's and far below Phoenix's.
  march-language/march#1490 cut system `malloc` calls per `/db` request from
  90 to 13, and clock reads from 65 to 20.
- **Kernel time on `/db`** is 9–11 µs above every other server. A request is
  read on the event-loop thread, and its handler and Depot's pool actor run on
  the scheduler thread, so the two threads wake each other several times per
  request. Resuming handlers on the event loop
  (`MARCH_HTTP_HANDLER_RESUME=loop`) was about 10 µs worse, because the pool
  actor still runs on the scheduler thread. Closing the gap means running a
  request's handler, its pool and its socket I/O on one thread: a runtime
  redesign, not more tuning.
- **`/json` and memory** are already at Axum's level.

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

Measured 2026-12-12 with the same setup, on route `/partials`. There's no
database involved. Bastion ran on March `main` @ `616e7dae`.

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
| Bastion | functions returning `~H"""…"""` (an IOList), nested with `${child(x)}`, and `IOList.to_string` at the end |
| Axum | Askama macros, called with `{% call %}`, in one template |
| Fastify | Eta templates registered with `loadTemplate`, nested with `include()` |
| Phoenix | HEEx function components with `attr`, `:for`, `:if` and a slot for the layout |

The outputs are byte-identical between Bastion and Fastify (15,245 bytes).
They also match Axum's (15,265 bytes; Askama writes numeric entities such as
`&#60;`) and Phoenix's (17,105 bytes) once entities are decoded and HEEx's
`phx-r` markers are removed. HEEx adds `phx-r` to each component's root tags
even without LiveView.

### Results: µs of server CPU per request

| | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|
| `/partials` total | **35.1** | 86.7 | 67.9 | 184.3 |
| ↳ user | 9.6 | 59.7 | 40.9 | 145.6 |
| ↳ kernel | 25.6 | 27.0 | 27.1 | 38.8 |
| `/json` user, same run | 2.7 | 8.9 | 2.6 | 14.9 |
| **Rendering** (user CPU above `/json`) | **~7** | ~51 | **~38** | ~131 |
| Requests/s | 27,494 | 10,685 | 14,921 | 4,694 |
| RSS | 8 MB | 150 MB | 5.5 MB | 104 MB |

### Where the rendering time goes

From Time Profiler, in µs per request:

- **Axum (~7):** Askama compiles the whole page, macros included, into one
  function that writes into a single growing `String`. The time goes to
  `fmt::write`, buffer growth (`realloc`) and escaping (0.4).
- **Bastion (~38):**
  - `march_html_render` ~17: builds each partial's IOList and escapes its
    fields (escaping is about 6 of that).
  - Flattening the finished IOList tree with `IOList.to_string` ~12:
    walking the tree, copying, then freeing every node.
  - The `price` partial ~4 (`int_to_string` and concatenation).
  - The rest is list mapping and refcounting.
  - Every partial allocates its own IOList, so a page of 50 cards builds a
    tree of several hundred nodes, then flattens and frees it.
- **Fastify (~51):** Eta's compiled template functions as JIT-compiled
  JavaScript, with each `include()` called through Eta's template lookup.
- **Phoenix (~131):**
  - Erlang code ~62;
  - garbage collection ~43;
  - sending the iodata response ~21: `gen_tcp` sizes the list and converts
    it to an iovec.

  Its kernel time is also ~12 µs higher than the others, because the response
  goes out as a `writev` with many small segments.

### What would close Bastion's gap to Axum

Most of Bastion's ~31 µs over Axum comes from building an IOList tree and
then flattening it:

- **Send the IOList directly.** Writing the response straight from the
  IOList, instead of flattening it to a String and copying that into the
  response buffer, would remove one copy and one large allocation.
- **Render into one buffer.** When a partial's result goes straight into its
  parent's `${…}`, the compiler could have the child write into the parent's
  buffer instead of returning an IOList. That's Askama's model, and it
  removes the per-partial allocations, the tree walk and the frees. It's a
  compiler change to how `~H` lowers.
