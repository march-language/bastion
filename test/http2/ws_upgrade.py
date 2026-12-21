"""A WebSocket handshake over TLS, the way a browser opens one: a separate
connection whose ALPN offers only http/1.1. Prints the status line.

    python3 -I ws_upgrade.py PORT PATH
"""
import base64, os, socket, ssl, sys

port, path = int(sys.argv[1]), sys.argv[2]
ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE
ctx.set_alpn_protocols(["http/1.1"])
with socket.create_connection(("127.0.0.1", port), timeout=5) as raw:
    with ctx.wrap_socket(raw, server_hostname="localhost") as s:
        key = base64.b64encode(os.urandom(16)).decode()
        s.sendall((f"GET {path} HTTP/1.1\r\nHost: localhost:{port}\r\n"
                   f"Origin: https://localhost:{port}\r\nUpgrade: websocket\r\n"
                   f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
                   "Sec-WebSocket-Version: 13\r\n\r\n").encode())
        data = b""
        while b"\r\n" not in data:
            chunk = s.recv(4096)
            if not chunk:
                break
            data += chunk
        print(s.selected_alpn_protocol(), data.split(b"\r\n", 1)[0].decode(errors="replace"))
