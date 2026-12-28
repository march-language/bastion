---
title: Performance
description: CPU time per request for Bastion, Axum, Fastify and Phoenix on four routes.
---

# Performance

How much server CPU one request costs, measured beside three other frameworks. These numbers are from 13 December 2026, on one Mac.

## CPU per request

In microseconds. Lower is better.

| Route | What it does | Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|---|---|
| `/json` | sends a small JSON message | 28.9 | 33.7 | **28.4** | 40.2 |
| `/db` | runs one query, sends JSON | 67.4 | 76.9 | **83.9** | 92.1 |
| `/fortunes` | runs one query, renders an HTML table | 69.9 | 84.2 | **91.9** | 100.4 |
| `/queries` | runs 20 queries in turn | 719.6 | 818.6 | **768.3** | 870.2 |

- Bastion used less CPU than Phoenix on every route.
- Axum was cheapest wherever the database was involved.
- With one query, Fastify was about 7 µs cheaper than Bastion. Each further query costs Bastion less, so it pulls ahead of Fastify from about four queries per request.

## Memory under load

| Axum | Fastify | Bastion | Phoenix |
|---|---|---|---|
| 8 MB | 94–175 MB | 5–14 MB | 97–105 MB |

## How it was measured

- Each server ran on one core of a 14-core Apple Silicon Mac, with the database and the load generator on the same machine.
- Load came from `wrk -t2 -c32`, with a 3 second warm-up and 8 seconds measured. The tables show the mean of two rounds.
- The database's own CPU isn't counted. It was about 37–39 µs per query for every server.
- Logging was off everywhere.

Much of each number is the operating system moving bytes over the loopback network, which costs every server about the same. On Linux, or over a real network, expect different totals. The [full write-up](https://github.com/march-language/bastion/blob/main/bench/cross-framework-cpu.md) has versions, setup and a breakdown of where the time goes.
