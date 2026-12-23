"""What a capability takes, as its host wrote it: a flat shape, a JSON Schema, or a model class such as Pydantic's. A
JSON Schema is checked here, by a small validator that refuses, when the surface is made, any keyword it doesn't know:
ignoring one would let through what the host meant to stop. A model is checked by its own library. The same rules and
the same text as src/schema.js."""

from __future__ import annotations

import copy
import json
import math
import re
from functools import lru_cache

from ._schema_text import counted, fields_of, inside, is_schema, js_json, js_number, resolve, short_type
from ._shape import check_shape, forbidden_key, unknown_field, validate_shape

MAX_DEPTH = 100
MAX_CHECKS = 500_000
SHOWN = 3


def _is_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


_TYPES = {
    "string": ("a string", lambda v: isinstance(v, str)),
    "number": ("a number", _is_number),
    "integer": ("a whole number", lambda v: _is_number(v) and float(v).is_integer()),
    "boolean": ("a boolean", lambda v: isinstance(v, bool)),
    "object": ("an object", lambda v: isinstance(v, dict)),
    "array": ("an array", lambda v: isinstance(v, list)),
    "null": ("null", lambda v: v is None),
}


def _is_sub(v):
    return isinstance(v, (bool, dict))


def _is_list(v):
    return isinstance(v, list) and len(v) > 0 and all(map(_is_sub, v))


def _is_map(v):
    return isinstance(v, dict) and all(map(_is_sub, v.values()))


def _is_count(v):
    return _is_number(v) and float(v).is_integer() and v >= 0


def _is_type(v):
    return isinstance(v, str) and v in _TYPES


# Every keyword Graft checks, and what its value may be.
_KEYWORDS = {
    "$ref": lambda v: isinstance(v, str), "$defs": _is_map, "definitions": _is_map,
    "type": lambda v: _is_type(v) or (isinstance(v, list) and len(v) > 0 and all(map(_is_type, v))),
    "enum": lambda v: isinstance(v, list), "const": lambda v: True,
    "properties": _is_map, "additionalProperties": _is_sub, "propertyNames": _is_sub,
    "required": lambda v: isinstance(v, list) and all(isinstance(k, str) for k in v),
    "items": _is_sub, "prefixItems": _is_list, "minItems": _is_count, "maxItems": _is_count,
    "uniqueItems": lambda v: isinstance(v, bool),
    "minimum": _is_number, "maximum": _is_number, "exclusiveMinimum": _is_number, "exclusiveMaximum": _is_number,
    "multipleOf": lambda v: _is_number(v) and v > 0,
    "minLength": _is_count, "maxLength": _is_count,
    "pattern": lambda v: isinstance(v, str) and _regex(v) is not None,
    "allOf": _is_list, "anyOf": _is_list, "oneOf": _is_list,
}

# Keywords that only describe, so nothing is lost by not checking them.
_NOTES = frozenset({"title", "description", "default", "example", "examples", "format", "deprecated", "readOnly",
                    "writeOnly", "$comment", "contentEncoding", "contentMediaType", "discriminator"})


# What JavaScript's \\s matches, and everything else, as ranges for inside a class: Python's own differ.
_SPACE = r"\t-\r \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_NOT_SPACE = (r"\x00-\x08\x0e-\x1f!-\x9f\xa1-\u167f\u1681-\u1fff\u200b-\u2027\u202a-\u202e\u2030-\u205e"
              r"\u2060-\u2fff\u3001-\ufefe\uff00-\U0010ffff")


@lru_cache(maxsize=None)
def _regex(pattern: str):
    """A JavaScript pattern in Python's own syntax, or None. `$` matches only at the very end, `.` stops at every
    JavaScript line end, `\\d` and `\\w` are ASCII, and `\\s` is JavaScript's."""
    out, in_class = "", False
    for part in re.findall(r"\\.|\(\?<(?![=!])|.", pattern, re.DOTALL):
        if part == "[" and in_class:
            part = "\\["
        elif part in (r"\s", r"\S"):
            ranges = _SPACE if part == r"\s" else _NOT_SPACE
            part = ranges if in_class else f"[{ranges}]"
        elif part in "[]" and len(part) == 1:
            in_class = part == "["
        elif not in_class:
            part = {"$": r"\Z", ".": "[^\\n\\r\\u2028\\u2029]", "(?<": "(?P<"}.get(part, part)
        out += part
    try:
        return re.compile(out, re.ASCII)
    except re.error:
        return None


