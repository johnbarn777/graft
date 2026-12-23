// What a capability takes, as its host wrote it: a flat shape, a JSON Schema, or a Standard Schema such as zod's.
// A JSON Schema is checked here, by a small validator that refuses, when the surface is made, any keyword it doesn't
// know: ignoring one would let through what the host meant to stop. A Standard Schema is checked by its own library.
import { canonical, checkShape, forbiddenKey, shapeProblem, unknownField } from "./shape.js";
import { counted, fieldsOf, inside, isObject, isSchema, resolve, shortType } from "./schema-text.js";

const MAX_DEPTH = 100;
const MAX_CHECKS = 500_000;
const SHOWN = 3;

const TYPES = {
  string: ["a string", (v) => typeof v === "string"],
  number: ["a number", (v) => typeof v === "number"],
  integer: ["a whole number", (v) => Number.isInteger(v)],
  boolean: ["a boolean", (v) => typeof v === "boolean"],
  object: ["an object", isObject],
  array: ["an array", Array.isArray],
  null: ["null", (v) => v === null],
};

const isSub = (v) => typeof v === "boolean" || isObject(v);
const isList = (v) => Array.isArray(v) && v.length > 0 && v.every(isSub);
const isMap = (v) => isObject(v) && Object.values(v).every(isSub);
const isNumber = (v) => typeof v === "number";
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isType = (v) => typeof v === "string" && Object.hasOwn(TYPES, v);

/** Every keyword Graft checks, and what its value may be. */
const KEYWORDS = {
  $ref: (v) => typeof v === "string", $defs: isMap, definitions: isMap,
  type: (v) => isType(v) || (Array.isArray(v) && v.length > 0 && v.every(isType)),
  enum: (v) => Array.isArray(v), const: () => true,
  properties: isMap, additionalProperties: isSub, propertyNames: isSub, required: (v) => Array.isArray(v) && v.every((k) => typeof k === "string"),
  items: isSub, prefixItems: isList, minItems: isCount, maxItems: isCount, uniqueItems: (v) => typeof v === "boolean",
  minimum: isNumber, maximum: isNumber, exclusiveMinimum: isNumber, exclusiveMaximum: isNumber, multipleOf: (v) => isNumber(v) && v > 0,
  minLength: isCount, maxLength: isCount, pattern: (v) => typeof v === "string" && regex(v) !== null,
  allOf: isList, anyOf: isList, oneOf: isList,
};

/** Keywords that only describe, so nothing is lost by not checking them. */
const NOTES = new Set(["title", "description", "default", "example", "examples", "format", "deprecated", "readOnly", "writeOnly", "$comment", "contentEncoding", "contentMediaType", "discriminator"]);

const regexes = new Map();
function regex(pattern) {
  if (!regexes.has(pattern)) {
    let made = null;
    try {
      made = new RegExp(pattern, "u");
    } catch {}
    regexes.set(pattern, made);
  }
  return regexes.get(pattern);
}

/** Why Graft can't check with this schema, naming the fix, or null. */
function schemaProblem(root) {
  const known = new Set();
  const refs = [];
  const todo = [["", root]];
  while (todo.length) {
    const [path, schema] = todo.shift();
    known.add(schema);
    if (!isObject(schema)) continue;
    const where = path ? ` (at ${path})` : "";
    for (const [key, value] of Object.entries(schema)) {
      if (NOTES.has(key) || key.startsWith("x-")) continue;
      if (!Object.hasOwn(KEYWORDS, key)) return `Graft can't check the JSON Schema keyword "${key}"${where}. Leave it out, and check that in run`;
      if (!KEYWORDS[key](value)) return `"${key}"${where} can't be ${clip(JSON.stringify(value), 100)} in JSON Schema (2020-12)`;
    }
    if (schema.$ref !== undefined) refs.push([schema.$ref, where]);
    for (const [at, s] of inside(schema)) todo.push([path ? `${path}.${at}` : at, s]);
  }
  for (const [ref, where] of refs) {
    const target = resolve(root, ref);
    if (target === undefined || !known.has(target)) return `$ref "${clip(ref, 100)}"${where} points at no schema here. Put it in $defs, and point at it like "#/$defs/Tag"`;
  }
  return null;
}

class TooMuch extends Error {}

