#!/usr/bin/env bash
# ctl_wait.sh DIR NAME TIMEOUT_S
#   Wait until DIR/NAME exists (control files written by load.py --control-dir).
#   exit 0  file exists
#   exit 2  DIR/fail.json exists first (the load generator failed; its error is printed)
#   exit 1  timed out
set -u
dir="${1:?usage: ctl_wait.sh DIR NAME TIMEOUT_S}"
name="${2:?usage: ctl_wait.sh DIR NAME TIMEOUT_S}"
timeout="${3:?usage: ctl_wait.sh DIR NAME TIMEOUT_S}"
end=$((SECONDS + timeout))
while :; do
  [ -e "$dir/$name" ] && exit 0
  if [ -e "$dir/fail.json" ]; then
    echo "load generator failed: $(cat "$dir/fail.json")" >&2
    exit 2
  fi
  if [ "$SECONDS" -ge "$end" ]; then
    echo "timed out after ${timeout}s waiting for $dir/$name" >&2
    exit 1
  fi
  sleep 0.5
done
