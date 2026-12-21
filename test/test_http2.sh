#!/usr/bin/env bash
# test/test_http2.sh — a Bastion server with Bastion.with_tls, with_http2 and
# with_https_redirect serves HTTP/2 and HTTP/1.1 on one TLS port, redirects
# plain HTTP to it, and still accepts WebSocket upgrades. Standalone:
#
#   bash test/test_http2.sh
#
# Builds test/http2/h2_server.march with the toolchain named in
# .march-version (override: MARCH_BIN), makes a throwaway self-signed
# certificate with openssl, and drives the server with curl (which must
# support HTTP/2) and test/http2/ws_upgrade.py.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
TOOLCHAIN="$(head -1 "$root/.march-version" | tr -d '[:space:]')"
MARCH_BIN="${MARCH_BIN:-$HOME/.march/versions/$TOOLCHAIN/bin/march}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/bastion_h2.XXXXXX")"
bin="$tmp/h2_server"
pid=""
cleanup() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$tmp"; }
trap cleanup EXIT INT TERM

if ! curl --version | grep -q 'HTTP2'; then
  echo "FAIL: this curl has no HTTP/2 support"; exit 1
fi

DEPOT_LIB="${DEPOT_LIB:-$(find "$HOME"/.march/cas/deps/depot/[0-9]*/lib -maxdepth 0 -type d 2>/dev/null | sort -V | tail -1 || true)}"
dirs="$(find "$root/lib" -type d | tr '\n' ':')"
[ -n "$DEPOT_LIB" ] && dirs="$dirs$(find "$DEPOT_LIB" -type d | tr '\n' ':')"

echo "=== Compiling h2_server ($MARCH_BIN) ==="
if ! MARCH_LIB_PATH="$dirs" "$MARCH_BIN" --compile -o "$bin" "$here/http2/h2_server.march" > "$tmp/build.log" 2>&1; then
  grep -v '^\[lib\]' "$tmp/build.log" | tail -30
  echo "FAIL: compile"; exit 1
fi

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>/dev/null \
  || { echo "FAIL: openssl could not make a certificate"; exit 1; }

free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
port=$(free_port); http_port=$(free_port)
echo "=== server: https :$port, http :$http_port ==="
PORT="$port" HTTP_PORT="$http_port" CERT="$tmp/cert.pem" KEY="$tmp/key.pem" "$bin" > "$tmp/server.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do nc -z 127.0.0.1 "$port" 2>/dev/null && nc -z 127.0.0.1 "$http_port" 2>/dev/null && break; sleep 0.1; done

status=0
check() {  # name, got, want
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got [$2], want [$3]"; status=1; fi
}
url="https://localhost:$port/hello"
c=(curl -sS --cacert "$tmp/cert.pem" --resolve "localhost:$port:127.0.0.1")

check "HTTP/2 by ALPN, two requests on one connection" \
  "$("${c[@]}" --http2 -w ' %{http_version} %{num_connects}|' "$url" "$url")" \
  "hello https 2 1|hello https 2 0|"
check "HTTP/1.1 when the client asks for it" \
  "$("${c[@]}" --http1.1 -w ' %{http_version}' "$url")" \
  "hello https 1.1"
check "plain HTTP redirects to the HTTPS port" \
  "$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -H "Host: localhost:$http_port" "http://127.0.0.1:$http_port/hello?x=1")" \
  "301 https://localhost:$port/hello?x=1"
check "WebSocket upgrade over TLS gets HTTP/1.1" \
  "$(python3 -I "$here/http2/ws_upgrade.py" "$port" /chan)" \
  "http/1.1 HTTP/1.1 101 Switching Protocols"

if ! kill -0 "$pid" 2>/dev/null; then echo "FAIL: server died"; status=1; fi
if [ "$status" -ne 0 ]; then echo "--- server log ---"; tail -20 "$tmp/server.log"; fi
[ "$status" -eq 0 ] && echo "PASS"
exit "$status"
