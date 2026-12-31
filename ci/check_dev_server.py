#!/usr/bin/env python3
"""Run `forge bastion.server` in a new app: it must serve pages, show the app's
output, restart after an edit, wait (not loop) while the app is broken, keep
.march/dev/server.json and server.log up to date, and leave nothing running
after Ctrl+C. Meanwhile, talk to the app's private endpoint and to
`forge bastion.mcp`, as a coding agent would. Run from the repository root."""
import json
import os
import pathlib
import re
import signal
import socket
import stat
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


def dev_get(headers, host="127.0.0.1", what="routes"):
    """The status and body of /_bastion/dev/<what>."""
    req = urllib.request.Request(f"http://{host}:{PORT}/_bastion/dev/{what}", headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()


def lan_address():
    """This machine's address on a network, or None. Sends nothing."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("192.0.2.1", 9))
            return s.getsockname()[0]
        except OSError:
            return None


class Mcp:
    """A client for the server that .mcp.json names."""

    def __init__(self, app):
        config = json.loads((app / ".mcp.json").read_text())["mcpServers"]["bastion"]
        self.proc = subprocess.Popen([config["command"], *config["args"]], cwd=app, text=True,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL)
        self.id = 0

    def ask(self, method, **params):
        self.id += 1
        msg = {"jsonrpc": "2.0", "id": self.id, "method": method, "params": params}
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        # Fails if anything but a reply reaches stdout, such as a compiler warning.
        reply = json.loads(self.proc.stdout.readline())
        assert reply["id"] == self.id, reply
        return reply["result"]

    def tool(self, name, **arguments):
        return self.ask("tools/call", name=name, arguments=arguments)["content"][0]["text"]

    def close(self):
        self.proc.stdin.close()
        return self.proc.wait(timeout=15)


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
# A form behind CSRF.protect, for the agent to send, and a page with the events of
# repeated queries. There is no database here.
router = app / "lib/dev_app/router.march"
text = router.read_text()
for old, new in {
    '    |> Router.get("/health", fn conn -> health(conn))\n':
        '    |> Router.get("/ci-form", fn conn -> ci_form(conn))\n'
        '    |> Router.post("/ci-form", fn conn -> ci_save(conn))\n'
        '    |> Router.get("/ci-bad", fn conn -> ci_bad(conn))\n'
        '    |> Router.get("/ci-db", fn conn -> ci_db(conn, 6))\n',
    "  pfn health(conn : Conn) : Conn do\n":
        "  pfn ci_form(conn : Conn) : Conn do\n    HttpServer.html(conn, 200, CSRF.tag_string(conn))\n  end\n\n"
        '  pfn ci_save(conn : Conn) : Conn do\n    HttpServer.text(conn, 201, "saved " ++ HttpServer.req_body(conn))\n  end\n\n'
        '  pfn ci_bad(conn : Conn) : Conn do\n    HttpServer.put_resp_header(conn, "set-cookie", "ci=secret; Path=/")\n'
        '    |> HttpServer.html(200, "<form method=post></form>")\n  end\n\n'
        "  pfn ci_db(conn : Conn, n : Int) : Conn do\n    if n == 0 do HttpServer.text(conn, 200, \"ok\")\n    else\n"
        "      Depot.Telemetry.emit(QueryEvent({ sql: \"SELECT * FROM t WHERE id = \" ++ int_to_string(n) ++ \" AND a = 'hidden'\",\n"
        "        params: [], duration_ms: 1, row_count: 1, ok: true, error: None }))\n"
        "      ci_db(conn, n - 1)\n    end\n  end\n\n",
}.items():
    assert text.count(old) == 1, old
    text = text.replace(old, new + old)
router.write_text(text.replace("  import Controller\n", "  import Controller\n  import CSRF\n"))

if get("/health") is not None:
    sys.exit(f"port {PORT} is already in use")

server = subprocess.Popen(["forge", "bastion.server", str(PORT)], cwd=app,
                          stdout=log_path.open("wb"), stderr=subprocess.STDOUT,
                          start_new_session=True)
log = lambda: log_path.read_text(errors="replace")
dev = app / ".march/dev"


def state():
    try:
        return json.loads((dev / "server.json").read_text())
    except FileNotFoundError:
        return {}


def check(what, ok, found=None):
    assert ok, f"{what}: {found or {**state(), 'token': '...'}}"
    print("ok:", what, flush=True)


mcp = None
page = app / "lib/page_controller.march"
original = page.read_text()
STOPPED = "Waiting for a change"
try:
    wait_for("serves on the port it was given", lambda: "Welcome to" in (get("/") or ""))
    wait_for("shows the app's output", lambda: f"listening on http://localhost:{PORT}" in log())

    wait_for("server.json says it is running", lambda: state().get("state") == "running")
    first = state()
    check("server.json has the app's address", first["app"] == {"port": PORT, "scheme": "http"})
    check("only this user can read .march/dev", stat.S_IMODE(dev.stat().st_mode) == 0o700)
    check("server.log has the app's output",
          f"listening on http://localhost:{PORT}" in (dev / "server.log").read_text())

    check("only this user can read the token", stat.S_IMODE((dev / "server.json").stat().st_mode) == 0o600)
    auth = {"Authorization": "Bearer " + first["token"]}
    code, body = dev_get(auth)
    check("the app lists its routes for the token", code == 200 and
          {"method": "GET", "path": "/about"} in json.loads(body)["routes"], body)
    lan = lan_address()
    refused = {"no token": ({}, "127.0.0.1"),
               "a wrong token": ({"Authorization": "Bearer " + "0" * 64}, "127.0.0.1"),
               "a web page": ({**auth, "Origin": URL}, "127.0.0.1")}
    if lan and not lan.startswith("127."):
        refused["another address"] = (auth, lan)
    for who, (headers, host) in refused.items():
        check(f"the app's own 404 for {who}", dev_get(headers, host)[0] == 404
              and dev_get(headers, host, "queries/0")[0] == 404)

    mcp = Mcp(app)
    hello = mcp.ask("initialize", protocolVersion="2025-11-25", capabilities={},
                    clientInfo={"name": "ci", "version": "1"})
    check("MCP: starts", hello["serverInfo"]["name"] == "bastion", hello)
    names = [t["name"] for t in mcp.ask("tools/list")["tools"]]
    check("MCP: lists its tools", names == ["status", "logs", "routes", "request", "queries", "explain", "audit"], names)
    text = mcp.tool("status")
    check("MCP: status", "state: running" in text and URL in text and "made from the files on disk" in text, text)
    text = mcp.tool("routes")
    check("MCP: routes", text.startswith("From the running app") and "GET /about" in text, text)
    text = mcp.tool("request", path="/about?email=me@example.com")
    check("MCP: request", text.startswith("200 in ") and "<h1>About</h1>" in text
          and "[INFO] GET /about" in text, text)
    check("MCP: request hides the session cookie", "sets _session=[redacted];" in text, text)
    text = mcp.tool("request", path="/ci-form")
    form = "title=Hi+you&_csrf_token=" + re.search(r'name="_csrf_token" value="([^"]+)"', text)[1]
    text = mcp.tool("request", path="/ci-form", method="POST", body="title=Hi+you")
    check("MCP: a form without its token is refused", text.startswith("403 "), text)
    text = mcp.tool("request", path="/ci-form", method="POST", body=form)
    check("MCP: sends a form", text.startswith("201 ") and "saved title=Hi+you" in text, text)
    text = mcp.tool("request", path="/ci-form", method="POST", body=form, new_session=True)
    check("MCP: new_session forgets the cookies", text.startswith("403 "), text)
    text = mcp.tool("request", path="/about", body="a=1")
    check("MCP: a GET has no body", "only for a POST" in text, text)
    text = mcp.tool("request", path="//example.com/")
    check("MCP: request stays on this server", "one slash" in text, text)
    check("MCP: no queries yet", "has made no database queries" in mcp.tool("queries"))
    text = mcp.tool("request", path="/ci-db")
    group = re.search(r"6x, 6 ms, 6 rows, id (\d+) \[repeated\]: SELECT \* FROM t WHERE id = \? AND a = \?", text)
    check("MCP: request shows its queries", "GET /ci-db: 6 queries, 6 of " in text and group
          and "hidden" not in text, text)
    text = mcp.tool("queries", problems=True)
    check("MCP: queries", text.startswith("GET /ci-db: 6 queries") and "hidden" not in text, text)
    text = mcp.tool("queries", path="/about")
    check("MCP: queries for one path", text.startswith("No request matches."), text)
    text = mcp.tool("explain", id=int(group[1]))
    check("MCP: explain says what is missing", "Bastion.DevQueries.explain_with" in text, text)
    text = mcp.tool("logs", contains="GET /about", lines=1)
    check("MCP: logs", text.startswith("[INFO] GET /about"), text)
    # /ci-bad has two problems of its own, and /ci-db one. A new app has none.
    text = mcp.tool("audit")
    check("MCP: audit", re.findall(r"^\w+: (.+)$", text, re.M) == [
        "form-without-token (/ci-bad)", "weak-cookie (/ci-bad)", "repeated-query (/ci-db)"]
          and "Checked the code and 6 pages." in text and "secret" not in text, text)
    everything = "".join(mcp.tool(t) for t in ("status", "logs", "routes"))
    check("MCP: never shows the token", first["token"] not in everything)

    page.write_text(original.replace("Welcome to", "Edited welcome to"))
    text = mcp.tool("status")
    check("MCP: status sees the edit", "changed since this build" in text or "state: compiling" in text, text)
    wait_for("restarts after an edit", lambda: "Edited welcome to" in (get("/") or ""))

    wait_for("server.json follows the restart", lambda: state().get("state") == "running")
    check("each restart is a new build",
          state()["build"] > first["build"] and state()["sources"] != first["sources"])

    page.write_text(original.replace("mod PageController do", "mod PageController do !"))
    wait_for("says it is waiting when the app is broken", lambda: STOPPED in log())
    wait_for("server.json says the app failed", lambda: state().get("state") == "failed")
    check("a build that never served has no address", state()["app"] is None)
    check("server.log has the compiler's error",
          "page_controller.march" in (dev / "server.log").read_text())
    text = mcp.tool("status")
    check("MCP: status has the compiler's error", "state: failed" in text
          and "Compiler errors:" in text and "page_controller.march" in text, text)
    text = mcp.tool("routes")
    check("MCP: routes come from the source while the app is down",
          text.startswith("From the source") and "GET /about" in text, text)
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
    server.wait(timeout=15)
    # forge can exit before the watch script has cleaned up.
    end = time.time() + 10
    while time.time() < end and (dev / "server.json").exists():
        time.sleep(0.3)
    check("server.json is gone once the server stops", not (dev / "server.json").exists())
    text = mcp.tool("status")
    check("MCP: status says so", "state: stopped" in text, text)
    check("MCP: exits when its input ends", mcp.close() == 0)
except AssertionError as e:
    print(log(), file=sys.stderr)
    sys.exit(f"FAIL: {e}")
finally:
    if mcp:
        mcp.proc.kill()
    try:
        os.killpg(server.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    server.wait()
    work.cleanup()
