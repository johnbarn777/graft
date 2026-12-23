"""Reading a JSON Schema: the fields an input takes, for the version checks, and its text for GRAFT.md. It reads
contracts as JSON, so it copes with keywords it doesn't know: the host's own library may be what checks them. The same
rules and the same text as src/schema-text.js."""

from __future__ import annotations

import json
import re

from ._shape import render_shape


def is_schema(value: dict) -> bool:
    """Whether a capability's input is a schema: a flat shape's values are all strings."""
    return any(isinstance(v, (dict, list)) for v in value.values())


def resolve(root: dict, ref):
    """What a local $ref ("#", "#/$defs/Tag") points at, or None."""
    if not isinstance(ref, str) or not (ref == "#" or ref.startswith("#/")):
        return None
    at = root
    for part in ref.split("/")[1:]:
        part = part.replace("~1", "/").replace("~0", "~")
        if not isinstance(at, dict) or part not in at:
            return None
        at = at[part]
    return at


def inside(schema: dict):
    """The schemas directly inside one, each with where it is, like ("properties.tags", { ... })."""
    for key in ("items", "additionalProperties", "propertyNames"):
        if key in schema:
            yield key, schema[key]
    for key in ("prefixItems", "allOf", "anyOf", "oneOf"):
        if isinstance(schema.get(key), list):
            for i, s in enumerate(schema[key]):
                yield f"{key}[{i}]", s
    for key in ("properties", "$defs", "definitions"):
        if isinstance(schema.get(key), dict):
            for name, s in schema[key].items():
                yield f"{key}.{name}", s


def _together(schema: dict, root: dict) -> list:
    """What applies to the same value as a schema does, all at once: what it refers to, and its allOf."""
    return [*([resolve(root, schema["$ref"])] if "$ref" in schema else []), *schema.get("allOf", [])]


def fields_of(root: dict) -> dict:
    """The top-level fields an object schema takes, also through $ref, allOf, anyOf and oneOf: name -> { schemas,
    required }. `open` when it says it takes others, and `object` when it takes only objects."""
    seen: dict[int, dict] = {}

    def visit(schema):
        found = {"fields": {}, "open": False, "object": False}
        if not isinstance(schema, dict):
            return found
        if id(schema) in seen:
            return seen[id(schema)]
        seen[id(schema)] = found
        fields = found["fields"]

        def add(name, schemas, required):
            field = fields.setdefault(name, {"schemas": [], "required": False})
            field["schemas"] = [*field["schemas"], *schemas]
            field["required"] = field["required"] or required

        found["object"] = schema.get("type") == "object" or isinstance(schema.get("properties"), dict)
        found["open"] = (isinstance(schema.get("patternProperties"), dict)
                         or schema.get("additionalProperties", False) is not False)
        for name, s in (schema.get("properties") or {}).items():
            add(name, [s], False)
        for part in [visit(s) for s in _together(schema, root)]:
            found["object"] = found["object"] or part["object"]
            found["open"] = found["open"] or part["open"]
            for name, f in list(part["fields"].items()):
                add(name, f["schemas"], f["required"])
        for branches in (schema.get("anyOf"), schema.get("oneOf")):
            if not branches:
                continue
            parts = [visit(s) for s in branches]
            found["object"] = found["object"] or all(p["object"] for p in parts)
            found["open"] = found["open"] or any(p["open"] for p in parts)
            for part in parts:
                for name, f in list(part["fields"].items()):
                    add(name, f["schemas"], all(p["fields"].get(name, {}).get("required") for p in parts))
        for name in schema.get("required") or []:
            if name in fields:
                fields[name]["required"] = True
        return found

    return visit(root)


def _type_of(v) -> str:
    if v is None:
        return "null"
    if isinstance(v, bool):
        return "boolean"
    if isinstance(v, (int, float)):
        return "integer" if v == int(v) else "number"
    return "string" if isinstance(v, str) else "array" if isinstance(v, list) else "object"