const clip = (text, max) => (text.length > max ? text.slice(0, max) + "…" : text);
const join = (path, key) => (typeof key === "number" ? `${path}[${key}]` : path ? `${path}.${String(key)}` : String(key));
const named = (path) => (path ? `"${clip(path, 100)}"` : "input");
const same = (a, b) => a === b || (a !== null && b !== null && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)
  && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => Object.hasOwn(b, k) && same(a[k], b[k])));
const isMultiple = (v, of) => Math.abs(v / of - Math.round(v / of)) <= Math.abs(v / of) * 2 ** -50;

/** Each thing wrong with a value, as { path, text }, found as it's asked for. `text` is a function: most are never shown. */
function* problems(value, schema, path, by, depth = 0) {
  if (--by.left < 0 || depth > MAX_DEPTH) throw new TooMuch();
  if (schema === true) return;
  const wrong = (says) => ({ path, text: () => `${named(path)} ${says()}` });
  if (schema === false) return void (yield wrong(() => "isn't allowed"));
  const inner = (v, s, at = path) => problems(v, s, at, by, depth + 1);
  const oneOfThese = (values) => `should be ${values.length === 1 ? "" : "one of "}${clip(values.map((v) => JSON.stringify(v)).join(", "), 200)}`;

  if (schema.$ref !== undefined) yield* inner(value, resolve(by.root, schema.$ref));
  for (const values of [schema.enum, Object.hasOwn(schema, "const") ? [schema.const] : undefined]) {
    if (values && !values.some((v) => same(v, value))) return void (yield wrong(() => oneOfThese(values)));
  }
  const types = [schema.type ?? []].flat();
  if (types.length && !types.some((t) => TYPES[t][1](value))) return void (yield wrong(() => `should be ${types.map((t) => TYPES[t][0]).join(" or ")}`));

  if (typeof value === "number") {
    if (value < schema.minimum) yield wrong(() => `should be at least ${schema.minimum}`);
    if (value > schema.maximum) yield wrong(() => `should be at most ${schema.maximum}`);
    if (value <= schema.exclusiveMinimum) yield wrong(() => `should be more than ${schema.exclusiveMinimum}`);
    if (value >= schema.exclusiveMaximum) yield wrong(() => `should be less than ${schema.exclusiveMaximum}`);
    if (schema.multipleOf !== undefined && !isMultiple(value, schema.multipleOf)) yield wrong(() => `should be a multiple of ${schema.multipleOf}`);
  } else if (typeof value === "string") {
    const length = schema.minLength === undefined && schema.maxLength === undefined ? 0 : [...value].length;
    if (length < schema.minLength) yield wrong(() => `should have at least ${counted(schema.minLength, "character")}`);
    if (length > schema.maxLength) yield wrong(() => `should have at most ${counted(schema.maxLength, "character")}`);
    if (schema.pattern !== undefined && !regex(schema.pattern).test(value)) yield wrong(() => `should match /${clip(schema.pattern, 200)}/`);
  } else if (Array.isArray(value)) {
    if (value.length < schema.minItems) yield wrong(() => `should have at least ${counted(schema.minItems, "item")}`);
    if (value.length > schema.maxItems) yield wrong(() => `should have at most ${counted(schema.maxItems, "item")}`);
    if (schema.uniqueItems && new Set(value.map(canonical)).size < value.length) yield wrong(() => "should have no repeated items");
    const first = schema.prefixItems ?? [];
    for (const [i, v] of value.entries()) {
      const s = i < first.length ? first[i] : schema.items;
      if (s !== undefined) yield* inner(v, s, join(path, i));
    }
  } else if (isObject(value)) {
    const fields = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      const at = join(path, key);
      if (!Object.hasOwn(value, key)) yield { path: at, text: () => `${named(at)} is required${Object.hasOwn(fields, key) ? ` (${shortType(fields[key], by.root)})` : ""}` };
    }
    for (const [key, v] of Object.entries(value)) {
      const at = join(path, key);
      if (schema.propertyNames !== undefined) for (const p of inner(key, schema.propertyNames, "")) yield { path: at, text: () => `the name of ${named(at)} ${p.text().replace(/^input /, "")}` };
      if (Object.hasOwn(fields, key)) yield* inner(v, fields[key], at);
      else if (schema.additionalProperties === false) yield { path: at, text: () => unknownField(clip(at, 100), Object.keys(fields)) };
      else if (schema.additionalProperties !== undefined) yield* inner(v, schema.additionalProperties, at);
    }
  }

  for (const s of schema.allOf ?? []) yield* inner(value, s);
  for (const key of ["anyOf", "oneOf"]) {
    if (!schema[key]) continue;
    const found = schema[key].map((s) => inner(value, s).next().value);
    const fits = found.filter((p) => !p).length;
    const deeper = found.filter((p) => p && p.path !== path);
    const forms = () => shortType({ [key]: schema[key] }, by.root);
    if (fits === 0) yield deeper.length === 1 ? deeper[0] : wrong(() => `should be ${forms()}`);
    else if (fits > 1 && key === "oneOf") yield wrong(() => `should fit only one of ${forms()}, and fits ${fits}`);
  }
}

