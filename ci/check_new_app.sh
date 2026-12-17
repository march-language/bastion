#!/bin/sh
# Generate, build, test, and run a production release. Run from the repo root.
set -eu
root=$(pwd -P)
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

sh ci/setup_new_app.sh "$work" ci_app
cd "$work/ci_app"
cp "$root/ci/callback_captures.march" lib/
forge check
forge test
forge bastion.release --dockerfile

# Start from the packaged directory so the smoke test checks packaged assets.
cd _build/release/ci_app
test -f Dockerfile
MARCH_ENV=production BASTION_HOST=127.0.0.1 PORT=4100 bin/ci_app > "$work/server.log" 2>&1 &
server=$!
waited=0
until curl -fsS -o "$work/health" http://127.0.0.1:4100/health 2>/dev/null; do
  waited=$((waited + 1))
  # macOS checks a new binary on first launch, which can take a while.
  if [ "$waited" -ge 90 ] || ! kill -0 "$server" 2>/dev/null; then
    echo "the release did not serve /health (waited ${waited}s)" >&2
    cat "$work/server.log" >&2
    exit 1
  fi
  sleep 1
done
grep -qF '{"status":"ok"}' "$work/health"
css_url=http://127.0.0.1:4100/css/app.css
curl -fsS -D "$work/css-get-headers" -o "$work/app.css" "$css_url"
cmp "$work/app.css" priv/static/css/app.css

# A custom method lets curl capture any bytes the server sends after the
# HEAD headers. Read until close so the representation length is advisory.
curl -fsS --max-time 5 --http1.1 --request HEAD --ignore-content-length \
  -H 'Connection: close' -D "$work/css-head-headers" -o "$work/css-head-body" "$css_url"
test ! -s "$work/css-head-body"
content_length() {
  awk 'tolower($1) == "content-length:" { sub(/\r$/, "", $2); print $2 }' "$1"
}
expected_length=$(wc -c < "$work/app.css" | tr -d '[:space:]')
test "$(content_length "$work/css-get-headers")" = "$expected_length"
test "$(content_length "$work/css-head-headers")" = "$expected_length"
echo "HEAD /css/app.css sent one Content-Length of $expected_length bytes and an empty body"
curl -fsS http://127.0.0.1:4100/_bastion/islands.js > "$work/islands.js"
for marker in 'Idiomorph' 'data-march-island' '__bastionWasm = new WasmBridge'; do
  grep -qF "$marker" "$work/islands.js" || {
    echo "/_bastion/islands.js is missing part of the island runtime ($marker)" >&2
    exit 1
  }
done
echo "Release served /health, /css/app.css, and /_bastion/islands.js"
