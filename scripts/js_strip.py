"""Keep only the parts of generated JavaScript that its entry point can reach.

Used by build_march_js.py on March's JavaScript output, March's runtime and the
host modules. All three are lists of top-level declarations, and nothing else is
accepted. Removing one that is needed would only show in a browser, so this works
on names alone and in doubt keeps code:

- The source is read as tokens, so that names in strings, comments and regular
  expressions do not count. A name inside a template's ${...} does.
- Any other use of a declaration's name reaches it, even if a local of that name
  is meant. Only `.name` and `name:` in an object do not count: a property lookup,
  computed or not, cannot find a declaration.
- Something with an effect when it is declared is always kept.
- eval and Function, which could reach a name we do not see, are refused.

check_names then reads the result afresh and refuses a name that is declared
nowhere and is not the browser's.
"""

import re
from dataclasses import dataclass


class StripError(Exception):
    pass


@dataclass
class Token:
    kind: str  # name, number, string, template, regex or punct
    text: str
    start: int
    end: int
    line: int


@dataclass
class Declaration:
    name: str
    text: str
    uses: set[str]
    has_effect: bool


KEYWORDS = set("""
await async break case catch class const continue debugger default delete do else
export extends false finally for function if import in instanceof let new null of
return static super switch this throw true try typeof var void while with yield
""".split())

# After these, a slash starts a regular expression.
BEFORE_VALUE = KEYWORDS - {"false", "null", "super", "this", "true"}

# The names of the language and the browser that the scripts may use.
GLOBALS = set("""
Array ArrayBuffer BigInt Boolean DataView Date Error Infinity Map Math NaN Number
Object Promise RangeError RegExp Set String Symbol TypeError Uint8Array WeakMap
arguments isFinite isNaN parseFloat parseInt undefined
Headers Response TextDecoder TextEncoder URL URLSearchParams caches clearTimeout
console crypto fetch performance queueMicrotask self setTimeout
CustomEvent FormData document location navigator window
""".split())

# Not the browser's, so code that uses it must first ask typeof whether it is there.
MAYBE_GLOBALS = {"process"}

SPACE = re.compile(r"\s+|//[^\n]*|/\*.*?\*/", re.S)
NAME = re.compile(r"[A-Za-z_$][\w$]*")
NUMBER = re.compile(r"0[xXbBoO][\da-fA-F_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?n?")
STRING = re.compile(r'"(?:[^"\\\n]|\\.)*"' r"|'(?:[^'\\\n]|\\.)*'", re.S)
REGEX = re.compile(r"/(?![*/])(?:[^\\/\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+/[a-z]*")
PUNCT = re.compile(r">>>=|\.\.\.|===|!==|\*\*=|<<=|>>=|>>>|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|&&|\|\|"
                   r"|\?\?|\?\.(?!\d)|\+\+|--|\+=|-=|\*=|/=|%=|&=|\|=|\^=|<<|>>|\*\*"
                   r"|[{}()\[\];,<>+\-*/%&|^!~?:=.#@]")
TEMPLATE_TEXT = re.compile(r"(?:[^`\\$]|\\.|\$(?!\{))*", re.S)
PAIRS = {"(": ")", "[": "]", "{": "}"}


def tokenize(source: str) -> list[Token]:
    """The tokens of a script, with those inside a template's ${...}."""
    tokens: list[Token] = []
    # Open brackets. A template's ${ is "${", closed by }.
    open_brackets: list[str] = []
    at, line = 0, 1

    def fail(why: str):
        raise StripError(f"line {line}: {why}: {source[at:at + 60]!r}")

    def take(kind: str, end: int):
        nonlocal at, line
        tokens.append(Token(kind, source[at:end], at, end, line))
        line += source.count("\n", at, end)
        at = end

    def take_template(first: int):
        # From a ` or the } that closes ${, to the next ${ or the closing `.
        end = TEMPLATE_TEXT.match(source, at + first).end()
        if source.startswith("${", end):
            open_brackets.append("${")
            take("template", end + 2)
        elif source.startswith("`", end):
            take("template", end + 1)
        else:
            fail("unclosed template")

    while at < len(source):
        if space := SPACE.match(source, at):
            line += space[0].count("\n")
            at = space.end()
            continue
        char = source[at]
        if char == "`":
            take_template(1)
        elif char == "}" and open_brackets and open_brackets[-1] == "${":
            open_brackets.pop()
            take_template(1)
        elif match := NAME.match(source, at):
            take("name", match.end())
        elif char in "\"'":
            if match := STRING.match(source, at):
                take("string", match.end())
            else:
                fail("unclosed string")
        elif match := NUMBER.match(source, at):
            take("number", match.end())
        elif char == "/" and starts_value(tokens):
            if match := REGEX.match(source, at):
                take("regex", match.end())
            else:
                fail("neither a division nor a regular expression")
        elif match := PUNCT.match(source, at):
            if char in PAIRS:
                open_brackets.append(char)
            elif char in ")]}":
                if not open_brackets or PAIRS.get(open_brackets.pop()) != char:
                    fail("unbalanced brackets")
            take("punct", match.end())
        else:
            fail("unknown character")
    if open_brackets:
        fail("unbalanced brackets")
    return tokens


