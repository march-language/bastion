#!/bin/sh
# Generate, build, test, and run a production release. Run from the repo root.
# Pass --published VERSION to use the exact public Forge package.
set -eu
case $# in
  0) published_version= ;;
  2)
    if [ "$1" != "--published" ] || [ -z "$2" ]; then
      echo "Usage: ci/check_new_app.sh [--published VERSION]" >&2
      exit 1
    fi
    published_version=$2
    ;;
  *) echo "Usage: ci/check_new_app.sh [--published VERSION]" >&2; exit 1 ;;
esac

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

if [ -n "$published_version" ]; then
  sh ci/setup_published_app.sh "$work" ci_app "$published_version"
  cd "$work/ci_app"
else
  sh ci/setup_new_app.sh "$work" ci_app
  cd "$work/ci_app"
  cp "$root/ci/callback_captures.march" lib/
  routes=$(forge bastion.routes)
  for path in / /about /health; do
    printf '%s\n' "$routes" | awk -v path="$path" '
      $1 == "GET" && $2 == path { found = 1 }
      END { exit !found }
    ' || { echo "GET $path missing from the generated app's route table" >&2; exit 1; }
  done
  forge bastion.routes --gen
  grep -q 'fn about_path() : String' lib/ci_app_routes.march

  forge check
  forge test

  # Register GET first so the wire check proves an explicit HEAD wins.
  router=lib/ci_app/router.march
  awk '
    { print }
    /Router\.get\("\/health"/ {
      print "    |> Router.get(\"/explicit-head\", fn conn -> HttpServer.text(conn, 200, \"hello march\"))"
      print "    |> Router.head(\"/explicit-head\", fn conn ->"
      print "         HttpServer.put_resp_header(conn, \"Content-Length\", \"11\")"
      print "         |> HttpServer.put_resp_header(\"X-CI-Route\", \"explicit-head\")"
      print "         |> HttpServer.text(200, \"unused HEAD body\"))"
    }
  ' "$router" > "$work/router-with-head.march"
  cp "$work/router-with-head.march" "$router"
fi
forge bastion.release --dockerfile

if [ -z "$published_version" ]; then
  # The audit passes a fresh app and catches a form route without CSRF checks.
  forge bastion.audit --code-only 2> "$work/audit.log" > "$work/audit" && grep -qx 'No problems found.' "$work/audit" || {
    tail -n 40 "$work/audit.log" "$work/audit" >&2
    exit 1
  }
  cp lib/ci_app.march "$work/ci_app.march"
  sed -e 's/CSRF\.protect/not_protected/' \
    -e 's/^  fn main(/  pfn not_protected(conn) do conn end\n\n&/' \
    "$work/ci_app.march" > lib/ci_app.march
  sed 's/^    |> Router\.get("\/health"/    |> Router.post("\/save", fn conn -> health(conn))\n&/' \
    "$work/router-with-head.march" > "$router"
  code=0
  forge bastion.audit --code-only --json 2> "$work/audit.log" > "$work/audit" || code=$?
  if [ "$code" != 1 ] || ! grep -q '"rule":"no-csrf","severity":"error","place":"lib/ci_app/router.march:[0-9]*, CiApp.Router.build"' "$work/audit"; then
    echo "the audit missed an app without CSRF protection (exit $code)" >&2
    tail -n 40 "$work/audit.log" "$work/audit" >&2
    exit 1
  fi
  sed 's/^  fn main(/  pfn broken() : Int do nosuch() end\n\n&/' "$work/ci_app.march" > lib/ci_app.march
  code=0
  forge bastion.audit --code-only > "$work/audit" 2> "$work/audit.log" || code=$?
  if [ "$code" != 2 ] || ! grep -A 5 "it can't be audited" "$work/audit.log" | grep -q nosuch; then
    echo "the audit didn't say why it can't check a broken app (exit $code)" >&2
    tail -n 40 "$work/audit.log" "$work/audit" >&2
    exit 1
  fi
  cp "$work/ci_app.march" lib/ci_app.march
  cp "$work/router-with-head.march" "$router"
  echo "The audit passes a new app and fails one without CSRF protection"
fi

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
app_url=http://127.0.0.1:4100
curl -fsS -o "$work/app.css" "$app_url/css/app.css"
cmp "$work/app.css" priv/static/css/app.css
curl -fsS "$app_url/_bastion/islands.js" > "$work/islands.js"

content_length() {
  awk 'tolower($1) == "content-length:" { sub(/\r$/, "", $2); print $2 }' "$1"
}
check_head() {
  path=$1
  curl -fsS -D "$work/get-headers" -o "$work/get-body" "$app_url$path"
  # Use a custom method and read until close to catch any HEAD body bytes.
  curl -fsS --max-time 5 --http1.1 --request HEAD --ignore-content-length \
    -H 'Connection: close' -D "$work/head-headers" -o "$work/head-body" "$app_url$path"
  expected_length=$(wc -c < "$work/get-body" | tr -d '[:space:]')
  if [ -s "$work/head-body" ] ||
     [ "$(content_length "$work/get-headers")" != "$expected_length" ] ||
     [ "$(content_length "$work/head-headers")" != "$expected_length" ]; then
    echo "HEAD $path should send one Content-Length of $expected_length bytes and an empty body" >&2
    cat "$work/get-headers" "$work/head-headers" >&2
    return 1
  fi
  echo "HEAD $path sent one Content-Length of $expected_length bytes and an empty body"
}

if [ -z "$published_version" ]; then
  check_head /css/app.css
  check_head /about
  check_head /explicit-head
  grep -iq '^x-ci-route: explicit-head' "$work/head-headers"
  if grep -iq '^x-ci-route:' "$work/get-headers"; then
    echo "GET /explicit-head unexpectedly ran the HEAD handler" >&2
    exit 1
  fi
  options_status=$(curl -sS -X OPTIONS -D "$work/options-headers" -o /dev/null -w '%{http_code}' "$app_url/about")
  test "$options_status" = 405
  grep -iq '^allow: GET, HEAD' "$work/options-headers"
fi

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
if [ -n "$published_version" ]; then
  echo "Published release served /health, /css/app.css, and /_bastion/islands.js"
  exit 0
fi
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
