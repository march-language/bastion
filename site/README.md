# The Bastion website

The landing page and documentation, built with [Sigil](https://github.com/march-language/sigil), March's static site generator. `.github/workflows/docs.yml` publishes it to <https://march-language.github.io/bastion/>, with the API docs under `api/`.

## Build it

```sh
cd site
forge deps
forge run                       # writes the site to out/
python3 scripts/check_links.py  # every local link must lead somewhere
```

To look at it, serve the folder and open <http://localhost:8000>:

```sh
python3 -m http.server -d out
```

Links are all relative, so `out/` works at any address, including a project page such as `march-language.github.io/bastion/`.

## Where things are

| To change | Edit |
|---|---|
| the landing page | `lib/landing.march` |
| a guide | `../guides/`, which the build copies |
| the overview, status or performance page | `pages/docs/` |
| the command reference | the `doc` lines in `../forge.toml` |
| the sidebar order | `lib/nav.march` |
| the page shell and sidebar | `lib/docs_layout.march` |
| colours, type and layout | `static/site.css` |
| the fort drawing and the logo | `scripts/fort.py`, then run it |

The build stops if a page isn't in `lib/nav.march`, or if a function quoted on the landing page no longer exists in the guides' examples.

The fonts are Hepta Slab, Figtree and JetBrains Mono, under the SIL Open Font License. Their licenses are in `static/fonts/`.