def starts_value(tokens: list[Token]) -> bool:
    """Whether a value, not an operator, comes next.

    A slash after `}` is ambiguous without a parser, and refused.
    """
    if not tokens:
        return True
    last = tokens[-1]
    if last.kind == "name":
        is_property = len(tokens) > 1 and tokens[-2].text in (".", "?.")
        return last.text in BEFORE_VALUE and not is_property
    if last.text == "}":
        raise StripError(f"line {last.line}: a slash after }} may be a division or a regular expression")
    if last.kind == "template":
        return last.text.endswith("${")
    if last.text == ")":
        head = tokens[opening(tokens, len(tokens) - 1) - 1].text
        return head in ("if", "while", "for", "with")
    return last.kind == "punct" and last.text not in ("]", "++", "--")


def closing(tokens: list[Token], at: int) -> int:
    """The index of the bracket that closes the one at `at`."""
    depth = 0
    for index in range(at, len(tokens)):
        text = tokens[index].text
        if tokens[index].kind == "punct":
            depth += (text in PAIRS) - (text in ")]}")
        if depth == 0:
            return index
    raise StripError(f"line {tokens[at].line}: unclosed bracket")


def opening(tokens: list[Token], at: int) -> int:
    """The index of the bracket that the one at `at` closes."""
    depth = 0
    for index in range(at, -1, -1):
        text = tokens[index].text
        if tokens[index].kind == "punct":
            depth += (text in ")]}") - (text in PAIRS)
        if depth == 0:
            return index
    raise StripError(f"line {tokens[at].line}: unopened bracket")


def references(tokens: list[Token]) -> list[Token]:
    """The names used in some code, but not properties, object keys or labels."""
    found = []
    for index, token in enumerate(tokens):
        if token.kind != "name" or token.text in KEYWORDS:
            continue
        before = tokens[index - 1].text if index else ""
        after = tokens[index + 1].text if index + 1 < len(tokens) else ""
        is_property = before in (".", "?.")
        # Not in `a ? b : c`, nor in `case b:`.
        is_key_or_label = after == ":" and before in ("{", ",", ";", "}", "")
        is_jump = before in ("break", "continue") and token.line == tokens[index - 1].line
        if not (is_property or is_key_or_label or is_jump):
            found.append(token)
    return found


def split(source: str) -> list[Declaration]:
    """The top-level declarations of a module, without `export` and comments between them."""
    tokens = tokenize(source)
    declarations = []
    at = 0
    while at < len(tokens):
        first = at + (tokens[at].text == "export")
        words = [token.text for token in tokens[first:first + 2]]
        if words[:1] == ["function"] or words == ["async", "function"]:
            name = first + (2 if words[0] == "async" else 1)
            if tokens[name].kind != "name" or tokens[name + 1].text != "(":
                raise StripError(f"line {tokens[name].line}: cannot read this function")
            body = closing(tokens, name + 1) + 1
            if tokens[body].text != "{":
                raise StripError(f"line {tokens[body].line}: cannot read this function")
            last = closing(tokens, body)
            has_effect = False
        elif words[:1] in (["const"], ["let"]):
            name = first + 1
            if tokens[name].kind != "name" or tokens[name + 1].text != "=":
                raise StripError(f"line {tokens[name].line}: cannot read this declaration")
            last = end_of_value(tokens, name + 2)
            has_effect = not is_inert(tokens[name + 2:last])
        else:
            raise StripError(f"line {tokens[first].line}: neither a function, const nor let: "
                             + source[tokens[first].start:][:60])
        declared = tokens[first:last + 1]
        declarations.append(Declaration(
            tokens[name].text, source[declared[0].start:declared[-1].end],
            {token.text for token in references(declared)}, has_effect))
        at = last + 1
    names = [declaration.name for declaration in declarations]
    if twice := {name for name in names if names.count(name) > 1}:
        raise StripError("declared twice: " + ", ".join(sorted(twice)))
    if taken := KEYWORDS & set(names):
        raise StripError("not read as names here: " + ", ".join(sorted(taken)))
    return declarations


def end_of_value(tokens: list[Token], at: int) -> int:
    """The index of the semicolon that ends a declaration with one name."""
    while at < len(tokens):
        text = tokens[at].text
        if tokens[at].kind == "punct" and text in PAIRS:
            at = closing(tokens, at)
        elif text == ";":
            return at
        elif text == "," or text in ("const", "let", "var", "export"):
            raise StripError(f"line {tokens[at].line}: a declaration needs one name and a semicolon")
        at += 1
    raise StripError("the last declaration has no semicolon")


