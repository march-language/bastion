#!/bin/sh
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd -P)
work=$(mktemp -d)
server=
cleanup() {
  if [ -n "$server" ]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 0' TERM INT

cd "$root"
sh ci/setup_new_app.sh "$work" browser_app
cd "$work/browser_app"
cp "$root/e2e/fixtures/client_counter.march" islands/
cp "$root/e2e/fixtures/client-islands.html" priv/static/
forge bastion.release > "$work/release.log" 2>&1 || {
  cat "$work/release.log" >&2
  exit 1
}

cd _build/release/browser_app
MARCH_ENV=production BASTION_HOST=127.0.0.1 PORT=4101 bin/browser_app &
server=$!
wait "$server"
