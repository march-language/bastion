#!/usr/bin/env bash
# procstat.sh UNIT
#   Print {"pid": P, "rss_kb": R, "hwm_kb": H} for the main process of a systemd
#   unit, from /proc/<pid>/status (VmRSS now, VmHWM = peak RSS since start).
set -euo pipefail
unit="${1:?usage: procstat.sh UNIT}"
pid="$(systemctl show -p MainPID --value "$unit")"
if [ -z "$pid" ] || [ "$pid" = 0 ] || [ ! -r "/proc/$pid/status" ]; then
  echo "unit $unit has no running main process" >&2
  exit 1
fi
rss="$(awk '/^VmRSS:/ {print $2}' "/proc/$pid/status")"
hwm="$(awk '/^VmHWM:/ {print $2}' "/proc/$pid/status")"
printf '{"pid": %s, "rss_kb": %s, "hwm_kb": %s}\n' "$pid" "${rss:-null}" "${hwm:-null}"
