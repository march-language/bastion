"""Client for test/test_http_framing.sh.

Each case writes raw bytes on a fresh connection, half-closes nothing, and
reads responses until the server closes or goes quiet. It checks the status
of every response, in order, and whether the server closed the connection.
A request smuggled through a body would show up as an extra response.

Usage: python3 -I framing_client.py PORT
"""
import socket
import sys

QUIET = 0.5  # seconds of silence that end a read on a kept-alive connection


def exchange(port, raw):
    s = socket.create_connection(("127.0.0.1", port), timeout=5)
    s.sendall(raw)
    s.settimeout(QUIET)
    data = b""
    closed = False
    while True:
        try:
            chunk = s.recv(65536)
        except (socket.timeout, TimeoutError):
            break
        except ConnectionResetError:
            closed = True
            break
        if not chunk:
            closed = True
            break
        data += chunk
    s.close()
    return parse(data), closed


def parse(data):
    """Statuses of the responses in data (each framed by Content-Length)."""
    out = []
    while data:
        head, sep, rest = data.partition(b"\r\n\r\n")
        if not sep:
            out.append("garbage:" + head[:40].decode("latin-1"))
            break
        lines = head.split(b"\r\n")
        out.append(int(lines[0].split(b" ")[1]))
        length = 0
        for line in lines[1:]:
            name, _, value = line.partition(b":")
            if name.strip().lower() == b"content-length":
                length = int(value.strip())
        data = rest[length:]
    return out


def req(method, path, headers=(), body=b"", host=True):
    lines = [f"{method} {path} HTTP/1.1"]
    if host:
        lines.append("Host: x")
    lines.extend(headers)
    return ("\r\n".join(lines) + "\r\n\r\n").encode("latin-1") + body


SMUGGLED = req("GET", "/smuggled")

# (name, raw bytes, expected statuses, expect the server to close)
CASES = [
    ("valid keep-alive pair", req("GET", "/ok") + req("GET", "/ok"), [200, 200], False),
    ("body framed by Content-Length", req("POST", "/echo", ["Content-Length: 5"], b"hello") + req("GET", "/ok"),
     [200, 200], False),
    ("CL.TE smuggling: Transfer-Encoding with Content-Length",
     req("POST", "/echo", ["Content-Length: 5", "Transfer-Encoding: chunked"], b"0\r\n\r\n") + SMUGGLED,
     [400], True),
    ("chunked body is decoded, and the next request is read after it",
     req("POST", "/echo", ["Transfer-Encoding: chunked"], b"5\r\nhello\r\n0\r\n\r\n") + req("GET", "/ok"),
     [200, 200], False),
    ("bad chunk size", req("POST", "/echo", ["Transfer-Encoding: chunked"], b"zz\r\nhello\r\n0\r\n\r\n") + SMUGGLED,
     [400], True),
    ("chunked not the final coding", req("POST", "/echo", ["Transfer-Encoding: chunked, gzip"], b"0\r\n\r\n") + SMUGGLED,
     [400], True),
    ("a coding the server does not decode", req("POST", "/echo", ["Transfer-Encoding: gzip, chunked"], b"0\r\n\r\n")
     + SMUGGLED, [501], True),
    ("two different Content-Length", req("POST", "/echo", ["Content-Length: 5", "Content-Length: 6"], b"hello!"),
     [400], True),
    ("Content-Length with trailing junk", req("POST", "/echo", ["Content-Length: 5x"], b"hello"), [400], True),
    ("whitespace before the colon", req("POST", "/echo", ["Content-Length : 5"], b"hello") + SMUGGLED,
     [400], True),
    ("obsolete line folding", req("GET", "/ok", ["X-A: a", " folded"]), [400], True),
    ("bare LF inside a value", req("GET", "/ok", ["X-A: a\nTransfer-Encoding: chunked"]), [400], True),
    ("HTTP/1.1 without Host", req("GET", "/ok", host=False), [400], True),
    ("valid request, then a bad one in the same write",
     req("GET", "/ok") + req("GET", "/ok", ["Content-Length: nope"]) + SMUGGLED, [200, 400], True),
]


def main():
    port = int(sys.argv[1])
    failed = 0
    for name, raw, want_statuses, want_closed in CASES:
        got_statuses, got_closed = exchange(port, raw)
        ok = got_statuses == want_statuses and got_closed == want_closed
        mark = "ok  " if ok else "FAIL"
        print(f"{mark} {name}: statuses {got_statuses}, closed {got_closed}"
              + ("" if ok else f" (want {want_statuses}, closed {want_closed})"))
        failed += not ok
    print(f"{len(CASES) - failed}/{len(CASES)} cases passed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
