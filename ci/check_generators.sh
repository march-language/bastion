#!/bin/sh
# Run every `forge bastion.gen.*` generator on a new app, then check and test
# what they wrote against this tree. Run from the repository root.
#
# The generators run straight from lib/forge with `march`, the way forge runs
# a task: arguments one per line in FORGE_TASK_ARGS, the app as the working
# directory. (Inside the app, `forge bastion.gen.*` would run an installed
# bastion archive, not this tree.)
set -eu
root=$(pwd)
work=$(mktemp -d)

forge bastion.new gen_app
mv gen_app "$work/gen_app"
cd "$work/gen_app"
sed -i.bak "s|^bastion = .*|bastion = { path = \"$root\" }|" forge.toml
cp "$root/.march-version" .
forge deps

gen() {
  task=$1
  shift
  echo "== forge bastion.gen.$task $*"
  FORGE_TASK_ARGS=$(printf '%s\n' "$@") march "$root/lib/forge/gen_$task.march"
}

gen auth
gen handler Post index show
gen channel Room
gen island Clock
gen migration add_posts
gen context Blog Article articles title:string body:text views:integer
gen schema schema Product products name:string price:float
gen schema context Shop Product
gen schema json Catalog Item title:string

forge check
forge test
