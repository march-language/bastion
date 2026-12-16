#!/bin/sh
# Scaffold an app against the working tree. Run from the repository root.
set -eu
root=$(pwd -P)
work=$1
name=$2

# Give Forge a disposable project from which to resolve the local archive.
driver=$(mktemp -d "$work/scaffold.XXXXXX")
mkdir "$driver/deps"
ln -s "$root" "$driver/deps/bastion"
cp "$root/.march-version" "$driver/"
cat > "$driver/forge.toml" <<'TOML'
[package]
name = "scaffold_driver"
version = "0.0.0"
type = "lib"
TOML
(cd "$driver" && forge bastion.new "$name")
mv "$driver/$name" "$work/$name"
cd "$work/$name"

version=$(sed -n 's/^version *= *"\(.*\)"/\1/p' "$root/forge.toml" | head -1)
grep -qx "bastion = \"$version\"" forge.toml || {
  echo "new apps should depend on bastion $version (lib/forge/scaffold.march)" >&2
  exit 1
}
sed -i.bak "s|^bastion = .*|bastion = { path = \"$root\" }|" forge.toml
rm forge.toml.bak
cp "$root/.march-version" .
if [ -n "${BASTION_DEPOT_PATH:-}" ]; then
  printf 'depot = { path = "%s" }\n' "$BASTION_DEPOT_PATH" >> forge.toml
else
  forge deps
fi

# This worktree supplies the archive tasks as well as the library sources.
mkdir -p deps
ln -s "$root" deps/bastion