def _schema_problem(root: dict) -> str | None:
    """Why Graft can't check with this schema, naming the fix, or None."""
    known, refs = set(), []
    todo = [("", root)]
    for path, schema in todo:
        known.add(id(schema))
        if not isinstance(schema, dict):
            continue
        where = f" (at {path})" if path else ""
        for key, value in schema.items():
            if key in _NOTES or key.startswith("x-"):
                continue
            if key not in _KEYWORDS:
                return f'Graft can\'t check the JSON Schema keyword "{key}"{where}. Leave it out, and check that in run'
            if not _KEYWORDS[key](value):
                return f'"{key}"{where} can\'t be {_clip(js_json(value), 100)} in JSON Schema (2020-12)'
        if "$ref" in schema:
            refs.append((schema["$ref"], where))
        todo += [(f"{path}.{at}" if path else at, s) for at, s in inside(schema)]
    for ref, where in refs:
        target = resolve(root, ref)
        if target is None or id(target) not in known:
            return (f'$ref "{_clip(ref, 100)}"{where} points at no schema here. Put it in $defs, and point at it like '
                    '"#/$defs/Tag"')
    return None


class _TooMuch(Exception):
    pass


def _clip(text: str, limit: int) -> str:
    return text[:limit] + "…" if len(text) > limit else text


def _join(path: str, key) -> str:
    if isinstance(key, int):
        return f"{path}[{key}]"
    return f"{path}.{key}" if path else str(key)


def _named(path: str) -> str:
    return f'"{_clip(path, 100)}"' if path else "input"


def _same(a, b) -> bool:
    """Equal as JSON: 1 is 1.0, and isn't true."""
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, dict) and isinstance(b, dict):
        return len(a) == len(b) and all(k in b and _same(v, b[k]) for k, v in a.items())
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(map(_same, a, b))
    return a == b


def _canonical(value) -> str:
    """JSON with object keys sorted, so two equal values compare equal."""
    if isinstance(value, dict):
        return "{" + ",".join(f"{js_json(k)}:{_canonical(value[k])}" for k in sorted(value)) + "}"
    return f"[{','.join(map(_canonical, value))}]" if isinstance(value, list) else js_json(value)


def _is_multiple(v, of) -> bool:
    times = v / of
    return math.isfinite(times) and abs(times - round(times)) <= abs(times) * 2**-50


def _one_of(values: list) -> str:
    return f"should be {'' if len(values) == 1 else 'one of '}{_clip(', '.join(map(js_json, values)), 200)}"


def _problems(value, schema, path: str, by: dict, depth: int = 0):
    """Each thing wrong with a value, as (path, text), found as it's asked for. `text` is a function: most are never
    shown."""
    by["left"] -= 1
    if by["left"] < 0 or depth > MAX_DEPTH:
        raise _TooMuch
    if schema is True:
        return

    def wrong(says):
        return path, lambda: f"{_named(path)} {says()}"

    def inner(v, s, at=path):
        return _problems(v, s, at, by, depth + 1)

    if schema is False:
        yield wrong(lambda: "isn't allowed")
        return
    if "$ref" in schema:
        yield from inner(value, resolve(by["root"], schema["$ref"]))
    for values in (schema.get("enum"), [schema["const"]] if "const" in schema else None):
        if values is not None and not any(_same(v, value) for v in values):
            yield wrong(lambda: _one_of(values))
            return
    types = schema.get("type", [])
    types = types if isinstance(types, list) else [types]
    if types and not any(_TYPES[t][1](value) for t in types):
        yield wrong(lambda: "should be " + " or ".join(_TYPES[t][0] for t in types))
        return

    if _is_number(value):
        if "minimum" in schema and value < schema["minimum"]:
            yield wrong(lambda: f"should be at least {js_number(schema['minimum'])}")
        if "maximum" in schema and value > schema["maximum"]:
            yield wrong(lambda: f"should be at most {js_number(schema['maximum'])}")
        if "exclusiveMinimum" in schema and value <= schema["exclusiveMinimum"]:
            yield wrong(lambda: f"should be more than {js_number(schema['exclusiveMinimum'])}")
        if "exclusiveMaximum" in schema and value >= schema["exclusiveMaximum"]:
            yield wrong(lambda: f"should be less than {js_number(schema['exclusiveMaximum'])}")
        if "multipleOf" in schema and not _is_multiple(value, schema["multipleOf"]):
            yield wrong(lambda: f"should be a multiple of {js_number(schema['multipleOf'])}")
    elif isinstance(value, str):
        if len(value) < schema.get("minLength", 0):
            yield wrong(lambda: f"should have at least {counted(schema['minLength'], 'character')}")
        if len(value) > schema.get("maxLength", math.inf):
            yield wrong(lambda: f"should have at most {counted(schema['maxLength'], 'character')}")
        if "pattern" in schema and not _regex(schema["pattern"]).search(value):
            yield wrong(lambda: f"should match /{_clip(schema['pattern'], 200)}/")
    elif isinstance(value, list):
        if len(value) < schema.get("minItems", 0):
            yield wrong(lambda: f"should have at least {counted(schema['minItems'], 'item')}")
        if len(value) > schema.get("maxItems", math.inf):
            yield wrong(lambda: f"should have at most {counted(schema['maxItems'], 'item')}")
        if schema.get("uniqueItems") and len(set(map(_canonical, value))) < len(value):
            yield wrong(lambda: "should have no repeated items")
        first = schema.get("prefixItems", [])
        for i, v in enumerate(value):
            s = first[i] if i < len(first) else schema.get("items")
            if s is not None:
                yield from inner(v, s, _join(path, i))
    elif isinstance(value, dict):
        fields = schema.get("properties", {})
        for key in schema.get("required", []):
            if key not in value:
                at = _join(path, key)
                yield at, lambda: (f"{_named(at)} is required"
                                   + (f" ({short_type(fields[key], by['root'])})" if key in fields else ""))
        for key, v in value.items():
            at = _join(path, key)
            for _, text in inner(key, schema["propertyNames"], "") if "propertyNames" in schema else ():
                yield at, lambda: f"the name of {_named(at)} {text().removeprefix('input ')}"
            others = schema.get("additionalProperties")
            if key in fields:
                yield from inner(v, fields[key], at)
            elif others is False:
                yield at, lambda: unknown_field(_clip(at, 100), fields)
            elif others is not None:
                yield from inner(v, others, at)

    for s in schema.get("allOf", []):
        yield from inner(value, s)
    for key in ("anyOf", "oneOf"):
        if key not in schema:
            continue
        found = [next(inner(value, s), None) for s in schema[key]]
        fits = found.count(None)
        deeper = [p for p in found if p and p[0] != path]

        def forms():
            return short_type({key: schema[key]}, by["root"])

        if not fits:
            yield deeper[0] if len(deeper) == 1 else wrong(lambda: f"should be {forms()}")
        elif fits > 1 and key == "oneOf":
            yield wrong(lambda: f"should fit only one of {forms()}, and fits {fits}")


