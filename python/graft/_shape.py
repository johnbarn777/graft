"""Input shapes: `{ field: "string" | "number" | "boolean" | "object" | "array" | "any" }`, `?` for optional."""

from __future__ import annotations

import json
import math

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


def check_shape(value, shape: dict) -> str | None:
    """A sentence describing what's wrong with `value`, or None if it fits `shape`."""
    if not isinstance(value, dict):
        return "input must be an object"
    for key in value:
        if key in FORBIDDEN:
            return f'field name "{key}" is not allowed'
        if key not in shape:
            known = ", ".join(shape)
            return f'unknown field "{key}"' + (f"; expected {known}" if known else "; it takes no input")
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
    for key, spec in shape.items():
        if not isinstance(spec, str) or spec.rstrip("?") not in TYPES:
            raise ValueError(f'{where}: field "{key}" has type {spec!r}; use {", ".join(TYPES)}, with "?" for optional')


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
