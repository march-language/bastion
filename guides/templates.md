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

## Next

[Forms](forms.md) handles input from visitors.
