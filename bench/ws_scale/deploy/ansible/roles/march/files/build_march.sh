#!/usr/bin/env bash
# build_march.sh SRC INSTALL_NAME STAMP
#
# Build the March compiler and forge from the checkout in SRC and install them
# as ~/.march/versions/INSTALL_NAME, the same layout `forge toolchain` and the
# official install.sh use. Mirrors .github/workflows/build.yml of the March repo
# for ubuntu-24.04 (OCaml 5.3.0 via opam, `dune build bin/main.exe
# forge/bin/main.exe`, then bin/ + stdlib/*.march + runtime/*.{c,h}).
#
# Runs as the unprivileged bench user. Idempotent: does nothing if STAMP
# (written at the end) already equals the requested STAMP.
#
# Env (pinned in group_vars/all.yml): OCAML_VERSION DUNE_VERSION MENHIR_VERSION JSOO_VERSION
set -euo pipefail
src="${1:?usage: build_march.sh SRC INSTALL_NAME STAMP}"
name="${2:?}"
stamp="${3:?}"
: "${OCAML_VERSION:?}" "${DUNE_VERSION:?}" "${MENHIR_VERSION:?}" "${JSOO_VERSION:?}"

march_home="${MARCH_HOME:-$HOME/.march}"
dest="$march_home/versions/$name"
if [ -f "$dest/.built-from" ] && [ "$(cat "$dest/.built-from")" = "$stamp" ]; then
  echo "march $name already built ($stamp)"
  exit 0
fi

export OPAMYES=1 OPAMCONFIRMLEVEL=unsafe-yes OPAMCOLOR=never
# System libraries are installed by the playbook (apt); do not let opam sudo.
export OPAMNODEPEXTS=1

switch="march-$OCAML_VERSION"
[ -d "$HOME/.opam" ] || opam init --disable-sandboxing --bare --no-setup -y
if ! opam switch list --short | grep -qx "$switch"; then
  opam switch create "$switch" "ocaml-base-compiler.$OCAML_VERSION"
fi
eval "$(opam env --switch="$switch" --set-switch)"

# Pin the build tools first; --deps-only then resolves the rest around them.
opam install -y "dune.$DUNE_VERSION" "menhir.$MENHIR_VERSION" "js_of_ocaml.$JSOO_VERSION"
cd "$src"
opam install --deps-only -y .
dune build --force bin/main.exe forge/bin/main.exe

rm -rf "$dest"
mkdir -p "$dest/bin" "$dest/stdlib" "$dest/runtime"
cp _build/default/bin/main.exe "$dest/bin/march"
cp _build/default/forge/bin/main.exe "$dest/bin/forge"
cp stdlib/*.march "$dest/stdlib/"
cp runtime/*.c runtime/*.h "$dest/runtime/"
cp LICENSE "$dest/" 2>/dev/null || true
strip "$dest/bin/march" "$dest/bin/forge" || true

# `current` + wrapper scripts, as install.sh lays them out.
ln -sfn "versions/$name" "$march_home/current"
mkdir -p "$march_home/bin"
for tool in march forge; do
  printf '#!/bin/sh\nexec "%s/current/bin/%s" "$@"\n' "$march_home" "$tool" > "$march_home/bin/$tool"
  chmod +x "$march_home/bin/$tool"
done

"$march_home/bin/march" --version
printf '%s' "$stamp" > "$dest/.built-from"
