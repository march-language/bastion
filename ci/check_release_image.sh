#!/bin/sh
# Turn on HTTPS, HTTP/2 and HTTP/3 in a new app, build its release and the image
# from the generated Dockerfile, and get a page from the container over each.
# Run from the repo root. Needs docker, OpenSSL 3.5, and a python with aioquic
# (H3_PYTHON names it).
set -eu
root=$(pwd -P)
work=$(mktemp -d)
box=
cleanup() {
  if [ -n "$box" ]; then docker rm -f "$box" > /dev/null 2>&1 || true; fi
  docker image rm -f bastion-ci-release > /dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

sh ci/setup_new_app.sh "$work" ci_app
cd "$work/ci_app"
sed 's/Bastion\.default_opts(port))$/Bastion.default_opts(port) |> Bastion.with_tls("\/tls\/cert.pem", "\/tls\/key.pem") |> Bastion.with_http2() |> Bastion.with_http3())/' \
  lib/ci_app.march > "$work/app" && cp "$work/app" lib/ci_app.march
grep -q with_http3 lib/ci_app.march || { echo "a new app's main has changed: update this script" >&2; exit 1; }
forge bastion.release --dockerfile

mkdir "$work/tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
  -addext subjectAltName=DNS:localhost -keyout "$work/tls/key.pem" -out "$work/tls/cert.pem" 2> /dev/null
docker build -q -t bastion-ci-release _build/release/ci_app
box=$(docker run -d --health-interval 1s -e PORT=4443 -e SECRET_KEY_BASE="$(openssl rand -hex 64)" \
  -p 127.0.0.1:4443:4443 -p 127.0.0.1:4443:4443/udp -v "$work/tls:/tls:ro" bastion-ci-release)

waited=0
until [ "$(docker inspect -f '{{.State.Health.Status}}' "$box")" = healthy ]; do
  waited=$((waited + 1))
  if [ "$waited" -ge 30 ]; then
    echo "the container is not healthy after ${waited}s" >&2
    docker logs "$box" >&2
    exit 1
  fi
  sleep 1
done
curl -fsS --http2 --cacert "$work/tls/cert.pem" --resolve localhost:4443:127.0.0.1 -D "$work/head" -o /dev/null https://localhost:4443/
grep -qi '^alt-svc: h3=":4443"' "$work/head" || { echo "no Alt-Svc in:" >&2; cat "$work/head" >&2; exit 1; }
status=$("${H3_PYTHON:-python3}" "$root/test/http3/client.py" 4443 "$work/tls/cert.pem" /)
[ "$status" = 200 ] || { echo "GET / over HTTP/3 answered $status" >&2; docker logs "$box" >&2; exit 1; }
echo "The release image is healthy and serves HTTP/2 and HTTP/3"
