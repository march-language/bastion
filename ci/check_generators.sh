#!/bin/sh
# Run every `forge bastion.gen.*` generator on a new app, then check and test
# what they wrote against this tree. Run from the repository root.
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

sh ci/setup_new_app.sh "$work" gen_app
cd "$work/gen_app"

gen() {
  task=$1
  shift
  echo "== forge bastion.gen.$task $*"
  forge "bastion.gen.$task" "$@"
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
