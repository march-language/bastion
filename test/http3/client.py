"""The HTTP side of test/test_http3.sh. Sends the same requests to
h3_server.march over HTTP/1.1, HTTP/2 (curl) and HTTP/3 (aioquic, which shares
no code with the server's QUIC stack) and compares the answers. Then checks
what is particular to HTTP/3. Prints one line per check.

    python3 client.py PORT CA.pem
    python3 client.py PORT CA.pem PATH     one HTTP/3 request: prints its status
"""
import asyncio, gzip, re, ssl, subprocess, sys, tempfile, urllib.parse

from aioquic.asyncio import QuicConnectionProtocol
from aioquic.h3.connection import H3Connection
from aioquic.h3.events import DataReceived, HeadersReceived
from aioquic.quic.configuration import QuicConfiguration
from aioquic.quic.connection import QuicConnection

port, ca = int(sys.argv[1]), sys.argv[2]
failed = 0


def check(name, good, got=""):
    global failed
    failed |= not good
    print(*(["ok  ", name] if good else ["FAIL", name + ":", repr(got)[:900]]), flush=True)


# An answer is (status, {header: [values]}, body).

def curl(version, method, path, headers, body):
    with tempfile.NamedTemporaryFile() as head, tempfile.NamedTemporaryFile() as sent:
        cmd = ["curl", "-sS", "-m", "20", version, "--cacert", ca, "--resolve", f"localhost:{port}:127.0.0.1",
               "-D", head.name]
        cmd += ["-I"] if method == "HEAD" else ["-X", method]
        for k, v in headers:
            cmd += ["-H", f"{k}: {v}"]
        if body is not None:
            sent.write(body)
            sent.flush()
            cmd += ["--data-binary", "@" + sent.name]
        run = subprocess.run(cmd + [f"https://localhost:{port}{path}"], capture_output=True)
        if run.returncode:
            return (run.stderr.decode(), {}, b"")
        lines = open(head.name, "rb").read().decode("latin-1").split("\r\n")
        out = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                out.setdefault(k.lower(), []).append(v.strip())
        return int(lines[0].split()[1]), out, b"" if method == "HEAD" else run.stdout


class Client(H3Connection):
    """aioquic 1.10 closes the connection when a HEAD answer has a Content-Length,
    because no body follows it. RFC 9110 section 8.6 allows one: it is the length
    of the GET answer. So that check is left out for HEAD, and only for HEAD."""
    def __init__(self, quic):
        super().__init__(quic)
        self.heads = set()

    def _check_content_length(self, stream):
        if stream.stream_id not in self.heads:
            super()._check_content_length(stream)


class H3(QuicConnectionProtocol):
    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.h3, self.waiting = Client(self._quic), {}

    def quic_event_received(self, event):
        for e in self.h3.handle_event(event):
            fut, got = self.waiting[e.stream_id]
            if isinstance(e, HeadersReceived):
                for k, v in e.headers:
                    got[0].setdefault(k.decode(), []).append(v.decode("latin-1"))
            elif isinstance(e, DataReceived):
                got[1] += e.data
            if e.stream_ended:
                fut.set_result((int(got[0].pop(":status")[0]), got[0], bytes(got[1])))

    async def ask(self, method, path, headers=(), body=None):
        sid = self._quic.get_next_available_stream_id()
        fut = asyncio.get_running_loop().create_future()
        self.waiting[sid] = (fut, [{}, bytearray()])
        if method == "HEAD":
            self.h3.heads.add(sid)
        self.h3.send_headers(sid, [(b":method", method.encode()), (b":scheme", b"https"),
                                   (b":authority", f"localhost:{port}".encode()), (b":path", path.encode()),
                                   *((k.lower().encode(), v.encode()) for k, v in headers)], body is None)
        if body is not None:
            self.h3.send_data(sid, body, True)
        self.transmit()
        return await asyncio.wait_for(fut, 30)


async def connect(address="127.0.0.1"):
    """A connection from ADDRESS, one of this machine's loopback addresses."""
    conf = QuicConfiguration(is_client=True, alpn_protocols=["h3"], server_name="localhost")
    conf.load_verify_locations(ca)
    conf.verify_mode = ssl.CERT_REQUIRED
    quic = QuicConnection(configuration=conf)
    _, c = await asyncio.get_running_loop().create_datagram_endpoint(lambda: H3(quic), local_addr=(address, 0))
    c.connect(("127.0.0.1", port))
    await asyncio.wait_for(c.wait_connected(), 10)
    return c


