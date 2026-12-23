"""Input shapes: `{ field: "string" | "number" | "boolean" | "object" | "array" | "any" }`, `?` for optional."""

from __future__ import annotations

import json
import math
import re

FORBIDDEN = frozenset({"__proto__", "constructor", "prototype"})


def _number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


TYPES = {
    "string": lambda v: isinstance(v, str),
    "number": _number,
    "boolean": lambda v: isinstance(v, bool),
    "object": lambda v: isinstance(v, dict),
    "array": lambda v: isinstance(v, list),
    "any": lambda v: True,
}

_MISSING = object()


def unknown_field(key: str, known) -> str:
    return f'unknown field "{key}"' + (f"; expected {', '.join(known)}" if known else "; it takes no input")


def check_shape(value, shape: dict) -> str | None:
    """A sentence describing what's wrong with `value`, or None if it fits `shape`."""
    if not isinstance(value, dict):
        return "input must be an object"
    for key in value:
        if key in FORBIDDEN:
            return f'field name "{key}" is not allowed'
        if key not in shape:
            return unknown_field(key, shape)
    for key, spec in shape.items():
        optional = spec.endswith("?")
        kind = spec[:-1] if optional else spec
        if kind not in TYPES:
            raise ValueError(f'Unknown type "{spec}" in capability input; use {", ".join(TYPES)}')
        got = value.get(key, _MISSING)
        if got is _MISSING:
            if not optional:
                return f'"{key}" is required ({kind})'
            continue
        if not TYPES[kind](got):
            return f'"{key}" should be a {kind}'
    return None


def validate_shape(shape: dict, where: str):
    if not isinstance(shape, dict):
        raise ValueError(f'{where} should map each field to its type, like {{ title: "string" }}')
    for key, spec in shape.items():
        if key in FORBIDDEN:
            raise ValueError(f'{where}: field name "{key}" is not allowed')
        if not isinstance(spec, str) or (spec[:-1] if spec.endswith("?") else spec) not in TYPES:
            raise ValueError(f'{where}: field "{key}" has type {spec!r}; use {", ".join(TYPES)}, with "?" for optional')


def forbidden_key(value) -> str | None:
    """The first prototype key (__proto__, constructor, prototype) anywhere in a JSON value, or None."""
    stack = [value]
    while stack:
        v = stack.pop()
        if isinstance(v, dict):
            for key in v:
                if key in FORBIDDEN:
                    return key
            stack.extend(v.values())
        elif isinstance(v, list):
            stack.extend(v)
    return None


_FIELD = re.compile(r"[a-zA-Z_]\w{0,63}", re.ASCII)


def command_problem(command: dict) -> str | None:
    """What's wrong with a command a feature declared, as the sandbox described it
    (`run` true if callable; `does` and `input` None if absent, False if the wrong
    kind), or None if it's fine. All of it comes from feature code, which can even
    fake the description, so anything but the exact expected types is refused."""
    if not isinstance(command, dict):
        return "commands should map each name to an async function, or to { does, input, run }"
    label = f'command "{_clip(command.get("name"))}"'
    does, shape = command.get("does"), command.get("input")
    if not isinstance(command.get("name"), str) or command.get("run") is not True:
        return f"{label} should be an async function, or {{ does, input, run }} with a run function"
    if does is not None and not isinstance(does, str):
        return f'{label}: "does" should be a sentence (a string)'
    if shape is None:
        return None
    if not isinstance(shape, dict):
        return f'{label}: "input" should map each field to its type, like {{ title: "string", count: "number?" }}'
    for key, spec in shape.items():
        if not _FIELD.fullmatch(key) or key in FORBIDDEN:
            return f'{label}: input field "{_clip(key)}" should be a plain name, like "title"'
        kind = spec[:-1] if isinstance(spec, str) and spec.endswith("?") else spec
        if not isinstance(kind, str) or kind not in TYPES:
            text = json.dumps(spec, ensure_ascii=False, separators=(",", ":"))
            return (f'{label}: input field "{key}" has type {_clip(text)}; use {", ".join(TYPES)}, '
                    'with "?" for optional')
    return None


def command_input_problem(command: str, value, shape: dict) -> str | None:
    """Why `value` doesn't fit a command's declared shape, naming the fix, or None if it fits."""
    problem = check_shape(value, shape)
    if not problem:
        return None
    takes = f". It takes {render_shape(shape).replace('`', '')}" if shape else ""
    return f'"{_clip(command)}": {problem}{takes}'


def _clip(text, limit: int = 100) -> str:
    text = str(text)
    return text[:limit] + "…" if len(text) > limit else text


def parse_input(text: str):
    """Parse JSON from the sandbox. Returns (value, forbidden_key_or_None); raises ValueError if it isn't JSON."""
    found = []

    def pairs(items):
        for k, _ in items:
            if k in FORBIDDEN:
                found.append(k)
        return {k: v for k, v in items if k not in FORBIDDEN}

    value = json.loads(text, object_pairs_hook=pairs, parse_constant=_no_constant,
                       parse_int=_js_int, parse_float=_js_float)
    # Objects are visited innermost first, like JSON.parse's reviver; name the
    # last forbidden key seen, as the Node SDK does.
    return value, (found[-1] if found else None)


def _no_constant(name):
    raise ValueError(f"{name} is not JSON")


def _js_float(text):
    """Numbers are JavaScript numbers: doubles. One too big for a double isn't accepted."""
    value = float(text)
    if not math.isfinite(value):
        raise ValueError(f"{text[:20]} is too large a number")
    return value


def _js_int(text):
    value = int(text)
    if abs(value) <= 2**53:
        return value
    try:
        return _js_float(text)
    except OverflowError:
        raise ValueError(f"{text[:20]} is too large a number") from None


def render_shape(shape: dict) -> str:
    if not shape:
        return "—"
    parts = [f"{k}?: {t[:-1]}" if t.endswith("?") else f"{k}: {t}" for k, t in shape.items()]
    return "`{ " + ", ".join(parts) + " }`"
