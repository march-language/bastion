#!/bin/sh
# Generate an app with `forge bastion.new` and check, build and test it against
# this tree. Run from the repository root.
set -eu
root=$(pwd)
work=$(mktemp -d)

forge bastion.new ci_app
mv ci_app "$work/ci_app"
cd "$work/ci_app"

# The template names the bastion release a new app depends on: this one.
version=$(sed -n 's/^version *= *"\(.*\)"/\1/p' "$root/forge.toml" | head -1)
grep -qx "bastion = \"$version\"" forge.toml || {
  echo "new apps should depend on bastion $version (lib/forge/scaffold.march)" >&2
  exit 1
}

sed -i.bak "s|^bastion = .*|bastion = { path = \"$root\" }|" forge.toml
cp "$root/.march-version" .
forge deps
forge check
forge build
forge test