/** A few sentences as one, or null for none. */
const few = (texts) => (texts.length ? [...texts.slice(0, SHOWN), ...(texts.length > SHOWN ? ["and more"] : [])].join("; ") : null);

/** A top-level field the schema doesn't name is refused, unless the schema says it takes others: agents misspell fields. */
function unknown(value, { fields, open }) {
  if (!isObject(value)) return "input must be an object";
  const key = open ? undefined : Object.keys(value).find((k) => !fields.has(k));
  return key === undefined ? null : unknownField(clip(key, 100), [...fields.keys()]);
}

function checkSchema(value, root) {
  const texts = [];
  try {
    for (const p of problems(value, root, "", { root, left: MAX_CHECKS })) if (texts.push(p.text()) > SHOWN) break;
  } catch (error) {
    if (!(error instanceof TooMuch)) throw error;
    return "input is too big, or nested too deeply, to check. Send less at a time";
  }
  return few(texts);
}

/** What the host's own library says is wrong. The path's parts are names, or { key } as Standard Schema allows. */
function issueText({ message, path = [] }) {
  const at = path.reduce((so, part) => join(so, isObject(part) ? part.key : part), "");
  return at ? `${named(at)}: ${message}` : String(message);
}

/** Types only JavaScript has, which JSON can't carry, and what to write in zod instead. */
const NOT_JSON = { date: "z.coerce.date()", bigint: "z.coerce.bigint()", map: "z.record()", set: "z.array()", symbol: "z.string()", nan: "z.number()" };
/** What zod's z.coerce makes those types from. */
const COERCED = { date: { type: "string", format: "date-time" }, bigint: { type: ["integer", "string"] } };

const [NOT, ANY] = ["x-graft-not-json", "x-graft-any"];

/** Asks zod to go on past what JSON Schema can't say, and marks what no JSON value fits, for `withoutMarks`. */
const FOR_ZOD = {
  unrepresentable: "any",
  override({ zodSchema, jsonSchema }) {
    const def = zodSchema._zod.def;
    if (def.coerce && COERCED[def.type]) Object.assign(jsonSchema, jsonSchema.type === undefined && COERCED[def.type]);
    else if (Object.hasOwn(NOT_JSON, def.type)) jsonSchema[NOT] = def.type;
    else if (def.type === "undefined" || def.type === "void") jsonSchema.not = {};
    // The host's own function sees the value first, or replaces one that doesn't fit, so anything may do.
    else if (def.type === "catch" || (def.type === "pipe" && def.in._zod.def.type === "transform")) jsonSchema[ANY] = true;
  },
};

