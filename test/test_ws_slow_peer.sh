#!/usr/bin/env bash
# test/test_ws_slow_peer.sh — a WebSocket peer that stops reading during
# broadcasts must not delay anyone else (Bastion.WsSend over
# WebSocket.send_queued). Standalone, like the runtime's test_ws_sendq.sh:
#
#   bash test/test_ws_slow_peer.sh
#
# Builds test/ws_slow_peer/slow_peer_server.march with the toolchain named in
# .march-version (override: MARCH_BIN) and runs it with 10 reading island
# sockets and one slow socket (4 KB receive buffer, never read during the
# broadcasts) in the middle of the subscriber order, and 320 broadcasts of
# ~64 KB frames (about 20 MB per socket, well past the 1 MiB send queue cap
# plus kernel buffers). Each broadcast must reach every reader, in order,
# before the next is sent; the slow socket's queue hits the cap and it is
# aborted (WebSocket.abort, 1013), so its subscription and its WsLimit slot
# are gone by the end;
# read afterwards it yields a prefix of the pushes and then end of stream.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
TOOLCHAIN="$(head -1 "$root/.march-version" | tr -d '[:space:]')"
MARCH_BIN="${MARCH_BIN:-$HOME/.march/versions/$TOOLCHAIN/bin/march}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/ws_slow_peer.XXXXXX")"
bin="$tmp/slow_peer_server"
pid=""
cleanup() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; wait 2>/dev/null; rm -rf "$tmp"; }
trap cleanup EXIT INT TERM

DEPOT_LIB="${DEPOT_LIB:-$(find "$HOME"/.march/cas/deps/depot/[0-9]*/lib -maxdepth 0 -type d 2>/dev/null | sort -V | tail -1 || true)}"
dirs="$(find "$root/lib" -type d | tr '\n' ':')"
[ -n "$DEPOT_LIB" ] && dirs="$dirs$(find "$DEPOT_LIB" -type d | tr '\n' ':')"

echo "=== Compiling slow_peer_server ($MARCH_BIN) ==="
if ! MARCH_LIB_PATH="$dirs" "$MARCH_BIN" --compile -o "$bin" "$here/ws_slow_peer/slow_peer_server.march" > "$tmp/build.log" 2>&1; then
  grep -v '^\[lib\]' "$tmp/build.log" | tail -30
  echo "FAIL: compile"; exit 1
fi

status=0
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
echo "=== server on :$port ==="
PORT="$port" "$bin" > "$tmp/server.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.1; done
if ! python3 -I "$here/ws_slow_peer/slow_peer_client.py" "$port"; then
  status=1
  echo "--- server log ---"; tail -20 "$tmp/server.log"
fi
kill -0 "$pid" 2>/dev/null || { echo "FAIL: server died"; status=1; }
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=""

if [ "$status" = 0 ]; then echo "PASS: test_ws_slow_peer"; else echo "FAIL: test_ws_slow_peer"; fi
exit "$status"
