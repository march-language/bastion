#!/bin/sh
# Resolve the public package and scaffold with its archive tasks.
set -eu
root=$(pwd -P)
work=$1
name=$2
version=$3

if ! printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.+-]+)?$'; then
  echo "Expected an exact Bastion version such as 0.9.0" >&2
  exit 1
fi

driver="$work/registry"
archive="$HOME/.march/cas/deps/bastion/$version"
mkdir -p "$driver/deps"
cp "$root/.march-version" "$driver/"
cat > "$driver/forge.toml" <<TOML
[package]
name = "registry_smoke"
version = "0.0.0"
type = "lib"

[deps]
bastion = { registry = "forge", version = "$version" }
TOML

(
  cd "$driver"
  forge deps
  test -f "$archive/forge.toml"
  # Forge currently discovers project-local archive tasks under deps/NAME.
  ln -s "$archive" deps/bastion
  forge bastion.new "$name"
)

mv "$driver/$name" "$work/$name"
cd "$work/$name"
grep -qx "bastion = \"$version\"" forge.toml || {
  echo "The published scaffold did not declare Bastion $version" >&2
  exit 1
}
cp "$root/.march-version" .
forge deps
mkdir -p deps
ln -s "$archive" deps/bastion