def is_inert(value: list[Token]) -> bool:
    """Whether evaluating this value does nothing but make it."""
    texts = [token.text for token in value]
    # March's closure object around a function: { _0: (...) => ... }
    if texts[:3] == ["{", "_0", ":"] and closing(value, 0) == len(value) - 1:
        return is_arrow(value[3:-1])
    if is_arrow(value):
        return True
    # A constructor that only allocates may be called; anything else that calls,
    # assigns or reads a property might do something.
    for index, text in enumerate(texts):
        if value[index].kind == "template":
            return False  # it may be tagged, which is a call
        if value[index].kind not in ("punct", "name"):
            continue
        if text == "new":
            if texts[index + 1] not in ("ArrayBuffer", "DataView", "Map", "TextEncoder"):
                return False
        elif text == "(":
            is_call = index > 0 and (value[index - 1].kind == "name" or texts[index - 1] in (")", "]", "}", "?."))
            if is_call and texts[index - 2:index - 1] != ["new"]:
                return False
        elif text in ("await", "delete", "++", "--", "=>", "function") or (
                text.endswith("=") and text not in ("===", "!==", "==", "!=", "<=", ">=")):
            return False
    return True


def is_arrow(value: list[Token]) -> bool:
    """Whether a value is one arrow function, whose body runs only when it is called."""
    at = 1 if value and value[0].text == "async" else 0
    if at >= len(value):
        return False
    end = closing(value, at) if value[at].text == "(" else at
    if value[at].text != "(" and value[at].kind != "name":
        return False
    if end + 1 >= len(value) or value[end + 1].text != "=>":
        return False
    # A comma would start a second property or value.
    index = end + 2
    while index < len(value):
        if value[index].kind == "punct" and value[index].text in PAIRS:
            index = closing(value, index)
        elif value[index].text == ",":
            return False
        index += 1
    return True


def reach(declarations: list[Declaration], roots: set[str]) -> list[Declaration]:
    """The declarations that the roots, or one with an effect, can reach; in their order."""
    by_name = {declaration.name: declaration for declaration in declarations}
    if missing := roots - by_name.keys():
        raise StripError("not declared: " + ", ".join(sorted(missing)))
    reached: set[str] = set()
    waiting = list(roots) + [declaration.name for declaration in declarations if declaration.has_effect]
    while waiting:
        name = waiting.pop()
        if name in by_name and name not in reached:
            reached.add(name)
            waiting.extend(by_name[name].uses)
    return [declaration for declaration in declarations if declaration.name in reached]


def check_names(code: str, declared: set[str]) -> None:
    """Refuse code that uses a name declared neither around it, in it nor by the browser."""
    tokens = tokenize(code)
    known = declared | locals_of(tokens) | GLOBALS
    known |= MAYBE_GLOBALS & {b.text for a, b in zip(tokens, tokens[1:]) if a.text == "typeof"}
    for token in references(tokens):
        if token.text in ("eval", "Function"):
            raise StripError(f"{token.text} could use a name that was removed")
        if token.text not in known:
            raise StripError(f"{token.text} is not declared: " + code.split("\n")[token.line - 1].strip())


def locals_of(tokens: list[Token]) -> set[str]:
    """The names that functions, parameters and let, const and catch declare."""
    found: set[str] = set()
    for index, token in enumerate(tokens):
        after = tokens[index + 1] if index + 1 < len(tokens) else None
        if token.text == "=>":
            before = tokens[index - 1]
            if before.text == ")":
                found |= bound(tokens[opening(tokens, index - 1) + 1:index - 1])
            else:
                found.add(before.text)
        elif token.kind != "name" or after is None:
            continue
        elif token.text == "function":
            if after.kind == "name":
                found.add(after.text)
                index += 1
            found |= bound(tokens[index + 2:closing(tokens, index + 1)])
        elif token.text == "catch" and after.text == "(":
            found |= bound(tokens[index + 2:closing(tokens, index + 1)])
        elif token.text in ("const", "let", "var"):
            found |= bound(tokens[index + 1:end_of_binding(tokens, index + 1)])
    return found


def end_of_binding(tokens: list[Token], at: int) -> int:
    """Where a let or const ends: at a semicolon, `of`, `in` or the bracket around it."""
    while at < len(tokens):
        text = tokens[at].text
        if tokens[at].kind == "punct" and text in PAIRS:
            at = closing(tokens, at)
        elif text in (";", "of", "in", ")", "}"):
            return at
        at += 1
        ends_value = tokens[at - 1].kind != "punct" or tokens[at - 1].text in (")", "]", "}")
        if (ends_value and tokens[at - 1].text not in BEFORE_VALUE and at < len(tokens)
                and tokens[at].kind == "name" and tokens[at].text not in ("in", "instanceof", "of")):
            raise StripError(f"missing semicolon before {tokens[at].text}")
    return at


def bound(pattern: list[Token]) -> set[str]:
    """The names a parameter list or the left side of a declaration binds."""
    found: set[str] = set()
    index = 0
    while index < len(pattern):
        text = pattern[index].text
        if text == "=":
            # A default or initial value, up to the next comma.
            while index < len(pattern) and pattern[index].text != ",":
                if pattern[index].kind == "punct" and pattern[index].text in PAIRS:
                    index = closing(pattern, index)
                index += 1
        elif pattern[index].kind == "punct" and text in PAIRS:
            end = closing(pattern, index)
            found |= bound(pattern[index + 1:end])
            index = end
        elif pattern[index].kind == "name":
            if index + 1 == len(pattern) or pattern[index + 1].text != ":":
                found.add(text)
        index += 1
    return found
