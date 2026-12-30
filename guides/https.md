---
title: HTTPS and HTTP/3
description: Serve your app over HTTPS, HTTP/2 and HTTP/3 without a proxy in front of it.
---

# HTTPS and HTTP/3

A Bastion app can hold its own certificate and talk to browsers directly. You turn that on in the options you start the server with. Your routes and handlers don't change.

```march
mod SecureServer do
  needs IO.Console, IO.FileRead, IO.FileWrite, IO.NetListen, IO.Process

  fn start(handler) do
    let opts = Bastion.default_opts(443)
      |> Bastion.with_tls("/etc/letsencrypt/live/example.com/fullchain.pem",
                          "/etc/letsencrypt/live/example.com/privkey.pem")
      |> Bastion.with_http2()
      |> Bastion.with_https_redirect(80)
    BastionServer.start_plug(handler, opts)
  end
end
```

- `with_tls` serves HTTPS on the port. The server reads the files again when they change, so a renewed certificate needs no restart.
- `with_http2` adds HTTP/2. Browsers pick it by themselves, and older clients still get HTTP/1.1.
- `with_https_redirect(80)` listens for plain HTTP on port 80 and sends visitors to the HTTPS port.

These need a compiled app: `forge build` or `forge bastion.release`. The development server speaks plain HTTP.

## Add HTTP/3

HTTP/3 runs over UDP instead of TCP. On a network that loses packets, such as a phone on the move, one lost packet no longer holds up every other request on the connection. A phone that goes from Wi-Fi to cellular also keeps its connection.

```march
mod FastServer do
  needs IO.Console, IO.FileRead, IO.FileWrite, IO.NetListen, IO.Process

  fn start(handler, cert : String, key : String) do
    let opts = Bastion.default_opts(443)
      |> Bastion.with_tls(cert, key)
      |> Bastion.with_http2()
      |> Bastion.with_http3()
    BastionServer.start_plug(handler, opts)
  end
end
```

Keep `with_http2`: some networks block UDP, and those visitors need it.

A browser doesn't start with HTTP/3. Its first request goes over HTTP/2, the answer carries a header that offers HTTP/3 (`Alt-Svc`), and the browser moves over for later requests. If HTTP/3 doesn't work, it stays on HTTP/2 and shows no error, so check these yourself:

- **The firewall lets UDP through on port 443,** not only TCP.
- **The port is the same inside and outside.** The header names the port your app listens on. If something maps another port to it, set the `alt-svc` response header yourself.
- **Nothing in front of your app ends the HTTPS connection.** A proxy or CDN that does will speak HTTP/2 or HTTP/3 to browsers itself, and HTTP/1.1 or HTTP/2 to your app.

### OpenSSL 3.5

An app that calls `with_http3` needs OpenSSL 3.5 or later, on the machine that compiles it and on the one that runs it. Without it the compiler stops and tells you which version it found. Other apps don't need it.

| System | OpenSSL | HTTP/3 |
|---|---|---|
| Ubuntu 26.04 | 3.5 | yes |
| Ubuntu 24.04 | 3.0 | no |
| Debian 13 | 3.5 | yes |
| macOS with Homebrew's `openssl@3` | 3.6 | yes |

On Ubuntu and Debian, install `libssl-dev` and `pkg-config` to compile.

### In a container

`forge bastion.release --dockerfile` writes a `Dockerfile` based on Ubuntu 26.04. Build the release on Ubuntu 26.04 too, then publish the port twice, once for UDP:

```sh
docker run -e PORT=443 -p 443:443 -p 443:443/udp my_app
```

This assumes your app reads its port from `PORT`, as a new app does. Docker publishes only TCP unless you write `/udp`.

### Check that it works

Open your site, reload it twice, and look at the Protocol column in the Network tab of the browser's developer tools. It says `h3`. Your handlers can ask too: `HttpServer.http_version(conn)` answers `"HTTP/3"`.

## What stays the same

- **WebSockets use HTTP/1.1,** on a connection of their own. Channels and islands work on a page that was loaded over HTTP/3.
- **Rate limits work per client.** `RateLimit.ip_key` gives a visitor the same key over HTTP/2 and HTTP/3. One connection can carry many requests at once, so count requests and not connections.
- **Sessions, CSRF protection and compression** behave the same over every version.
