---
title: Forms
description: Show a form, check what was sent, and respond to it safely.
---

# Forms

A form has a familiar cycle: show it, check what was sent, then either show it again with errors or save and move on. This page builds a sign-up form that does all of that. Here is [the full module](examples/forms/signup_form.march).

## Say what's valid

A **gate** holds submitted values and any errors found in them:

```march
fn signup_gate(params : List((String, String))) : Gate.Gate do
  Gate.cast(params, ["name", "email"])
  |> Gate.validate_required(["name", "email"])
  |> Gate.validate_length("name", [Gate.LenMax(40)])
  |> Gate.validate_format("email", ".+@.+")
end
```

`Gate.cast` keeps only the fields you list and drops everything else. A visitor can't add an `admin` field and have it reach your code.

Each check adds an error if it fails. There are also `validate_number`, `validate_inclusion` for a fixed set of choices, and `validate_confirmation` for typing something twice. `validate_length` counts bytes, so accented letters and emoji count as more than one.

> **March note:** `Gate.Gate` is the type `Gate` inside the module `Gate`. If you write only `Gate`, `forge check` reports ``expected `Gate` but got `Gate.Gate` ``.

## Show the form

```march
fn page(conn : Conn, gate : Option(Gate.Gate)) : IOList do
  let flashes = Flash.FlashGroup.render(conn)
  let name    = Form.Input.render("name", "text", "Name", gate)
  let email   = Form.Input.render("email", "email", "Email", gate)
  ~H"""
  ${flashes}
  <form method="post" action="/signup">
    ${name}
    ${email}
    <button type="submit">Sign up</button>
  </form>
  """
end
```

`Form.Input.render` writes a label and an input. Given a gate, it also fills in what the visitor typed and shows the error for that field. There is no gate on the first visit, so `gate` is an `Option`.

Form components also exist for `Textarea` and `Select`.

## Handle what was sent

```march
fn create(conn : Conn) : Conn do
  let gate = signup_gate(Request.body_params(conn))
  if Gate.valid(gate) do
    conn
    |> Flash.put("info", "Thanks for signing up!")
    |> Response.redirect("/signup")
  else
    Response.html(conn, 422, IOList.to_string(page(conn, Some(gate))))
  end
end
```

- **If it's valid,** this is where you'd save the data. Then redirect, so that reloading the page doesn't send the form twice.
- **If it isn't,** show the same page with the gate. The visitor sees what to fix, and keeps what they typed.

## Show a message once

`Flash.put` saves a message that survives the redirect. The next page shows it and clears it:

```march
fn new(conn : Conn) : Conn do
  let html = IOList.to_string(page(conn, None))
  Response.html(Flash.clear(conn), 200, html)
end
```

Build the page first, then clear. Rendering the message doesn't remove it, so without `Flash.clear` it would show on every visit.

## Block forged requests

Without protection, another website could submit your form using a visitor's login. This is called cross-site request forgery, or CSRF. Bastion puts a secret token in the visitor's session and in your form, and rejects any submission where they don't match:

```march
fn call(conn : Conn, secret : String) : Conn do
  let conn = Bastion.Session.load(conn, secret)
  let conn = CSRF.ensure_token(conn)
  let conn = CSRF.protect(conn)
  match HttpServer.halted(conn) do
  true  -> conn
  false -> Router.dispatch(router(), conn)
  end
end
```

1. `Session.load` reads the visitor's session from a signed cookie.
2. `CSRF.ensure_token` creates a token if there isn't one.
3. `CSRF.protect` checks it on every request that could change something. If the token is missing or wrong, it answers 403 and the form code never runs.

You may have noticed the form has no token field. `~H` adds it to any `<form method="post">` for you. It reads the token from a variable called `conn`, so keep that name in functions that contain a form.

> **March note:** writing `let conn = ...` again doesn't change the old value. It gives the name to a new one, which is a common way to pass a `Conn` through several steps.

## The secret

`secret` signs the session cookie, and anyone who has it can forge sessions. Use a long random value, keep it out of your code in production, and pass it in from an environment variable. A placeholder is fine while you develop.

To try the form, save it as `lib/signup_form.march`. In `lib/hello.march`, add `import SignupForm` and change `plug(c)` to `SignupForm.call(c, "a-long-placeholder-for-development-only")`. Then open <http://localhost:4000/signup>.

## Common mistakes

- **A 403 on every submission.** The session or CSRF steps aren't running before your router, or the form is in a function with no `conn`.
- **Checking only in the browser.** `required` in HTML helps visitors, but anyone can skip it. The gate is the check that counts.

## Next

That's the core of Bastion. See the [guide index](README.md) for what's coming next.