/** Take out the marks: a choice JSON can't carry is dropped from a union, and a field with no other choice is refused. */
function withoutMarks(root, label) {
  const kindOf = (s, hops = 0) => (isObject(s) ? s[NOT] ?? (s.$ref !== undefined && hops < 20 ? kindOf(resolve(root, s.$ref), hops + 1) : undefined) : undefined);
  const visit = (schema, path, any) => {
    if (!isObject(schema)) return;
    any ||= schema[ANY] === true;
    delete schema[ANY];
    if (any) delete schema[NOT];
    for (const defs of [schema.$defs, schema.definitions]) for (const [name, s] of Object.entries(defs ?? {})) visit(s, name, any);
    const fields = [
      ...Object.entries(schema.properties ?? {}).map(([name, s]) => [s, join(path, name)]),
      ...[schema.items ?? [], schema.prefixItems ?? []].flat().map((s) => [s, `${path}[]`]),
      ...[schema.additionalProperties ?? []].flat().map((s) => [s, join(path, "*")]),
    ];
    for (const [s, at] of fields) visit(s, at, any);
    for (const s of ["allOf", "anyOf", "oneOf"].flatMap((key) => schema[key] ?? [])) visit(s, path, any);
    for (const [s, at] of fields) {
      const kind = kindOf(s);
      if (kind) throw new Error(`${label}: only a JavaScript ${kind} fits "${at}", and input arrives as JSON, which has none, so no call could give one. Use ${NOT_JSON[kind]} there`);
    }
    for (const key of ["anyOf", "oneOf"]) {
      const kinds = (schema[key] ?? []).map((s) => kindOf(s));
      if (!kinds.some(Boolean)) continue;
      schema[key] = schema[key].filter((_, i) => !kinds[i]);
      if (!schema[key].length) schema[NOT] = kinds[0];
    }
    schema[NOT] ??= (schema.allOf ?? []).map((s) => kindOf(s)).find(Boolean);
  };
  visit(root, "", false);
}

/** The JSON Schema of what a Standard Schema takes. */
function jsonSchemaOf(standard, label) {
  const zod = standard.vendor === "zod";
  if (typeof standard.jsonSchema?.input !== "function") {
    throw new Error(`${label}: this ${standard.vendor} schema can't say what it takes as JSON Schema, which GRAFT.md needs. ${zod
      ? "zod's own does from 4.2 on. With an older zod 4, or zod/mini, pass input: z.toJSONSchema(schema, { io: \"input\" }), and call schema.parse(input) in run"
      : "Pass its JSON Schema as input instead, and check with the schema itself in run"}`);
  }
  try {
    return standard.jsonSchema.input({ target: "draft-2020-12", ...(zod && { libraryOptions: FOR_ZOD }) });
  } catch (error) {
    throw new Error(`${label}: its schema can't be written as JSON Schema: ${error?.message ?? error}. Input arrives as JSON, so use types JSON has`);
  }
}

/**
 * Read a capability's `input`. Returns `json`, for the contract, and `check(value)`, which resolves to `{ problem }`, a
 * sentence, or `{ value }`, what `run` gets. `check` throws only if the host's own schema fails. Throws naming the fix.
 */
export function openInput(input, label) {
  const standard = input?.["~standard"];
  const own = typeof standard?.validate === "function";
  if (!own && !(isObject(input) && isSchema(input))) {
    const problem = shapeProblem(input, label);
    if (problem) throw new Error(problem);
    const json = { ...input };
    return { json, check: async (value) => ({ problem: checkShape(value, json), value }) };
  }
  const given = own ? jsonSchemaOf(standard, label) : input;
  let json;
  try {
    json = JSON.parse(JSON.stringify(given));
  } catch (error) {
    throw new Error(`${label}: its JSON Schema should be plain JSON: ${error.message}`);
  }
  for (const key of ["$schema", "$id", "~standard"]) delete json[key];
  const bad = forbiddenKey(json);
  if (bad) throw new Error(`${label}: field name "${bad}" is not allowed`);
  if (own) {
    withoutMarks(json, label);
    json = JSON.parse(JSON.stringify(json));
  } else {
    const problem = schemaProblem(json);
    if (problem) throw new Error(`${label}: ${problem}`);
  }
  const top = fieldsOf(json);
  if (!top.object) throw new Error(`${label}: input should be an object: a flat shape like { title: "string" }, a JSON Schema with type: "object" and properties, or a schema like z.object({ … })`);
  if (!own) return { json, check: async (value) => ({ problem: unknown(value, top) ?? checkSchema(value, json), value }) };
  return {
    json,
    async check(value) {
      const problem = unknown(value, top);
      if (problem) return { problem };
      try {
        const result = await standard.validate(structuredClone(value));
        return result.issues ? { problem: few([...result.issues].map(issueText)) ?? "input doesn't fit" } : { value: result.value };
      } catch (error) {
        throw new TypeError(`The host's own input schema failed: ${error?.stack ?? error}`);
      }
    },
  };
}
