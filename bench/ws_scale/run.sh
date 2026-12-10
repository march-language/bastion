#!/usr/bin/env bash
# run.sh BIN N [PORTS] [LOAD_ARGS...]
#
#   BIN    server binary built by build.sh (path, default ./island_bench)
#   N      total WebSocket connections
#   PORTS  comma list of server ports (default 9901). One HttpServer per port.
#
# Env:
#   PROCS   client processes (default 1)
#   PUSHES  broadcasts to time (default 3)
#   SRC     first explicit source port for loopback runs (default 2000)
#   HOST    target host (default 127.0.0.1). If not loopback, no server is
#           started: the script only runs the load generator against it
#           (then SERVER_PID, if set, enables local RSS sampling).
#   SRC_IPS comma list of client source IPs (passed as --src-ips)
#   OUT     file to also write the JSON result into (default: results/<n>.json)
# Extra args after PORTS go straight to load.py. JSON result: last stdout line.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here" || exit 1
BIN="${1:-./island_bench}"; N="${2:?usage: run.sh BIN N [PORTS]}"; PORTS="${3:-9901}"
shift 3 2>/dev/null || shift $#
HOST="${HOST:-127.0.0.1}"
case "$HOST" in
  127.*|localhost) [ -x "$BIN" ] || { echo "server binary not found or not executable: $BIN (run ./build.sh)" >&2; exit 1; } ;;
esac
mkdir -p results
OUT="${OUT:-results/${N}.json}"

# Raise the fd limit as far as the system allows (server and client inherit it).
for lim in unlimited 2000000 1048576 262144 65536 10240; do
  ulimit -n "$lim" 2>/dev/null && break
done

extra=()
[ -n "${SRC_IPS:-}" ] && extra+=(--src-ips "$SRC_IPS")
[ -n "${SRC:-}" ] && extra+=(--src-base "$SRC")

P=""
case "$HOST" in
  127.*|localhost)
    PORTS="$PORTS" "$BIN" > "results/server.${N}.log" 2>&1 &
    P=$!
    first="${PORTS%%,*}"
    for _ in $(seq 1 100); do
      nc -z 127.0.0.1 "$first" 2>/dev/null && break
      sleep 0.2
    done
    export SERVER_PID="$P"
    trap 'kill "$P" 2>/dev/null' EXIT INT TERM
    ;;
esac

python3 -I load.py --n "$N" --ports "$PORTS" --host "$HOST" --procs "${PROCS:-1}" \
  --pushes "${PUSHES:-3}" ${SERVER_PID:+--server-pid "$SERVER_PID"} ${extra[@]+"${extra[@]}"} "$@" \
  2>&1 | tail -1 | tee "$OUT"
status=${PIPESTATUS[0]}   # load.py's own exit status, not tee's

# Stop the server: SIGTERM, then SIGKILL if it has not exited within 10 s
# (as teardown.sh does), so a wedged server never hangs the run.
if [ -n "$P" ]; then
  kill "$P" 2>/dev/null
  for _ in $(seq 1 100); do
    kill -0 "$P" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$P" 2>/dev/null; then
    echo "server $P still running 10 s after SIGTERM; sending SIGKILL" >&2
    kill -9 "$P" 2>/dev/null
  fi
  wait "$P" 2>/dev/null
fi
exit "$status"
