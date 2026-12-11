#!/usr/bin/env bash
# test/test_ws_panic.sh — a WebSocket handler that panics must give back its
# connection slot (WsLimit) and drop its PubSub subscriptions. Standalone:
#
#   bash test/test_ws_panic.sh
#
# Builds test/ws_panic/panic_server.march with the toolchain named in
# .march-version (override: MARCH_BIN) and runs test/ws_panic/panic_client.py
# against it: on the channel socket and on the island socket, connections
# whose handler panics (handle_in / island update) must leave the server up,
# lower the endpoint's slot count and the topic's subscriber count by exactly
# the panicked connections, keep broadcasts reaching the survivors, and leave
# no per-connection record behind; LIMIT + 5 panics in a row must not fill
# the limit; and a render that panics on a channel_push payload broadcast to
# more than 512 island subscribers (delivery workers) closes only the
# sender's connection. This has to be a compiled server: under the forge --test harness
# a panic jumps to the harness, not to the handler's try_finally.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
TOOLCHAIN="$(head -1 "$root/.march-version" | tr -d '[:space:]')"
MARCH_BIN="${MARCH_BIN:-$HOME/.march/versions/$TOOLCHAIN/bin/march}"
LIMIT="${LIMIT:-5}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/ws_panic.XXXXXX")"
bin="$tmp/panic_server"
pid=""
cleanup() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$tmp"; }
trap cleanup EXIT INT TERM

DEPOT_LIB="${DEPOT_LIB:-$(find "$HOME"/.march/cas/deps/depot/[0-9]*/lib -maxdepth 0 -type d 2>/dev/null | sort -V | tail -1 || true)}"
dirs="$(find "$root/lib" -type d | tr '\n' ':')"
[ -n "$DEPOT_LIB" ] && dirs="$dirs$(find "$DEPOT_LIB" -type d | tr '\n' ':')"

echo "=== Compiling panic_server ($MARCH_BIN) ==="
if ! MARCH_LIB_PATH="$dirs" "$MARCH_BIN" --compile -o "$bin" "$here/ws_panic/panic_server.march" > "$tmp/build.log" 2>&1; then
  grep -v '^\[lib\]' "$tmp/build.log" | tail -30
  echo "FAIL: compile"; exit 1
fi

# The render-panic check holds 600 sockets open (client and server).
ulimit -n 4096 2>/dev/null || ulimit -n 2048 2>/dev/null || true
status=0
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
echo "=== server on :$port (limit $LIMIT) ==="
PORT="$port" LIMIT="$LIMIT" "$bin" > "$tmp/server.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.1; done
if ! python3 -I "$here/ws_panic/panic_client.py" "$port" "$LIMIT"; then
  status=1
  echo "--- server log ---"; tail -20 "$tmp/server.log"
fi
if ! kill -0 "$pid" 2>/dev/null; then
  echo "FAIL: server died"; status=1
  if [ "$(uname)" = Darwin ]; then
    echo "--- crash report ---"
    python3 -I "$here/ws_panic/crash_report.py" "$pid" "$(basename "$bin")" || true
  fi
fi
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=""

if [ "$status" = 0 ]; then echo "PASS: test_ws_panic"; else echo "FAIL: test_ws_panic"; fi
exit "$status"
