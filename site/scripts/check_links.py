#!/usr/bin/env python3
"""Check that every local link in the built site leads somewhere.

Run from site/ after `forge run`: python3 scripts/check_links.py
"""
import sys
from html.parser import HTMLParser
from pathlib import Path

OUT = Path("out").resolve()


class Page(HTMLParser):
    def __init__(self, path):
        super().__init__()
        self.links, self.ids = [], set()
        self.feed(path.read_text(encoding="utf-8"))

    def handle_starttag(self, tag, attrs):
        for name, value in attrs:
            if name == "id":
                self.ids.add(value)
            elif name in ("href", "src"):
                self.links.append(value or "")


pages = {path: Page(path) for path in OUT.rglob("*.html")}
problems = [] if pages else ["out/ has no pages: run `forge run` first"]
for path, page in pages.items():
    for link in page.links:
        if link.startswith(("http://", "https://", "mailto:")):
            continue
        name, _, fragment = link.partition("#")
        target = (path.parent / name).resolve() if name else path
        if link in ("", "#") or link.startswith("about:") or not target.is_file():
            problems.append(f"{path.relative_to(OUT)}: broken link {link!r}")
        elif fragment and target in pages and fragment not in pages[target].ids:
            problems.append(f"{path.relative_to(OUT)}: no such heading {link!r}")

print("\n".join(problems) or f"{len(pages)} pages, every local link works")
sys.exit(bool(problems))