def _few(texts: list[str]) -> str | None:
    """A few sentences as one, or None for none."""
    return "; ".join([*texts[:SHOWN], *(["and more"] if len(texts) > SHOWN else [])]) or None


def _unknown(value, top: dict) -> str | None:
    """A top-level field the schema doesn't name is refused, unless the schema says it takes others: agents misspell
    fields."""
    if not isinstance(value, dict):
        return "input must be an object"
    key = None if top["open"] else next((k for k in value if k not in top["fields"]), None)
    return None if key is None else unknown_field(_clip(key, 100), top["fields"])


def _check_schema(value, root: dict) -> str | None:
    texts = []
    try:
        for _, text in _problems(value, root, "", {"root": root, "left": MAX_CHECKS}):
            texts.append(text())
            if len(texts) > SHOWN:
                break
    except _TooMuch:
        return "input is too big, or nested too deeply, to check. Send less at a time"
    return _few(texts)


def _issue_text(issue: dict) -> str:
    """What the host's own library says is wrong."""
    at = ""
    for part in issue.get("loc", ()):
        at = _join(at, part)
    return f"{_named(at)}: {issue['msg']}" if at else str(issue["msg"])


def open_input(given, label: str):
    """Read a capability's `input`. Returns its JSON, for the contract, and `check(value)`, which returns
    (problem, value): a sentence or None, and what `run` gets. `check` raises only if the host's own model fails.
    Raises ValueError naming the fix."""
    model = given if callable(getattr(given, "model_json_schema", None)) and callable(
        getattr(given, "model_validate", None)) else None
    if model is None and not (isinstance(given, dict) and is_schema(given)):
        validate_shape(given, label)
        shape = dict(given)
        return shape, lambda value: (check_shape(value, shape), value)
    if model is not None:
        try:
            given = model.model_json_schema()
        except Exception as error:
            raise ValueError(f"{label}: its model can't be written as JSON Schema: {error}. Input arrives as JSON, so "
                             "use types JSON has") from None
    try:
        schema = json.loads(json.dumps(given, allow_nan=False))
    except (TypeError, ValueError, RecursionError) as error:
        raise ValueError(f"{label}: its JSON Schema should be plain JSON: {error}") from None
    for key in ("$schema", "$id", "~standard"):
        schema.pop(key, None)
    bad = forbidden_key(schema)
    if bad:
        raise ValueError(f'{label}: field name "{bad}" is not allowed')
    problem = None if model is not None else _schema_problem(schema)
    if problem:
        raise ValueError(f"{label}: {problem}")
    top = fields_of(schema)
    if not top["object"]:
        raise ValueError(f'{label}: input should be an object: a flat shape like {{"title": "string"}}, a JSON Schema '
                         'with "type": "object" and "properties", or a Pydantic model')

    def check(value):
        problem = _unknown(value, top)
        if problem or model is None:
            return problem or _check_schema(value, schema), value
        try:
            try:
                return None, model.model_validate(copy.deepcopy(value))
            except Exception as error:
                if not callable(getattr(error, "errors", None)):
                    raise
                return _few([_issue_text(issue) for issue in error.errors()]) or "input doesn't fit", None
        except Exception as error:
            raise RuntimeError("The host's own input model failed") from error

    return schema, check
