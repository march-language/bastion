#!/bin/sh
# Generate an app with `forge bastion.new` and check, build and test it against
# this tree. Run from the repository root.
set -eu
root=$(pwd)
work=$(mktemp -d)

forge bastion.new ci_app
mv ci_app "$work/ci_app"
cd "$work/ci_app"

# The template names the bastion release a new app depends on: this one.
version=$(sed -n 's/^version *= *"\(.*\)"/\1/p' "$root/forge.toml" | head -1)
grep -qx "bastion = \"$version\"" forge.toml || {
  echo "new apps should depend on bastion $version (lib/forge/scaffold.march)" >&2
  exit 1
}

sed -i.bak "s|^bastion = .*|bastion = { path = \"$root\" }|" forge.toml
cp "$root/.march-version" .
# Calls that hand bastion capturing callbacks: see the file.
cp "$root/ci/callback_captures.march" lib/
forge deps
forge check
forge build
forge test

# The home page's counter runs on the island runtime. The app has no copy of it,
# so the running app has to serve Bastion's.
.march/build/debug/ci_app > "$work/server.log" 2>&1 &
server=$!
trap 'status=$?; kill "$server" 2>/dev/null || true; exit $status' EXIT
waited=0
until curl -fsS -o "$work/islands.js" http://127.0.0.1:4000/_bastion/islands.js 2>/dev/null; do
  waited=$((waited + 1))
  # macOS checks a new binary on first launch, which can take a while.
  if [ "$waited" -ge 90 ] || ! kill -0 "$server" 2>/dev/null; then
    echo "the app did not serve /_bastion/islands.js (waited ${waited}s)" >&2
    cat "$work/server.log" >&2
    exit 1
  fi
  sleep 1
done
echo "served /_bastion/islands.js after ${waited}s"
for marker in 'Idiomorph' 'data-march-island' '__bastionWasm = new WasmBridge'; do
  grep -qF "$marker" "$work/islands.js" || {
    echo "/_bastion/islands.js is missing part of the island runtime ($marker)" >&2
    exit 1
  }
done
