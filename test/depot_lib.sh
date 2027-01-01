# Sets DEPOT_LIB to the lib folder of the Depot that forge.toml names, unless
# the caller set it. Source this after setting $root. `forge deps` installs a
# registry version under its number and a git dependency under its full commit.
if [ -z "${DEPOT_LIB:-}" ]; then
  depot_pin="$(sed -nE 's/^depot = .*(version|rev) = "([^"]+)".*/\2/p' "$root/forge.toml")"
  DEPOT_LIB="$HOME/.march/cas/deps/depot/$depot_pin/lib"
  if [ -z "$depot_pin" ] || [ ! -d "$DEPOT_LIB" ]; then
    echo "FAIL: Depot '$depot_pin' from forge.toml is not installed. Run: forge deps" >&2
    exit 1
  fi
fi