def _types_of(schema, root: dict, seen=()) -> list[str]:
    """The types a schema takes, or ["any"]."""
    if schema is False:
        return []
    if not isinstance(schema, dict) or any(schema is s for s in seen):
        return ["any"]
    if "type" in schema:
        return schema["type"] if isinstance(schema["type"], list) else [schema["type"]]

    def inner(s):
        return _types_of(s, root, (*seen, schema))

    branches = schema.get("anyOf", schema.get("oneOf"))
    if "enum" in schema:
        types = [_type_of(v) for v in schema["enum"]]
    elif "const" in schema:
        types = [_type_of(schema["const"])]
    elif branches is not None:
        types = [t for s in branches for t in inner(s)]
    else:
        types = next((t for t in map(inner, _together(schema, root)) if "any" not in t), ["any"])
    return ["any"] if "any" in types else list(dict.fromkeys(types))


def summary_of(value: dict) -> dict:
    """An input as a flat shape, to compare versions: { limit: "integer?", due: "string|null" }, with "*" if it takes
    other fields."""
    if not is_schema(value):
        return value
    top = fields_of(value)
    summary = {}
    for name, f in top["fields"].items():
        types = list(dict.fromkeys(t for s in f["schemas"] for t in _types_of(s, value)))
        summary[name] = ("any" if "any" in types else "|".join(types)) + ("" if f["required"] else "?")
    return {**summary, **({"*": "any?"} if top["open"] else {})}


def js_number(n) -> str:
    """A number as JavaScript's String(n) writes it: 5, not 5.0, and 1e-7, not 1e-07."""
    if float(n).is_integer() and abs(n) < 1e21:
        return str(int(n))
    text = repr(float(n))
    mantissa, _, exponent = text.partition("e")
    if exponent and -7 < int(exponent) < 0:
        digits = mantissa.lstrip("-").replace(".", "")
        return ("-" if n < 0 else "") + "0." + "0" * (-int(exponent) - 1) + digits
    return f"{mantissa.removesuffix('.0')}e{int(exponent):+d}" if exponent else text


