#!/usr/bin/env bash
# test/test_http3.sh — a Bastion server with Bastion.with_http3. The same
# requests get the same answers over HTTP/1.1, HTTP/2 and HTTP/3, a rate limit
# tells HTTP/3 clients apart, and Chromium moves to HTTP/3 by itself and still
# opens WebSockets. Also: an app without with_http3 links no QUIC, and one that
# has it but no certificate does not start. Standalone:
#
#   bash test/test_http3.sh
#
# Needs OpenSSL 3.5 or later (MARCH_OPENSSL_PREFIX=DIR names one that is not
# the system's), aioquic (H3_PYTHON names a python that has it), curl with
# HTTP/2, and playwright with Chromium. Without one of them that part prints
# SKIP; H3_REQUIRE=1 makes that a failure. MARCH_BIN names the compiler;
# default: the toolchain in .march-version.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
TOOLCHAIN="$(head -1 "$root/.march-version" | tr -d '[:space:]')"
MARCH_BIN="${MARCH_BIN:-$HOME/.march/versions/$TOOLCHAIN/bin/march}"
python="${H3_PYTHON:-python3}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/bastion_h3.XXXXXX")"
pid=""
cleanup() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$tmp"; }
trap cleanup EXIT INT TERM
status=0
fail() { echo "FAIL $*"; status=1; }
skip() { echo "SKIP $*"; [ "${H3_REQUIRE:-0}" = 1 ] && status=1; }

DEPOT_LIB="${DEPOT_LIB:-$(find "$HOME"/.march/cas/deps/depot/[0-9]*/lib -maxdepth 0 -type d 2>/dev/null | sort -V | tail -1 || true)}"
dirs="$(find "$root/lib" -type d | tr '\n' ':')"
[ -n "$DEPOT_LIB" ] && dirs="$dirs$(find "$DEPOT_LIB" -type d | tr '\n' ':')"
compile() { MARCH_LIB_PATH="$dirs" "$MARCH_BIN" --compile -o "$tmp/$1" "$2" > "$tmp/$1.log" 2>&1; }

echo "=== Compiling h3_server and h2_server ($MARCH_BIN) ==="
compile h2_server "$here/http2/h2_server.march" & h2=$!
if ! compile h3_server "$here/http3/h3_server.march"; then
  wait "$h2"
  if grep -q '^march: HttpServer.http3 is used, but' "$tmp/h3_server.log"; then
    skip "$(grep '^march: HttpServer.http3 is used' "$tmp/h3_server.log")"; exit "$status"
  fi
  grep -v '^\[lib\]' "$tmp/h3_server.log" | tail -30
  echo "FAIL: compile"; exit 1
fi
wait "$h2" || { grep -v '^\[lib\]' "$tmp/h2_server.log" | tail -30; echo "FAIL: compile"; exit 1; }

quic='nghttp3|ngtcp2|march_h3_conn'
nm "$tmp/h2_server" > "$tmp/h2.sym"; nm "$tmp/h3_server" > "$tmp/h3.sym"
# The second look is the control: the same names are found where they are.
if grep -qE "$quic" "$tmp/h2.sym"; then fail "an app without with_http3 links QUIC"
elif ! grep -qE "$quic" "$tmp/h3.sym"; then fail "no QUIC in the app that has with_http3: the check above sees nothing"
else echo "ok   an app without with_http3 links no QUIC"; fi

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost -keyout "$tmp/key.pem" -out "$tmp/cert.pem" 2>/dev/null \
  || { echo "FAIL: openssl could not make a certificate"; exit 1; }
spki=$(openssl x509 -in "$tmp/cert.pem" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64)
mkdir "$tmp/static"
printf 'body { color: red }\n' > "$tmp/static/app.css"

free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
port=$(free_port); http_port=$(free_port)
export PORT="$port" HTTP_PORT="$http_port" STATIC="$tmp/static"
perl -e 'alarm 20; exec @ARGV' "$tmp/h3_server" > "$tmp/nocert.log" 2>&1
if grep -q 'http3 needs a certificate' "$tmp/nocert.log"; then echo "ok   without a certificate the server says so and stops"
else fail "without a certificate:"; tail -5 "$tmp/nocert.log"; fi

echo "=== server: :$port, TCP and UDP ==="
CERT="$tmp/cert.pem" KEY="$tmp/key.pem" "$tmp/h3_server" > "$tmp/server.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.1; done

if ! curl --version | grep -q HTTP2; then skip "requests: this curl has no HTTP/2 support"
elif ! "$python" -c 'import aioquic' 2>/dev/null; then skip "requests: $python has no aioquic"
else "$python" "$here/http3/client.py" "$port" "$tmp/cert.pem" || status=1; fi

if ! node -e "require('playwright')" 2>/dev/null; then skip "browser: no playwright"
else node "$here/http3/browser.cjs" "$port" "$spki" || status=1; fi

if ! kill -0 "$pid" 2>/dev/null; then fail "the server died"; fi
if [ "$status" -ne 0 ]; then echo "--- server log ---"; tail -20 "$tmp/server.log"; fi
[ "$status" -eq 0 ] && echo "PASS"
exit "$status"
