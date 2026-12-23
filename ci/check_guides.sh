#!/bin/sh
# Check the guides: samples match their example files, and the examples
# typecheck and pass their tests inside a new app. Run from the repo root.
set -eu
python3 scripts/check_guide_samples.py

root=$(pwd -P)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sh ci/setup_new_app.sh "$work" hello

# Every example shares one app, so two topics can't use the same filename.
# Only getting-started may replace a file the generator wrote.
for file in "$root"/guides/examples/*/*.march "$root"/guides/examples/*/test/*.march; do
  [ -e "$file" ] || continue
  topic=${file#"$root"/guides/examples/}
  topic=${topic%%/*}
  case "$file" in
    */test/*) dest=$work/hello/test ;;
    *) dest=$work/hello/lib ;;
  esac
  name=$(basename "$file")
  if grep -qxF "$name" "$work/copied" 2>/dev/null ||
     { [ -e "$dest/$name" ] && [ "$topic" != getting-started ]; }; then
    echo "guides/examples/$topic: $name is already used by another module" >&2
    exit 1
  fi
  echo "$name" >> "$work/copied"
  cp "$file" "$dest/"
done

# Typecheck and test at the same time, in separate copies so the two builds
# don't share a cache directory.
cp -R "$work/hello" "$work/hello_test"
(cd "$work/hello" && forge check) > "$work/check.log" 2>&1 &
check=$!
(cd "$work/hello_test" && forge test) > "$work/test.log" 2>&1 &
tests=$!
status=0
wait "$check" || { status=1; cat "$work/check.log" >&2; }
wait "$tests" || { status=1; cat "$work/test.log" >&2; }
[ "$status" -eq 0 ] || exit 1
tail -1 "$work/test.log"
echo "Guide samples match, typecheck, and pass their tests"
