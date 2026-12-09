#!/usr/bin/env bash
# test/test_ws_slow_peer.sh — a WebSocket peer that stops reading during
# broadcasts must not delay anyone else (Bastion.WsSend over
# WebSocket.send_queued). Standalone, like the runtime's test_ws_sendq.sh:
#
#   bash test/test_ws_slow_peer.sh
#
# Builds test/ws_slow_peer/slow_peer_server.march with the toolchain named in
# .march-version (override: MARCH_BIN) and runs two scenarios against it, each
# with 10 reading island sockets and one slow socket (4 KB receive buffer) in
# the middle of the subscriber order, and 320 broadcasts of ~64 KB frames
# (about 20 MB per socket, well past the 1 MiB send queue cap plus kernel
# buffers). Each broadcast must reach every reader before the next is sent.
#
#   drain  (WS_CHECK_MS=600000) the slow peer reads nothing until the
#          broadcasts are done, then drains: it must get a prefix of the
#          pushes, in order, then Close(1013, "send queue full"); after the
#          Close handshake the server closes TCP and drops its subscription.
#   timer  (WS_CHECK_MS=1000) the slow peer never reads: the server must drop
#          its subscription within 5 s of the last broadcast and end its stream.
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
for mode in drain timer; do
  case "$mode" in drain) check=600000 ;; timer) check=1000 ;; esac
  port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
  echo "=== $mode: server on :$port, WS_CHECK_MS=$check ==="
  PORT="$port" WS_CHECK_MS="$check" "$bin" > "$tmp/server.$mode.log" 2>&1 &
  pid=$!
  for _ in $(seq 1 100); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.1; done
  if ! python3 -I "$here/ws_slow_peer/slow_peer_client.py" "$mode" "$port"; then
    status=1
    echo "--- server log ($mode) ---"; tail -20 "$tmp/server.$mode.log"
  fi
  kill -0 "$pid" 2>/dev/null || { echo "FAIL: server died during $mode"; status=1; }
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=""
done

if [ "$status" = 0 ]; then echo "PASS: test_ws_slow_peer"; else echo "FAIL: test_ws_slow_peer"; fi
exit "$status"
