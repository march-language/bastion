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

# The audit has nothing to say about the code of a new app, and exits with 1 once
# a form can be sent from another site.
forge bastion.audit --code-only 2> "$work/audit.log" > "$work/audit" && grep -qx 'No problems found.' "$work/audit" || {
  tail -n 40 "$work/audit.log" "$work/audit" >&2
  exit 1
}
cp lib/ci_app.march "$work/ci_app.march"
sed -e 's/CSRF\.protect/not_protected/' \
  -e 's/^  pfn health(/  pfn not_protected(conn) do conn end\n\n&/' \
  -e 's/^    |> Router\.get("\/health"/    |> Router.post("\/save", fn conn -> health(conn))\n&/' \
  "$work/ci_app.march" > lib/ci_app.march
code=0
forge bastion.audit --code-only --json 2> "$work/audit.log" > "$work/audit" || code=$?
if [ "$code" != 1 ] || ! grep -q '"rule":"no-csrf","severity":"error","place":"lib/ci_app.march:[0-9]*, CiApp.build_router"' "$work/audit"; then
  echo "the audit missed an app without CSRF protection (exit $code)" >&2
  tail -n 40 "$work/audit.log" "$work/audit" >&2
  exit 1
fi
sed 's/^  pfn health(/  pfn broken() : Int do nosuch() end\n\n&/' "$work/ci_app.march" > lib/ci_app.march
code=0
forge bastion.audit --code-only > "$work/audit" 2> "$work/audit.log" || code=$?
if [ "$code" != 2 ] || ! grep -A 5 "it can't be audited" "$work/audit.log" | grep -q nosuch; then
  echo "the audit didn't say why it can't check a broken app (exit $code)" >&2
  tail -n 40 "$work/audit.log" "$work/audit" >&2
  exit 1
fi
cp "$work/ci_app.march" lib/ci_app.march
echo "The audit passes a new app and fails one without CSRF protection"

# Start from the packaged directory so the smoke test checks packaged assets.
cd _build/release/ci_app
test -f Dockerfile
SECRET_KEY_BASE=$(openssl rand -hex 64) MARCH_ENV=production BASTION_HOST=127.0.0.1 PORT=4100 bin/ci_app > "$work/server.log" 2>&1 &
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
# The dev endpoint must not exist in a release, even for a caller with the token.
# Without MARCH_ENV the app thinks it is in development, but it has no token.
token=$(openssl rand -hex 32)
no_dev_endpoint() {
  code=$(curl -s -o "$work/dev" -w '%{http_code}' -H "Authorization: Bearer $token" "http://127.0.0.1:$1/_bastion/dev/routes")
  if [ "$code" != 404 ]; then
    echo "the release answered /_bastion/dev/routes with $code" >&2
    exit 1
  fi
}
no_dev_endpoint 4100
kill "$server"; wait "$server" 2>/dev/null || true
for env in "MARCH_ENV=production BASTION_DEV_TOKEN=$token" "SMOKE_TEST=1"; do
  # shellcheck disable=SC2086  # each word is one variable
  env -u MARCH_ENV -u BASTION_DEV_TOKEN $env SECRET_KEY_BASE="$(openssl rand -hex 64)" \
    BASTION_HOST=127.0.0.1 PORT=4101 bin/ci_app > "$work/server.log" 2>&1 &
  server=$!
  waited=0
  until curl -fsS -o /dev/null http://127.0.0.1:4101/health 2>/dev/null; do
    waited=$((waited + 1))
    if [ "$waited" -ge 90 ] || ! kill -0 "$server" 2>/dev/null; then
      echo "the release did not start with ${env%%=*} (waited ${waited}s)" >&2
      cat "$work/server.log" >&2
      exit 1
    fi
    sleep 1
  done
  no_dev_endpoint 4101
  kill "$server"; wait "$server" 2>/dev/null || true
done
server=
echo "The release has no dev endpoint"
echo "Release served /health, /css/app.css, and /_bastion/islands.js"