FORM = [("Content-Type", "application/x-www-form-urlencoded")]
JSON = [("Content-Type", "application/json")]
CASES = [
    ("path and query parameters", "GET", "/users/42?q=a%20b", [], None, 200),
    ("a static file", "GET", "/app.css", [], None, 200),
    ("... that the client already has", "GET", "/app.css", [("If-None-Match", "*ETAG*")], None, 304),
    ("HEAD", "HEAD", "/app.css", [], None, 200),
    ("a text compressed with gzip", "GET", "/text", [("Accept-Encoding", "gzip")], None, 200),
    ("... and with Brotli", "GET", "/text", [("Accept-Encoding", "br")], None, 200),
    ("4 MB down", "GET", "/big", [], None, 200),
    ("1 MB up and down", "POST", "/echo", JSON, b"0123456789abcdef" * 65536, 200),
    ("a redirect", "GET", "/old", [], None, 302),
    ("no such route", "GET", "/nowhere", [], None, 404),
    ("a handler that panics", "GET", "/boom", [], None, 500),
    ("a form without its CSRF token", "POST", "/form", FORM, b"name=eve", 403),
]

# Differs from one request to the next, or belongs to the connection.
SKIP = {"date", "connection", "keep-alive", "alt-svc", "set-cookie", "x-request-id"}


def same_form(answer):
    status, headers, body = answer
    kept = {k: sorted(re.sub(r"nonce-[^' ]+", "nonce", v) for v in vs) for k, vs in headers.items() if k not in SKIP}
    if status == 304:       # over HTTP/1.1 it says "Content-Length: 0"
        kept.pop("content-length", None)
    if status == 500:       # the error page names the crash by a random ID
        body = re.sub(rb'(SID = "|Session ID: )[\w-]+', b"", body)
    return status, kept, body


async def session(ask):
    """Log a name in with a form, and read it back: what a browser does."""
    _, headers, token = await ask("GET", "/form", [], None)
    jar = headers.get("set-cookie", [""])[0].split(";")[0]
    body = urllib.parse.urlencode({"_csrf_token": token.decode(), "name": "Ada L"}).encode()
    status, headers, said = await ask("POST", "/form", FORM + [("Cookie", jar)], body)
    jar = headers.get("set-cookie", [jar])[0].split(";")[0]
    return status, said, (await ask("GET", "/me", [("Cookie", jar)], None))[2]


async def main():
    async def old(version, *request):
        return await asyncio.to_thread(curl, version, *request)
    c = await connect()
    ways = [("HTTP/1.1", lambda *r: old("--http1.1", *r)), ("HTTP/2", lambda *r: old("--http2", *r)),
            ("HTTP/3", lambda *r: c.ask(*r))]

    for (name, ask), version in zip(ways, ["HTTP/1.1", "HTTP/2", "HTTP/3"]):
        r = await ask("GET", "/meta", [], None)
        check(f"{name}: version, scheme and address", r[2] == f"{version} https 127.0.0.1".encode(), r)
        if name != "HTTP/3":
            check(f"{name}: Alt-Svc offers HTTP/3", f'h3=":{port}"' in r[1].get("alt-svc", [""])[0], r[1])

    etag = (await c.ask("GET", "/app.css"))[1].get("etag", ["none"])[0]
    for name, method, path, headers, body, want in CASES:
        headers = [(k, v.replace("*ETAG*", etag)) for k, v in headers]
        one, two, three = [same_form(await ask(method, path, headers, body)) for _, ask in ways]
        check(name + ": the same three times", one == two == three and three[0] == want,
              [(a[0], a[1], len(a[2]), a[2][:40]) for a in (one, two, three)])
    r = await c.ask("GET", "/text", [("Accept-Encoding", "gzip")])
    check("the compressed text unpacks", r[1].get("content-encoding") == ["gzip"]
          and gzip.decompress(r[2]) == b"the same line again\n" * 5000, r[1])
    for name, ask in ways:
        r = await session(ask)
        check(f"{name}: a form with its token, and the session it changes", r == (200, b"saved Ada L", b"Ada L"), r)

    # One UDP socket carries every HTTP/3 client: each still has its own limit.
    first = [(await c.ask("GET", "/limited"))[0] for _ in range(5)]
    check("the rate limit stops one client", first == [200, 200, 200, 429, 429], first)
    again = await connect()
    r = (await again.ask("GET", "/limited"))[0]
    check("... on a new connection too", r == 429, r)
    r = (await old("--http2", "GET", "/limited", [], None))[0]
    check("... and over HTTP/2", r == 429, r)
    other = await connect("127.0.0.2")
    r = (await other.ask("GET", "/meta"))[2]
    check("a second client has its own address", r == b"HTTP/3 https 127.0.0.2", r)
    second = [(await other.ask("GET", "/limited"))[0] for _ in range(4)]
    check("... and its own limit", second == [200, 200, 200, 429], second)

    many = await asyncio.gather(*(c.ask("GET", f"/users/{i}?q=x") for i in range(100)))
    check("100 requests at once on one connection", [m[2] for m in many] == [b"%d/x" % i for i in range(100)], many[:3])
    for x in (c, again, other):
        x.close()


async def one(path):
    c = await connect()
    print((await c.ask("GET", path))[0])
    c.close()


asyncio.run(one(sys.argv[3]) if len(sys.argv) > 3 else main())
sys.exit(1 if failed else 0)
