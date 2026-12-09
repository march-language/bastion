#!/usr/bin/env bash
# teardown.sh BIN [N] [PORTS]  -- what N island sockets closing at once cost the server.
#
# (i)  N sockets connect (teardown_hold.py), then all are reset in one burst.
#      Every 0.5 s: server CPU, /subs (PubSub subscriber count) and the
#      server-side ESTABLISHED sockets.  Ends when CPU < 25% for 2 s and
#      /subs == ESTABLISHED, or after MAXT s (default 90).
# (ii) A fresh server with N connected gets SIGTERM; time to exit.
#
# RESULT lines: idle_from (start of the first quiet 2 s), subs_eq_estab_from,
# zero_at (first /subs == 0), peak_cpu, sigterm_exit.  /subs can only reach 0
# if the server saw every close: a peer whose reset the kernel lost leaves its
# server socket ESTABLISHED and its handler waiting, so subs_eq_estab_from is
# the PubSub-side measure.
#
# Env: MAXT, LABEL.  Needs python3, nc, curl, netstat.
set -u
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; N=${2:-25000}; PORTS=${3:-9901,9902}
LABEL=${LABEL:-$(basename "$BIN")}; MAXT=${MAXT:-90}
first="${PORTS%%,*}"; logs="$here/results/teardown"; mkdir -p "$logs"
ulimit -n 200000 2>/dev/null || ulimit -n "$(ulimit -Hn)"
cpu_s() { ps -o time= -p "$1" 2>/dev/null | awk -F'[:.]' '{ if (NF==3) print $1*60+$2+$3/100; else print $1*3600+$2*60+$3+$4/100 }'; }
now() { python3 -c 'import time; print(time.time())'; }
estab() { netstat -an -p tcp 2>/dev/null | awk -v p="$PORTS" 'BEGIN{n=split(p,a,",")} $6=="ESTABLISHED" {for(i=1;i<=n;i++) if ($4 ~ ("\\." a[i] "$")) c++} END{print c+0}'; }
start() {
  for _ in $(seq 1 90); do [ "$(netstat -an -p tcp | grep -c TIME_WAIT)" -lt 500 ] && break; sleep 2; done
  PORTS=$PORTS "$BIN" > "$logs/$LABEL.$1.server.log" 2>&1 & SP=$!
  for _ in $(seq 1 100); do nc -z 127.0.0.1 "$first" 2>/dev/null && break; sleep 0.2; done
  rm -f "$logs/ready"; python3 -I "$here/teardown_hold.py" "$N" "$PORTS" "$logs/ready" > "$logs/$LABEL.$1.hold.log" 2>&1 & HP=$!
  for _ in $(seq 1 1200); do [ -f "$logs/ready" ] && break; sleep 0.5; done
  echo "$LABEL $1: $(cat "$logs/$LABEL.$1.hold.log") subs=$(curl -s "localhost:$first/subs") load=$(uptime | sed 's/.*averages*: //')"
  sleep 3
}
start i
kill $HP; wait $HP 2>/dev/null; t0=$(now); prev=$(cpu_s $SP); pt=$t0
quiet=0; idle_at=""; settled_at=""; zero_at=""; peak=0; subs="?"; es="?"
while :; do
  sleep 0.5; t=$(now); cur=$(cpu_s $SP)
  pct=$(python3 -c "print(round(($cur-$prev)/($t-$pt)*100))"); prev=$cur; pt=$t
  el=$(python3 -c "print(round($t-$t0,1))")
  subs=$(curl -s -m 2 "localhost:$first/subs"); [ -z "$subs" ] && subs="?"
  es=$(estab); [ "$pct" -gt "$peak" ] && peak=$pct
  echo "  t=${el}s cpu=${pct}% subs=$subs estab=$es"
  if [ "$pct" -lt 25 ]; then quiet=$((quiet+1)); [ $quiet -eq 1 ] && idle_at=$el; else quiet=0; idle_at=""; fi
  if [ "$subs" = "$es" ]; then [ -z "$settled_at" ] && settled_at=$el; else settled_at=""; fi
  if [ "$subs" = "0" ] && [ -z "$zero_at" ]; then zero_at=$el; fi
  if [ $quiet -ge 4 ] && [ -n "$settled_at" ]; then break; fi
  python3 -c "import sys; sys.exit(0 if $el < $MAXT else 1)" || break
done
echo "$LABEL (i) RESULT: idle_from=${idle_at:-never}s subs_eq_estab_from=${settled_at:-never}s zero_at=${zero_at:-never} final_subs=$subs estab=$es peak_cpu=${peak}%"
kill -9 $SP 2>/dev/null; wait $SP 2>/dev/null
sleep 5
start ii
t0=$(now); kill -TERM $SP; gone=""
for _ in $(seq 1 1200); do
  if ! kill -0 $SP 2>/dev/null; then gone=$(python3 -c "print(round($(now)-$t0,2))"); break; fi
  sleep 0.05
done
echo "$LABEL (ii) RESULT: sigterm_exit=${gone:-NOT_within_60}s"
kill -9 $SP $HP 2>/dev/null; wait 2>/dev/null
