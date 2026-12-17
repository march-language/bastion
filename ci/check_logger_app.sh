#!/bin/sh
# Check ci/logger_app.march, an app that calls Bastion.Logger, the way an app
# that depends on bastion sees it. Run from the repo root.
#
# `march check APP LIB_FILE` used to accept the app's `import Bastion.Logger`
# because the module came from the second file. Since March 0.10.0, `march
# check` reports an import the resolver cannot find on its own, and it looks
# for `bastion/logger.march` beside the app. So lay the two files out that way.
set -eu
root=$(pwd -P)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/bastion"
cp "$root/ci/logger_app.march" "$work/logger_app.march"
cp "$root/lib/observability/logger.march" "$work/bastion/logger.march"
march check "$work/logger_app.march"
