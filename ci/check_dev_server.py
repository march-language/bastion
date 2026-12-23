#!/usr/bin/env python3
"""Run `forge bastion.server` in a new app: it must serve pages, show the app's
output, restart after an edit, wait (not loop) while the app is broken, and
leave nothing running after Ctrl+C. Run from the repository root."""
import os
import pathlib
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

PORT = 4210
URL = f"http://127.0.0.1:{PORT}"
WAIT = 120  # seconds; a start takes about 10 on a laptop


def get(path):
    try:
        with urllib.request.urlopen(URL + path, timeout=2) as r:
            return r.read().decode()
    except (OSError, urllib.error.URLError):
        return None


def wait_for(what, check):
    end = time.time() + WAIT
    while time.time() < end:
        if check():
            print("ok:", what, flush=True)
            return
        if server.poll() is not None:
            raise AssertionError(f"{what}: the dev server exited ({server.returncode})")
        time.sleep(0.3)
    raise AssertionError(f"{what}: not after {WAIT}s")


work = tempfile.TemporaryDirectory()
app = pathlib.Path(work.name, "dev_app")
log_path = pathlib.Path(work.name, "server.log")
subprocess.run(["sh", "ci/setup_new_app.sh", work.name, "dev_app"], check=True,
               stdout=subprocess.DEVNULL)
if get("/health") is not None:
    sys.exit(f"port {PORT} is already in use")

server = subprocess.Popen(["forge", "bastion.server", str(PORT)], cwd=app,
                          stdout=log_path.open("wb"), stderr=subprocess.STDOUT,
                          start_new_session=True)
log = lambda: log_path.read_text(errors="replace")
page = app / "lib/page_controller.march"
original = page.read_text()
STOPPED = "Waiting for a change"
try:
    wait_for("serves on the port it was given", lambda: "Welcome to" in (get("/") or ""))
    wait_for("shows the app's output", lambda: f"listening on http://localhost:{PORT}" in log())

    page.write_text(original.replace("Welcome to", "Edited welcome to"))
    wait_for("restarts after an edit", lambda: "Edited welcome to" in (get("/") or ""))

    page.write_text(original.replace("mod PageController do", "mod PageController do !"))
    wait_for("says it is waiting when the app is broken", lambda: STOPPED in log())
    time.sleep(4)
    assert log().count(STOPPED) == 1, "retried a broken app without a change"

    page.write_text(original)
    wait_for("recovers once the app is fixed", lambda: "Welcome to" in (get("/") or ""))

    os.killpg(server.pid, signal.SIGINT)
    end = time.time() + 15
    while time.time() < end and get("/health") is not None:
        time.sleep(0.3)
    assert get("/health") is None, "the app was still running after Ctrl+C"
    print("ok: stops on Ctrl+C")
except AssertionError as e:
    print(log(), file=sys.stderr)
    sys.exit(f"FAIL: {e}")
finally:
    try:
        os.killpg(server.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    server.wait()
    work.cleanup()
