---
title: Templates
description: Build HTML safely with the ~H sigil, from one line to a full page.
---

# Templates

You write HTML in Bastion with `~H`, right inside a March function. This page builds a list of messages; here is [the full module](examples/templates/message_page.march).

## One line of HTML

```march
fn greeting(name : String) : IOList do
  ~H"<h1>Hello, ${name}</h1>"
end
```

`${name}` inserts a value. It's escaped automatically: if `name` is `<b>Ada</b>`, visitors see those characters rather than bold text. That is what stops a message from running a script in someone else's browser.

> **March note:** `~H` before a string is a *sigil*. It tells March to treat the string as HTML. The result is an `IOList`, which is March's type for text assembled from pieces.

## Several lines

Use triple quotes for longer HTML. Fields work inside `${}`:

```march
fn row(message : Message) : IOList do
  ~H"""
  <li><strong>${message.author}</strong> ${message.body}</li>
  """
end
```

## Lists

There is no loop syntax to learn. Turn each item into HTML with `List.map`, join the pieces with `IOList.from_list`, and insert the result:

```march
fn message_list(messages : List(Message)) : IOList do
  let rows = IOList.from_list(List.map(messages, fn m -> row(m)))
  ~H"""
  <ul>${rows}</ul>
  """
end
```

## Strings are escaped, HTML isn't

Why wasn't `rows` escaped? Because of its type:

| You insert | What happens |
|---|---|
| a `String` | escaped, because it could be anything |
| an `IOList` from `~H` | inserted as HTML, because `~H` already made it safe |

So small templates fit inside bigger ones, and text from users stays text.

## Conditions

Use an ordinary `if`:

```march
fn body(messages : List(Message)) : IOList do
  if List.is_empty(messages) do
    ~H"<p>No messages yet.</p>"
  else
    message_list(messages)
  end
end
```

## Layouts and components

A reusable piece of HTML is a function that returns an `IOList`. A layout is one that takes the page's content:

```march
fn layout(title : String, content : IOList) : IOList do
  ~H"""
  <!DOCTYPE html>
  <html lang="en">
    <head><title>${title}</title></head>
    <body><main>${content}</main></body>
  </html>
  """
end
```

That is all you need for components. For pages that are mostly HTML, there is also a file format where components look like tags.

## Component files

A `.march.html` file is a component written as HTML. Turn the format on by adding this to your app's `forge.toml`:

```toml
[preprocessors]
".march.html" = "forge bastion.lower"
```

Put the files under `src/`, at the top of your app. The path gives the component its name: `src/ui/card.march.html` becomes `Ui.Card`.

```html
---
fn render(title : String, children : IOList, footer : IOList)
---
<section class="card">
  <h2>{title}</h2>
  {children}
  <footer>{footer}</footer>
</section>
```

Between the `---` lines is the component's function: its name is always `render`, and its parameters are what the component accepts. Below that is the HTML. Insert values with `{title}`, without the `$` you use in `~H`. The escaping rules are the same.

## Using a component

Write `<.` and the component's name:

```html
---
fn render(names : List(String))
---
<.Ui.Card title="Members">
  {#if List.is_empty(names)}
    <p>No members yet.</p>
  {:else}
    <ul>{#for name in names}<li>{name}</li>{/for}</ul>
  {/if}
  <:footer><a href="/signup">Join</a></:footer>
</.Ui.Card>
```

| You write | The component receives |
|---|---|
| `title="Members"` | the text `Members` as `title` |
| `title={name}` | the value of `name` as `title` |
| HTML between the tags | that HTML as `children` |
| `<:footer>...</:footer>` | that HTML as `footer`; this is a **named slot** |

A component with nothing inside closes itself: `<.Ui.Badge label="New" />`.

These files also have their own conditions and loops: `{#if}`, `{:else}` and `{/if}`, and `{#for item in list}` with `{/for}`. The part after `#if` or `in` is ordinary March.

`forge bastion.server` rebuilds these files when you save them. If you use `forge run` or `forge check` instead, build first:

```sh
forge build
forge run
```

`forge build` and `forge test` turn these files into March modules. `forge run` and `forge check` only use what the last build made, so without a build you get `Module not found` or see the old version of the page.

If you forget a parameter, the build prints the reason. It doesn't stop, though: it carries on with the last version that worked. If a change doesn't show up, look for a line starting with `Error:` in the build output.

```text
<.Ui.Card> is missing required parameter `footer`
```

## Calling a component from March

A component file is a module with a `render` function, so import it and call it:

```march
import Ui.MemberCard

fn index(conn : Conn) : Conn do
  let card = Ui.MemberCard.render(["Ada", "Grace"])
  Response.html(conn, 200, IOList.to_string(card))
end
```

## Sending the page

`Response.html` takes a `String`, so convert at the end:

```march
fn index(conn : Conn, messages : List(Message)) : Conn do
  let page = layout("Messages", body(messages))
  Response.html(conn, 200, IOList.to_string(page))
end
```

## Common mistakes

- **Seeing `&lt;h1&gt;` on the page.** You inserted a `String` of HTML. Have that function return the `~H` value itself, and call `IOList.to_string` only when sending.
- **Building HTML with `++`.** Joined strings aren't escaped, so a visitor's input could run as code. Use `~H`.

- **Using `{name}` in `~H`, or `${name}` in a `.march.html` file.** Each format has its own marker.
- **Editing files in `.forge/generated/`.** They are rebuilt from your `.march.html` files.

## Next

[Forms](forms.md) handles input from visitors.
