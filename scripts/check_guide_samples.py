#!/usr/bin/env python3
"""Check that the guides' code samples match real, compiled example files.

Usage: python3 scripts/check_guide_samples.py [ROOT]

For every guides/<topic>.md:
  - front matter has a title and a description
  - relative links point at files and headings that exist
  - each ```march or ```html block appears, ignoring common indentation, in
    one file under guides/examples/<topic>/
  - every example is somewhere ci/check_guides.sh compiles it from

Tag a deliberately broken sample ```march-error to skip it. ci/check_guides.sh
compiles the example files themselves.
"""
import re
import sys
import textwrap
from pathlib import Path

FENCE = re.compile(r"^\s*```\s*(\S*)")
CHECKED = ("march", "html")
LINK = re.compile(r"\[[^\]]*\]\(([^)\s]+)\)")


def normalize(lines):
    text = "\n".join(line.rstrip() for line in lines)
    return textwrap.dedent(text).split("\n")


def appears_in(block, source):
    want = normalize(block)
    size = len(want)
    return any(
        normalize(source[start:start + size]) == want
        for start in range(len(source) - size + 1)
    )


def example_files(examples):
    """Split a topic's files into those CI compiles and any it would miss."""
    compiled = set(examples.glob("*.march")) | set(examples.glob("test/*.march"))
    compiled |= set(examples.glob("src/**/*.march.html"))
    everything = {path for path in examples.rglob("*") if path.is_file()}
    return sorted(compiled), sorted(everything - compiled)


def anchors(guide):
    """The #fragments GitHub gives a guide's headings."""
    text = guide.read_text(encoding="utf-8")
    titles = re.findall(r"^#+ (.+)$", text, re.MULTILINE)
    return {re.sub(r"[^\w\- ]", "", t.lower()).strip().replace(" ", "-") for t in titles}


def front_matter(lines):
    if not lines or lines[0] != "---" or "---" not in lines[1:]:
        return {}
    end = lines.index("---", 1)
    pairs = (line.partition(":") for line in lines[1:end])
    return {key.strip(): value.strip() for key, _, value in pairs}


def check_guide(guide):
    """Yield (line number, reason) for each problem in one guide."""
    lines = guide.read_text(encoding="utf-8").splitlines()
    meta = front_matter(lines)
    for key in ("title", "description"):
        if not meta.get(key):
            yield 1, f"front matter needs a {key}"

    examples = guide.parent / "examples" / guide.stem
    compiled, missed = example_files(examples)
    sources = [path.read_text(encoding="utf-8").splitlines() for path in compiled]
    for path in missed:
        yield 1, f"CI never compiles examples/{path.relative_to(guide.parent / 'examples')}"

    tag, opened, block = None, 0, []
    for number, line in enumerate(lines, 1):
        fence = FENCE.match(line)
        if tag is None:
            if fence:
                tag, opened, block = fence.group(1), number, []
                continue
            for target in LINK.findall(line):
                if re.match(r"[a-z]+:", target):
                    continue
                name, _, fragment = target.partition("#")
                linked = guide.parent / name if name else guide
                if not linked.exists():
                    yield number, f"broken link: {target}"
                elif fragment and linked.suffix == ".md" and fragment not in anchors(linked):
                    yield number, f"no such heading: {target}"
        elif line.strip() == "```":
            if tag in CHECKED:
                if not sources:
                    yield opened, f"no examples in guides/examples/{guide.stem}"
                elif not any(appears_in(block, source) for source in sources):
                    yield opened, "sample does not match any example file"
            tag = None
        else:
            block.append(line)
    if tag is not None:
        yield opened, "code block is never closed"


def main():
    root = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    guides = sorted((root / "guides").glob("*.md"))
    if not guides:
        print(f"no guides found in {root / 'guides'}")
        return 1
    failed = False
    for guide in guides:
        for number, reason in check_guide(guide):
            print(f"{guide.relative_to(root)}:{number}: {reason}")
            failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
