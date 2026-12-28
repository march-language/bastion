#!/bin/sh
set -eu
root=$(cd "$(dirname "$0")/../.." && pwd -P)
work=$(mktemp -d)
server=
cleanup() {
  if [ -n "$server" ]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 0' TERM INT

cd "$root"
sh ci/setup_new_app.sh "$work" browser_app
cd "$work/browser_app"
manifest=priv/static/islands/manifest.json
forge bastion.gen.island ClientSwitch --server --compile > "$work/generator.log" 2>&1 || {
  cat "$work/generator.log" >&2
  exit 1
}
bundle=$(node -p "require('./$manifest').ClientSwitch.file")
test -s "priv/static/islands/$bundle"
cp "$root/e2e/fixtures/browser_imports.march" lib/
forge bastion.build.islands > "$work/islands.log" 2>&1 || {
  cat "$work/islands.log" >&2
  exit 1
}
cp "$manifest" "$work/generator-manifest.json"

# A failed compilation must exit nonzero and leave the existing manifest intact.
printf '%s\n' 'mod BrokenIsland do' > lib/islands/broken_island.march
if forge bastion.gen.island BrokenIsland --compile > "$work/failed-build.log" 2>&1; then
  cat "$work/failed-build.log" >&2
  echo "The island generator returned success for a failed compilation" >&2
  exit 1
fi
grep -q 'WASM compiler exited with status' "$work/failed-build.log" || {
  cat "$work/failed-build.log" >&2
  exit 1
}
cmp "$manifest" "$work/generator-manifest.json"
rm lib/islands/broken_island.march
cp "$root/e2e/fixtures/client-islands.html" priv/static/
# Put the PWA test routes in front of the app's own handler.
cp "$root/e2e/fixtures/pwa_fixture.march" lib/
main=lib/browser_app.march
sed -i.bak 's/handler, Bastion\.default_opts(port)/PwaFixture.wrap(handler), Bastion.default_opts(port)/' "$main"
rm "$main.bak"
grep -q PwaFixture "$main" || {
  echo "Could not add PwaFixture to $main; has main_source in lib/forge/scaffold.march changed?" >&2
  exit 1
}
# Build the native server and serve the bundle produced by the generator.
forge build --release > "$work/build.log" 2>&1 || {
  cat "$work/build.log" >&2
  exit 1
}
cmp "$manifest" "$work/generator-manifest.json"
SECRET_KEY_BASE=$(openssl rand -hex 64) MARCH_ENV=production BASTION_HOST=127.0.0.1 PORT=4101 .march/build/release/browser_app &
server=$!
wait "$server"
