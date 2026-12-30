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
# The generated forms must carry a CSRF token, or CSRF.protect refuses them.
cat > test/auth_forms_test.march <<'MARCH'
mod AuthFormsTest do
  needs IO.Clock
  needs IO.Mut
  needs IO.NetConnect
  needs IO.NetListen
  needs IO.Process
  needs IO.Random

  import HttpServer
  import Bastion.Session
  import Bastion.Test.Conn
  import CSRF
  alias GenApp.Controllers.Auth.PasswordResetController as Resets
  alias GenApp.Controllers.Auth.RegistrationController as Registrations
  alias GenApp.Controllers.Auth.SessionController as Sessions

  pfn visit(path : String) : Conn do
    let secret = "test-secret-test-secret-test-secret-test-secret-test-secret-test"
    CSRF.ensure_token(Bastion.Session.load(build_conn("GET", path), secret))
  end

  pfn assert_token(conn : Conn) : Unit do
    let _ = assert_html_contains(conn, "name=\"_csrf_token\" value=\"" ++ CSRF.token(conn))
    ()
  end

  -- `render_reset_form` is private and its page needs a stored token, so this
  -- file only checks the pages that open without a database.
  describe "generated auth forms" do
    test "log in" do assert_token(Sessions.new(visit("/users/log_in"))) end
    test "register" do assert_token(Registrations.new(visit("/users/register"))) end
    test "reset password" do assert_token(Resets.new(visit("/users/reset_password"))) end
  end
end
MARCH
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