def js_json(value) -> str:
    """JSON text as JavaScript's JSON.stringify writes it, numbers included."""
    if isinstance(value, dict):
        return "{" + ",".join(f"{js_json(str(k))}:{js_json(v)}" for k, v in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ",".join(map(js_json, value)) + "]"
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return js_number(value)
    return json.dumps(value, ensure_ascii=False)


def _one_line(text: str) -> str:
    return re.sub("^ | $", "", re.sub("[ \t\r\n\f\v\u2028\u2029]+", " ", text))


def _cut(text: str, limit: int) -> str:
    return text[:limit] + "…" if len(text) > limit else text


def _code(text: str) -> str:
    """Text as Markdown code, in a fence longer than any run of backticks in it."""
    fence = "`" * (1 + max((len(run) for run in re.findall("`+", text)), default=0))
    return f"`{text}`" if len(fence) == 1 else f"{fence} {text} {fence}"


def counted(n, unit: str = "") -> str:
    """"3 items", "1 item", or just the number."""
    return f"{js_number(n)} {unit}{'' if n == 1 else 's'}" if unit else js_number(n)


def _limit(n):
    """zod gives every whole number JavaScript's own limits, which say nothing."""
    return None if n is None or abs(n) == 2**53 - 1 else n


def _range(least, most, unit: str = "") -> list[str]:
    if least is None:
        return [] if most is None else [f"at most {counted(most, unit)}"]
    if most is None:
        return [f"at least {counted(least, unit)}"]
    return [f"exactly {counted(most, unit)}" if least == most else f"{js_number(least)} to {counted(most, unit)}"]


def _asks(s: dict) -> list[str]:
    """What a schema asks of a value beyond its type, in words."""
    format = s.get("format")
    if not (isinstance(format, str) and re.fullmatch("[a-z-]+", format) and format != "regex"):
        format = None
    pattern = s.get("pattern")
    return [
        *([f"format {format}"] if format else []),
        *_range(_limit(s.get("minimum")), _limit(s.get("maximum"))),
        *([f"more than {js_number(s['exclusiveMinimum'])}"] if "exclusiveMinimum" in s else []),
        *([f"less than {js_number(s['exclusiveMaximum'])}"] if "exclusiveMaximum" in s else []),
        *([f"a multiple of {js_number(s['multipleOf'])}"] if "multipleOf" in s else []),
        *_range(s.get("minLength"), s.get("maxLength"), "character"),
        *([f"matches {_code(_cut(_one_line(f'/{pattern}/'), 200))}"]
          if isinstance(pattern, str) and (not format or len(pattern) <= 60) else []),
        *([] if s.get("prefixItems") else _range(s.get("minItems"), s.get("maxItems"), "item")),
        *(["no repeats"] if s.get("uniqueItems") is True else []),
        *([f"default {_code(_cut(js_json(s['default']), 100))}"] if "default" in s else []),
    ]


def _names_of(root: dict) -> dict:
    """$ref -> its name, for the ones to describe once by name: used more than once, or able to contain themselves."""
    uses: dict[str, int] = {}
    todo = [root]
    for schema in todo:
        if not isinstance(schema, dict):
            continue
        ref = schema.get("$ref")
        if isinstance(ref, str):
            uses[ref] = uses.get(ref, 0) + 1
            if uses[ref] == 1:
                todo.append(resolve(root, ref))
        todo += [s for where, s in inside(schema) if not re.match(r"(\$defs|definitions)\.", where)]
    return {ref: "Input" if ref == "#" else ref.split("/")[-1] for ref, n in uses.items()
            if n > 1 or not re.fullmatch(r"#/(\$defs|definitions)/[^/]+", ref)}


class _By:
    """What describing one schema keeps: the names of its $refs, and what each field asks."""

    def __init__(self, root: dict, tall: bool = False):
        self.root, self.tall, self.names, self.notes = root, tall, _names_of(root), {}


def _whole(part) -> str:
    return f"({part[0]})" if part[1] else part[0]


def _either(parts):
    texts = list(dict.fromkeys(text for text, _ in parts))
    return ("any", False) if "any" in texts else (" | ".join(texts), len(texts) > 1 or any(loose for _, loose in parts))


def _type_text(schema, path: str, by: _By) -> tuple[str, bool]:
    """A schema's type, like TypeScript's, and whether it needs brackets inside another, noting what else it asks."""
    if schema is False or (isinstance(schema, dict) and schema.get("not") == {}):
        return "never", False
    if not isinstance(schema, dict):
        return "any", False

    def inner(s, where):
        return _type_text(s, where, by)

    note = by.notes.setdefault(path, {"about": [], "asks": []})
    if isinstance(schema.get("description"), str):
        note["about"].append(_one_line(schema["description"]).removesuffix("."))
    note["asks"] += _asks(schema)

    def object_text():
        others = schema.get("additionalProperties", False)
        if "properties" not in schema and others is False:
            return "object"
        required = schema.get("required") or []
        fields = []
        for name, s in schema.get("properties", {}).items():
            shown = name if re.fullmatch("[A-Za-z_$][A-Za-z0-9_$]*", name) else js_json(name)
            text = inner(s, f"{path}.{name}" if path else name)[0]
            fields.append(f"{shown}{'' if name in required else '?'}: {text}")
        each = f"{path}.*" if path else "*"
        if others is not False:
            named = schema.get("propertyNames")
            names = inner({"type": "string", **(named if isinstance(named, dict) else {})}, f"{each} (its name)")[0]
            fields.append(f"[name: {names}]: {inner(others, each)[0]}")
        if not fields:
            return "{}"
        if by.tall and path == "":
            return "{\n" + "".join(f"  {f},\n" for f in fields) + "}"
        return "{ " + ", ".join(fields) + " }"

    def array_text():
        items = schema.get("items", False)
        rest = None if items is False else f"{_whole(inner(items, f'{path}[]'))}[]"
        if not schema.get("prefixItems"):
            return rest or "array"
        first = [inner(s, f"{path}[{i}]")[0] for i, s in enumerate(schema["prefixItems"])]
        return f"[{', '.join([*first, *([f'...{rest}'] if rest else [])])}]"

    parts = []
    if "$ref" in schema:
        ref = schema["$ref"]
        parts.append((by.names[ref], False) if ref in by.names else inner(resolve(by.root, ref), path))
    values = schema.get("enum", [schema["const"]] if "const" in schema else None)
    if values is not None:
        parts.append(_either([(js_json(v), False) for v in values]))
    elif "type" in schema:
        types = schema["type"] if isinstance(schema["type"], list) else [schema["type"]]
        parts.append(_either([(object_text() if t == "object" else array_text() if t == "array" else t, False)
                              for t in types]))
    elif "properties" in schema:
        parts.append((object_text(), False))
    for branches in (schema.get("anyOf"), schema.get("oneOf")):
        if branches is not None:
            parts.append(_either([inner(s, path) for s in branches]))
    parts += [inner(s, path) for s in schema.get("allOf", [])]
    useful = {}
    for part in parts:
        if part[0] != "any":
            useful.setdefault(part[0], part)
    if not useful:
        return "any", False
    first, *others = useful.values()
    return (" & ".join(map(_whole, useful.values())), True) if others else first


def _describe(root: dict, tall: bool = False) -> tuple[str, list[str]]:
    """A schema's type, and what else to know about it, each a line of Markdown."""
    by = _By(root, tall)
    text = _type_text(root, "", by)[0]
    lines = ["`Input` is this whole input" if ref == "#" else
             f"{_code(name)} is {_code(_type_text(resolve(root, ref), name, by)[0])}" for ref, name in by.names.items()]
    for path, n in by.notes.items():
        about, more = ". ".join(dict.fromkeys(n["about"])), ", ".join(dict.fromkeys(n["asks"]))
        if n["about"] or n["asks"]:
            lines.append(f"{_code(_one_line(path)) if path else 'The input'}: "
                         + (f"{about} ({more})" if about and more else about or more))
    return text, lines


def short_type(schema, root: dict) -> str:
    """A schema's type in a few words, for an error."""
    return _cut(_type_text(schema, "", _By(root))[0], 200)


def render_input(value: dict) -> str:
    """A capability's input on one line of Markdown."""
    if not is_schema(value):
        return render_shape(value)
    text, lines = _describe(value)
    return "—" if text == "{}" else "; ".join([_code(text), *lines])


def _is_big(value: dict) -> bool:
    return is_schema(value) and len(render_input(value)) > 300


def render_cell(value: dict) -> str:
    """The same for a table's cell. A big one goes under the table, by render_below."""
    if not is_schema(value):
        return render_shape(value)
    return "Described below this table" if _is_big(value) else render_input(value).replace("|", "\\|")


def render_below(capabilities: list[dict], prefix: str = "") -> str:
    """The inputs too big for their table, as Markdown to put after it, or "". `prefix` goes before each capability's
    name."""
    out = ""
    for c in capabilities:
        if not _is_big(c["input"]):
            continue
        text, lines = _describe(c["input"], True)
        fence = "`" * max(3, *(len(run) + 1 for run in re.findall("`+", text)), 0)
        out += f"\n**Input of `{prefix}{c['name']}`:**\n\n{fence}ts\n{text}\n{fence}\n"
        out += "\n" + "".join(f"- {line}\n" for line in lines) if lines else ""
    return out


# For GRAFT.md, when a capability takes a schema.
SCHEMA_NOTE = (" An input that says more is written like a TypeScript type: `{ name: string }[]` is a list of such "
               'objects, `"a" | "b"` one of those values, and `integer` a whole number. What follows it is about its '
               "fields: limits are checked too.")
