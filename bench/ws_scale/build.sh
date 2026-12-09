#!/usr/bin/env bash
# build.sh [OUT]   -- compile island_bench.march into OUT (default: ./island_bench)
#
# Env overrides:
#   MARCH_BIN   path to the march compiler (default: ~/.march/versions/$TOOLCHAIN/bin/march)
#   TOOLCHAIN   toolchain dir name under ~/.march/versions (default: Bastion's .march-version pin)
#   DEPOT_LIB   depot library dir (default: newest semver ~/.march/cas/deps/depot/N.N.N/lib)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"
out="${1:-$here/island_bench}"
TOOLCHAIN="${TOOLCHAIN:-$(tr -d '[:space:]' < "$root/.march-version")}"
MARCH_BIN="${MARCH_BIN:-$HOME/.march/versions/$TOOLCHAIN/bin/march}"

if [ -z "${DEPOT_LIB:-}" ]; then
  DEPOT_LIB="$(find "$HOME"/.march/cas/deps/depot/[0-9]*/lib -maxdepth 0 -type d 2>/dev/null | sort -V | tail -1 || true)"
fi
dirs="$(find "$root/lib" -type d | tr '\n' ':')"
[ -n "${DEPOT_LIB:-}" ] && dirs="$dirs$(find "$DEPOT_LIB" -type d | tr '\n' ':')"

rm -f "$out"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
if ! MARCH_LIB_PATH="$dirs" "$MARCH_BIN" --compile -o "$out" "$here/island_bench.march" > "$log" 2>&1; then
  grep -v '^\[lib\]' "$log" >&2
  echo "build failed: compiler exited non-zero" >&2
  exit 1
fi
grep -v '^\[lib\]' "$log" | grep -B1 -A8 'ERROR' || true
[ -x "$out" ] || { echo "build failed: $out not produced" >&2; exit 1; }
ls -la "$out"
