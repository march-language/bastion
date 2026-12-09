#!/usr/bin/env bash
# pack_repo.sh OUT_TARBALL
#   Archive the local Bastion checkout (tracked files, including uncommitted
#   edits to them; untracked files are NOT included) and print one JSON line:
#   {"commit": "<sha>", "dirty": true|false, "tarball": "<path>"}
#   `git stash create` builds a commit of the working tree without touching
#   the stash stack, refs or the index.
set -euo pipefail
out="${1:?usage: pack_repo.sh OUT_TARBALL}"
root="$(git rev-parse --show-toplevel)"
cd "$root"
commit="$(git rev-parse HEAD)"
tree="$(git stash create || true)"
dirty=false
if [ -n "$tree" ]; then dirty=true; else tree=HEAD; fi
mkdir -p "$(dirname "$out")"
git archive --format=tar.gz -o "$out" "$tree"
printf '{"commit": "%s", "dirty": %s, "tarball": "%s"}\n' "$commit" "$dirty" "$out"
