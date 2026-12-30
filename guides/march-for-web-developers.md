---
title: March for web developers
description: Just enough of the March language to read and write Bastion apps.
---

# March for web developers

This page covers the March you'll meet in the other guides. If you've written JavaScript, Python or Ruby, most of it will look familiar. For the full language, see the [March tour](https://march-lang.org/docs/tour/).

All the code here belongs to one module:

```march
mod Primer do
```

A module groups functions and types, and ends with a matching `end`. The file name is the module name in lower case with underscores: `Primer` lives in `primer.march`, and `PageController` in `page_controller.march`.

## Functions

```march
fn greeting(name : String) : String do
  "Hello, " ++ shout(name)
end

pfn shout(text : String) : String do
  String.to_uppercase(text) ++ "!"
end
```

- `fn` is public. `pfn` is private to the module.
- The last expression is the result. There is no `return`.
- `++` joins strings.

`Primer.greeting("Ada")` gives `"Hello, ADA!"`.

## Records, names and `if`

A record is a set of named fields:

```march
type Message = { author : String, body : String }
```

```march
fn summary(message : Message) : String do
  let length = String.byte_size(message.body)
  let size = if length > 20 do "long" else "short" end
  message.author ++ " wrote a ${size} message"
end
```

- `let` names a value.
- `if` is an expression, so it gives back a value you can name. Always write the `else`.
- `${size}` inserts a value into a string.

Values don't change once they're made. To "edit" a record, you make a copy with some fields replaced:

```march
fn edit(message : Message, body : String) : Message do
  { message with body: body }
end
```

The original message is untouched.

## Types with alternatives, and `match`

A type can list the forms a value may take. Some forms carry data:

```march
type Status = Draft | Published | Scheduled(String)
```

`match` picks a branch by form, and takes out the data:

```march
fn label(status : Status) : String do
  match status do
  Draft           -> "Not published yet"
  Published       -> "Live"
  Scheduled(date) -> "Goes live on " ++ date
  end
end
```

You'll use `match` constantly. It replaces `switch`, and most null checks too.

## Missing values: `Option`

March has no `null`. A value that might be missing is an `Option`: either `Some(value)` or `None`.

```march
fn find_by(messages : List(Message), author : String) : Option(Message) do
  match List.filter(messages, fn m -> m.author == author) do
  Nil            -> None
  Cons(first, _) -> Some(first)
  end
end
```

Callers have to `match` on the result to get the message, so they can't forget the missing case.

Two more things appear here:

- `fn m -> m.author == author` is a function without a name, like JavaScript's `m => m.author === author`.
- A list is either empty (`Nil`) or a first item and the rest (`Cons(first, rest)`). `_` means "I don't need this part". You can write lists as `[1, 2, 3]`.

## Things that can fail: `Result`

March code reports ordinary failures by returning a `Result`: `Ok(value)` or `Err(reason)`.

```march
fn page_number(raw : String) : Result(Int, String) do
  match string_to_int(raw) do
  Some(n) -> if n > 0 do Ok(n) else Err("page must be positive") end
  None    -> Err("page must be a number")
  end
end
```

`Result(Int, String)` means "an `Int` if it worked, a `String` if it didn't".

## Pipes

`|>` passes the value on its left as the first argument of the function on its right:

```march
fn authors(messages : List(Message)) : String do
  messages
  |> List.map(fn m -> m.author)
  |> String.join(", ")
end
```

Read it top to bottom: take the messages, get each author, join them with commas. Bastion uses pipes to build routers and responses.

## Atoms

A word starting with a colon, such as `:get`, is an atom: a constant that is just its own name. Bastion uses atoms for HTTP methods.

## Permissions: `needs`

Near the top of many modules you'll see lines such as `needs IO.NetListen` or `needs IO.FileRead`. March tracks which modules can touch the outside world. A module that sends responses, reads files or generates random values should say so. The generated files and the examples in these guides already have the lines they need, so start from the closest one.

## Next

[Project structure](project-structure.md) shows where all this goes in an app.
