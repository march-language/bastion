#!/usr/bin/env bash
# test/test_ws_keepalive.sh — a WebSocket whose peer vanishes (no FIN, no RST)
# must give back its connection slot (WsLimit) and drop its PubSub
# subscriptions. Standalone:
#
#   bash test/test_ws_keepalive.sh
#
# Bastion has no code for this: the March runtime sets TCP keepalive on every
# upgraded WebSocket (march-language/march#1470), the kernel declares the
# silent peer dead, the parked recv returns Close(1001), and the socket loops'
# Close path (ConnSubs.release, WsLimit.hold) cleans up. This test proves the
# whole chain on a compiled server.
#
# Builds test/ws_panic/panic_server.march (its /stats reports both endpoints'
# slot counts, both topics' subscriber counts and the per-connection records)
# with the toolchain named in .march-version (override: MARCH_BIN), starts it
# with MARCH_WS_KEEPALIVE_IDLE=2 _INTERVAL=1 _COUNT=2, and runs
# test/ws_keepalive/keepalive_client.py: a channel client joins a topic, an
# island client mounts a server-mode island, then iptables drops both
# clients' packets in both directions. Within 15 s every count must be back to
# its value from before the connects, and the server must still serve HTTP.
#
# Needs Linux (`ss`) and passwordless `sudo iptables`; anywhere else (macOS,
# a dev box without root) it prints SKIP and exits 0. CI runs it on Ubuntu
# with WSK_REQUIRE=1, which turns that SKIP into a failure, so a runner that
# lost sudo or iptables cannot pass it silently. Every inserted rule is
# written to a file first and deleted in an EXIT trap.
set -uo pipefail

if [ "$(uname -s)" != Linux ] || ! command -v ss >/dev/null 2>&1 \
   || ! sudo -n iptables -w -L -n >/dev/null 2>&1; then
  if [ -n "${WSK_REQUIRE:-}" ]; then
    echo "FAIL: test_ws_keepalive needs Linux + sudo iptables (WSK_REQUIRE is set)"
    exit 1
  fi
  echo "SKIP: needs Linux + sudo iptables"
  exit 0
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/.." && pwd)"
TOOLCHAIN="$(head -1 "$root/.march-version" | tr -d '[:space:]')"
MARCH_BIN="${MARCH_BIN:-$HOME/.march/versions/$TOOLCHAIN/bin/march}"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/ws_keepalive.XXXXXX")"
bin="$tmp/panic_server"
rules="$tmp/rules"            # one "CHAIN spec" per line, for cleanup
: > "$rules"
pid=""

# Delete every rule the client inserted (each as often as it is present), so
# a failed or interrupted run never leaves the runner dropping packets.
drop_rules() {
  [ -f "$rules" ] || return 0
  while read -r chain spec; do
    [ -n "$chain" ] || continue
    # shellcheck disable=SC2086
    while sudo -n iptables -w -C "$chain" $spec 2>/dev/null; do
      sudo -n iptables -w -D "$chain" $spec 2>/dev/null || break
    done
  done < "$rules"
}
cleanup() {
  drop_rules
  [ -n "$pid" ] && kill "$pid" 2>/dev/null
  wait 2>/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

DEPOT_LIB="${DEPOT_LIB:-$(find "$HOME"/.march/cas/deps/depot/[0-9]*/lib -maxdepth 0 -type d 2>/dev/null | sort -V | tail -1 || true)}"
dirs="$(find "$root/lib" -type d | tr '\n' ':')"
[ -n "$DEPOT_LIB" ] && dirs="$dirs$(find "$DEPOT_LIB" -type d | tr '\n' ':')"

echo "=== Compiling panic_server ($MARCH_BIN) ==="
if ! MARCH_LIB_PATH="$dirs" "$MARCH_BIN" --compile -o "$bin" "$here/ws_panic/panic_server.march" > "$tmp/build.log" 2>&1; then
  grep -v '^\[lib\]' "$tmp/build.log" | tail -30
  echo "FAIL: compile"; exit 1
fi

status=0
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])')
echo "=== server on :$port (keepalive idle 2 s, interval 1 s, count 2) ==="
env -u MARCH_WS_OS_THREADS \
  MARCH_WS_KEEPALIVE_IDLE=2 MARCH_WS_KEEPALIVE_INTERVAL=1 MARCH_WS_KEEPALIVE_COUNT=2 \
  PORT="$port" "$bin" > "$tmp/server.log" 2>&1 &
pid=$!
for _ in $(seq 1 100); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.1; done
if ! python3 -I -B "$here/ws_keepalive/keepalive_client.py" "$port" "$rules"; then
  status=1
  echo "--- server log ---"; tail -20 "$tmp/server.log"
fi
drop_rules
kill -0 "$pid" 2>/dev/null || { echo "FAIL: server died"; status=1; }
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null; pid=""

if [ "$status" = 0 ]; then echo "PASS: test_ws_keepalive"; else echo "FAIL: test_ws_keepalive"; fi
exit "$status"
