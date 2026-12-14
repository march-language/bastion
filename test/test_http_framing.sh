#!/usr/bin/env bash
# test/test_http_framing.sh — the HTTP/1.1 request framing Bastion's server
# relies on (RFC 9112, march-language/march#1505 and #1511). A request whose
# length a proxy in front could read differently (Transfer-Encoding beside
# Content-Length, two different Content-Lengths, whitespace before a colon, a
# bare LF in a value, a malformed chunk, ...) must get a 400 (501 for a
# transfer coding the server does not decode) and a closed connection, never
# a second response for bytes that were meant as a body. A well-formed
# chunked body is decoded. Standalone:
#
#   bash test/test_http_framing.sh
#
# Builds test/http_framing/framing_server.march with the toolchain named in
# .march-version (override: MARCH_BIN) and runs
# test/http_framing/framing_client.py against it.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
TOOLCHAIN="$(head -1 "$root/.march-version" | tr -d '[:space:]')"
MARCH_BIN="${MARCH_BIN:-$HOME/.march/versions/$TOOLCHAIN/bin/march}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/http_framing.XXXXXX")"
bin="$tmp/framing_server"
pid=""
cleanup() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$tmp"; }
trap cleanup EXIT INT TERM

echo "=== Compiling framing_server ($MARCH_BIN) ==="
if ! "$MARCH_BIN" --compile -o "$bin" "$here/http_framing/framing_server.march" > "$tmp/build.log" 2>&1; then
  tail -30 "$tmp/build.log"
  echo "FAIL: compile"; exit 1
fi

status=0
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
echo "=== server on :$port ==="
PORT="$port" "$bin" > "$tmp/server.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.1; done
if ! python3 -I "$here/http_framing/framing_client.py" "$port"; then
  status=1
  echo "--- server log ---"; tail -20 "$tmp/server.log"
fi
kill -0 "$pid" 2>/dev/null || { echo "FAIL: server died"; status=1; }
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=""

if [ "$status" = 0 ]; then echo "PASS: test_http_framing"; else echo "FAIL: test_http_framing"; fi
exit "$status"
