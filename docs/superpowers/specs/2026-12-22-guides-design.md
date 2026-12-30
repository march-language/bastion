# Bastion guides: design

**Date:** 2026-12-22
**Status:** awaiting approval

## Intent

Give Bastion the kind of docs popular web frameworks have. The first readers are
**newcomers to March**. Today they have a README, a generated API reference and
design specs that mix shipped and planned features.

After the first batch, a reader who has built for the web in another language,
but has never seen March, should be able to generate an app, add a page, and
handle a validated form.

## Goals

- Standalone topic guides, readable in order or looked up one at a time.
- Each guide explains the March it uses, briefly, where it first matters, and
  links to the March tour for depth.
- Every code sample compiles in CI.

## Non-goals for the first batch

- The message board tutorial. It can follow once the guides exist to link to.
- Publishing or a site theme.
- Postgres, auth, channels and WASM islands.
- Rewriting `specs/`, or changing the generated API reference.

## Anti-goals

- Documenting planned features as if they work.
- Requiring a database, or knowledge of Elixir or Phoenix, to follow along.

## Approaches

1. **One tutorial app, chapter by chapter.** Best continuity for newcomers, but
   poor for looking things up.
2. **Topic guides first (chosen).** Useful for lookup and quicker to extend, but
   normally assumes the language is known. The March primer (guide 2) and short
   language notes in each guide make up for that.

## First batch

| # | File in `guides/` | Covers | March introduced |
|---|-------------------|--------|------------------|
| – | `README.md` | Index, reading order, what is coming | – |
| 1 | `getting-started.md` | Install, generate, run, change a page | modules, functions |
| 2 | `march-for-web-developers.md` | Just enough March to read the rest | the primer itself |
| 3 | `project-structure.md` | What each generated file does | imports, `needs` |
| 4 | `request-lifecycle.md` | `Conn`, plugs, the pipeline | pipes, lambdas |
| 5 | `routing.md` | Methods, params, scopes, fallback | `match`, `Option` |
| 6 | `controllers.md` | Reading requests, sending responses, errors | `Result`, records |
| 7 | `templates.md` | `~H`, escaping, layouts, components | sigils, lists |
| 8 | `forms.md` | Forms, `Gate` validation, CSRF, flash | `Result` in practice |

**Later batches, in order**

1. Middleware, sessions, static assets, server islands, testing, deployment.
2. Depot (Postgres), auth, channels, caching, security, observability.

## Shape of a guide

1. What you'll be able to do, in a sentence or two.
2. The smallest working example.
3. Variations, one idea per section.
4. "March note" callouts for new syntax.
5. Common mistakes, with the actual compiler error where useful.
6. What to read next.

## Keeping samples honest

- Each guide's code lives in `guides/examples/<topic>.march`.
- `ci/check_guides.sh` typechecks every example, and fails if a `march` code
  block in a guide doesn't appear verbatim in that guide's example file.
- Deliberately broken snippets are tagged `march-error` and are not checked.
- APIs are taken from `lib/`, not from `specs/`.
- Commands and output in the guides come from actually running them.

## Constraints and first step

- **The toolchain must work first.** On this machine `forge deps` fails with a
  parse error in March's standard library, and generating an app then fails.
  Find the cause before writing. Any change to the installed toolchain gets
  asked about first.
- **Installation needs a real answer.** `.march-version` pins a `main` build,
  while March's install page gives readers the latest release. Guide 1 must name
  a combination that has been tested.
- `CLAUDE.md` says WASM islands can't be built yet, but CI has a Chromium test
  for them. Settle this before the islands guide; it doesn't affect this batch.

## Left to the builder

Wording, example domains, and how the check script matches blocks. Files are
plain Markdown with title and description front matter, so they can later be
published in the style of march-lang.org.
