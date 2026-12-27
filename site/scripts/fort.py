#!/usr/bin/env python3
"""Draw the star fort: partials/fort.svg (hero) and static/favicon.svg (mark).

Run from site/ after changing the drawing: python3 scripts/fort.py
Both files are committed, so building the site doesn't need Python.
"""
from math import cos, pi, sin
from pathlib import Path

CX, CY = 400, 400
SIDES = 6
# One corner of the plan, as (angle, distance): where the curtain wall ends, the
# shoulder of the arrowhead bastion, its tip, and back.
BASTION = [(-8, .755), (-12.5, .835), (0, 1), (12.5, .835), (8, .755)]


def outline(corner=BASTION):
    """Unit coordinates of a plan. A wall, not a corner, faces the bottom."""
    angles = [(60 * k + turn, scale) for k in range(SIDES) for turn, scale in corner]
    return [(scale * cos(a * pi / 180), scale * sin(a * pi / 180)) for a, scale in angles]


def plan(radius, cx=CX, cy=CY, corner=BASTION):
    return "M" + "L".join(f"{cx + x * radius:.1f} {cy + y * radius:.1f}" for x, y in outline(corner)) + "Z"


def hexagon(radius, cx=CX, cy=CY):
    return plan(radius, cx, cy, [(0, 1)])


def hachures(inner, outer):
    """Short strokes down the slope outside the walls, as on engraved plans."""
    pts, out = outline(), []
    for i, (x0, y0) in enumerate(pts):
        x1, y1 = pts[(i + 1) % len(pts)]
        steps = max(2, round(((x1 - x0) ** 2 + (y1 - y0) ** 2) ** .5 * inner / 9))
        for s in range(steps):
            t = s / steps
            x, y = x0 + (x1 - x0) * t, y0 + (y1 - y0) * t
            far = outer if s % 2 else inner + (outer - inner) * .5
            out.append(f"M{CX + x * inner:.1f} {CY + y * inner:.1f}L{CX + x * far:.1f} {CY + y * far:.1f}")
    return "".join(out)


# Name, drawing function, radius, and how far the bottom wall is from the middle.
WALLS = [
    ("Session.load", plan, 316, 316 * .755 * cos(22 * pi / 180)),
    ("CSRF.protect", plan, 230, 230 * .755 * cos(22 * pi / 180)),
    ("Router", hexagon, 122, 122 * cos(30 * pi / 180)),
]


def barracks():
    """Rows of small buildings behind the walls. The gate side stays clear."""
    out = []
    for k in range(SIDES):
        turn = 60 * k - 90
        if k == 3:
            continue
        for x in (-24, 24):
            out.append(f'<rect x="{x - 18}" y="-194" width="36" height="11" transform="translate({CX} {CY}) rotate({turn + 90})"/>')
    return "".join(out)


def hero():
    parts = [
        '<svg class="fort" viewBox="-20 20 840 780" role="img" aria-labelledby="fort-title">',
        '<title id="fort-title">Plan of a six-sided fort with a bastion at each corner. A road runs up through '
        'three walls, Session.load, CSRF.protect and Router, to a keep marked SignupForm.</title>',
        f'<path class="slope" d="{plan(388)}"/>',
        f'<path class="hachure" d="{hachures(388, 424)}"/>',
        f'<path class="moat" d="{plan(366)}"/>',
    ]
    for (_, draw, radius, _), ground in zip(WALLS, ["yard", "yard2", "court"]):
        parts.append(f'<path class="shade" d="{draw(radius, CX + 8, CY + 11)}"/>')
        parts.append(f'<path class="wall {ground}" d="{draw(radius)}"/>')
        parts.append(f'<path class="lit" d="{draw(radius)}"/>')
    parts.append(f'<g class="barrack">{barracks()}</g>')
    parts.append(f'<path class="road" d="M{CX} 800V{CY + 40}"/>')
    parts.append(f'<path class="shade" d="{hexagon(66, CX + 7, CY + 9)}"/>')
    parts.append(f'<path class="keep" d="{hexagon(66)}"/>')
    parts.append(f'<path class="roof" d="{hexagon(66)}M{CX - 66} {CY}H{CX - 57}M{CX + 57} {CY}H{CX + 66}"/>')
    parts.append(f'<text class="on-keep" x="{CX}" y="{CY + 6}" text-anchor="middle">SignupForm</text>')
    for name, _, _, drop in WALLS:
        y = CY + drop
        parts.append(f'<path class="gate" d="M{CX - 19} {y - 11:.1f}v22M{CX + 19} {y - 11:.1f}v22"/>')
        width = len(name) * 10.8 + 22
        parts.append(f'<g class="sign"><rect x="{CX + 30}" y="{y - 15:.1f}" width="{width:.0f}" height="30" rx="3"/>'
                     f'<text x="{CX + 41}" y="{y + 6:.1f}">{name}</text></g>')
    stop = CY + WALLS[1][3] + 22
    parts.append(f'<g id="runner" class="runner" style="--y:{stop:.0f}px"><circle r="12" cx="{CX}"/></g>')
    parts.append("</svg>")
    return "\n".join(parts) + "\n"


def favicon():
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
        f'<path fill="#c9304f" d="{plan(32, 32, 32)}"/>'
        f'<path fill="#fff" d="{hexagon(13, 32, 32)}"/></svg>\n'
    )


if __name__ == "__main__":
    Path("partials/fort.svg").write_text(hero(), encoding="utf-8")
    Path("static/favicon.svg").write_text(favicon(), encoding="utf-8")
    for name, _, _, drop in WALLS:
        print(f"{name}: a request turned back here stops at {CY + drop + 22:.0f}")
    print(f"keep: {CY + 74}")
