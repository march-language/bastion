"""Print the macOS crash report of a server that died in test_ws_panic.sh.

usage: crash_report.py PID NAME

March's runtime reports a fatal SIGILL itself, with one exception: when macOS
cannot write a signal frame (the fault was taken off the alternate signal
stack, onto an uncommitted green-stack page) the kernel resets SIGILL to its
default action and kills the process, so nothing reaches the server log. The
crash report is then the only record of the thread, sp and frames. Best
effort: waits up to 20 s for the report, and never fails the caller.
"""
import glob, json, os, sys, time

pid, name = int(sys.argv[1]), sys.argv[2]
pattern = os.path.expanduser(f"~/Library/Logs/DiagnosticReports/{name}*.ips")


def find():
    for path in sorted(glob.glob(pattern), key=os.path.getmtime, reverse=True):
        try:
            report = json.loads(open(path).read().split("\n", 1)[1])
        except (OSError, ValueError, IndexError):
            continue   # still being written
        if report.get("pid") == pid:
            return report
    return None


deadline = time.time() + 20
report = find()
while report is None and time.time() < deadline:
    time.sleep(0.5)
    report = find()
if report is None:
    print(f"(no crash report for pid {pid} in {pattern})")
    sys.exit(0)

print("exception:", report.get("exception"))
print("termination:", report.get("termination"))
print(report.get("vmRegionInfo", ""))
images = report.get("usedImages", [])
# Every thread, not only the "triggered" one: when the kernel raises the
# fallback SIGILL it can name an idle thread. The one that faulted has a
# non-zero far, or an sp inside the ---/rwx region above.
for i, th in enumerate(report.get("threads", [])):
    regs = th.get("threadState", {})
    print(f"thread {i}{' (triggered)' if th.get('triggered') else ''}:",
          {r: hex(regs[r]["value"]) for r in ("pc", "lr", "sp", "fp", "far") if r in regs},
          regs.get("esr", {}).get("description", ""))
    for fr in th.get("frames", [])[:24]:
        n = fr.get("imageIndex", -1)
        img = images[n].get("name") if 0 <= n < len(images) else "?"
        print("   ", img, fr.get("symbol"), hex(fr.get("imageOffset", 0)))
