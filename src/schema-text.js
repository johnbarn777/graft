// Reading a JSON Schema: the fields an input takes, for the version checks, and its text for GRAFT.md. It reads
// contracts as JSON, so it copes with keywords it doesn't know: the host's own library may be what checks them.
import { renderShape } from "./shape.js";

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Whether a capability's input is a schema: a flat shape's values are all strings. */
export const isSchema = (input) => Object.values(input).some((v) => v !== null && typeof v === "object");

/** What a local $ref ("#", "#/$defs/Tag") points at, or undefined. */
export function resolve(root, ref) {
  if (typeof ref !== "string" || !/^#(\/|$)/.test(ref)) return undefined;
  let at = root;
  for (const part of ref.split("/").slice(1).map((p) => p.replaceAll("~1", "/").replaceAll("~0", "~"))) {
    if (!isObject(at) || !Object.hasOwn(at, part)) return undefined;
    at = at[part];
  }
  return at;
}

/** The schemas directly inside one, each with where it is, like ["properties.tags", { … }]. */
export function* inside(schema) {
  for (const key of ["items", "additionalProperties", "propertyNames"]) if (Object.hasOwn(schema, key)) yield [key, schema[key]];
  for (const key of ["prefixItems", "allOf", "anyOf", "oneOf"]) if (Array.isArray(schema[key])) for (const [i, s] of schema[key].entries()) yield [`${key}[${i}]`, s];
  for (const key of ["properties", "$defs", "definitions"]) if (isObject(schema[key])) for (const [name, s] of Object.entries(schema[key])) yield [`${key}.${name}`, s];
}

/** What applies to the same value as a schema does, all at once: what it refers to, and its allOf. */
const together = (schema, root) => [...(schema.$ref === undefined ? [] : [resolve(root, schema.$ref)]), ...(schema.allOf ?? [])];

/**
 * The top-level fields an object schema takes, also through $ref, allOf, anyOf and oneOf: name -> { schemas, required }.
 * `open` when it says it takes others, and `object` when it takes only objects.
 */
export function fieldsOf(root) {
  const seen = new Map();
  const visit = (schema) => {
    if (seen.has(schema)) return seen.get(schema);
    const found = { fields: new Map(), open: false, object: false };
    if (!isObject(schema)) return found;
    seen.set(schema, found);
    const add = (name, schemas, required) => {
      const field = found.fields.get(name) ?? { schemas: [], required: false };
      found.fields.set(name, { schemas: [...field.schemas, ...schemas], required: field.required || required });
    };
    found.object = schema.type === "object" || isObject(schema.properties);
    found.open = isObject(schema.patternProperties) || (schema.additionalProperties ?? false) !== false;
    for (const [name, s] of Object.entries(schema.properties ?? {})) add(name, [s], false);
    for (const part of together(schema, root).map(visit)) {
      found.object ||= part.object;
      found.open ||= part.open;
      for (const [name, f] of part.fields) add(name, f.schemas, f.required);
    }
    for (const branches of [schema.anyOf, schema.oneOf].filter((b) => b?.length)) {
      const parts = branches.map(visit);
      found.object ||= parts.every((p) => p.object);
      found.open ||= parts.some((p) => p.open);
      for (const part of parts) for (const [name, f] of part.fields) add(name, f.schemas, parts.every((p) => p.fields.get(name)?.required));
    }
    for (const name of schema.required ?? []) if (found.fields.has(name)) found.fields.get(name).required = true;
    return found;
  };
  return visit(root);
}

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);

/** The types a schema takes, or ["any"]. */
function typesOf(schema, root, seen = []) {
  if (schema === false) return [];
  if (!isObject(schema) || seen.includes(schema)) return ["any"];
  if (schema.type !== undefined) return [schema.type].flat();
  const inner = (s) => typesOf(s, root, [...seen, schema]);
  const branches = schema.anyOf ?? schema.oneOf;
  const types = schema.enum ? schema.enum.map(typeOf)
    : Object.hasOwn(schema, "const") ? [typeOf(schema.const)]
      : branches ? branches.flatMap(inner)
        : (together(schema, root).map(inner).find((t) => !t.includes("any")) ?? ["any"]);
  return types.includes("any") ? ["any"] : [...new Set(types)];
}

/** An input as a flat shape, to compare versions: { limit: "integer?", due: "string|null" }, with "*" if it takes other fields. */
export function summaryOf(input) {
  if (!isSchema(input)) return input;
  const { fields, open } = fieldsOf(input);
  const summary = [...fields].map(([name, f]) => {
    const types = [...new Set(f.schemas.flatMap((s) => typesOf(s, input)))];
    return [name, (types.includes("any") ? "any" : types.join("|")) + (f.required ? "" : "?")];
  });
  return Object.fromEntries([...summary, ...(open ? [["*", "any?"]] : [])]);
}

const oneLine = (text) => text.replace(/[ \t\r\n\f\v\u2028\u2029]+/g, " ").replace(/^ | $/g, "");
const cut = (text, max) => ([...text].length > max ? [...text].slice(0, max).join("") + "…" : text);

/** Text as Markdown code, in a fence longer than any run of backticks in it. */
function code(text) {
  const fence = "`".repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)));
  return fence.length === 1 ? `\`${text}\`` : `${fence} ${text} ${fence}`;
}

/** "3 items", "1 item", or just the number. */
export const counted = (n, unit) => (unit ? `${n} ${unit}${n === 1 ? "" : "s"}` : `${n}`);
/** zod gives every whole number JavaScript's own limits, which say nothing. */
const limit = (n) => (Math.abs(n) === Number.MAX_SAFE_INTEGER ? undefined : n);

function range(least, most, unit) {
  if (least === undefined) return most === undefined ? [] : [`at most ${counted(most, unit)}`];
  if (most === undefined) return [`at least ${counted(least, unit)}`];
  return [least === most ? `exactly ${counted(most, unit)}` : `${least} to ${counted(most, unit)}`];
}

/** What a schema asks of a value beyond its type, in words. */
function asks(s) {
  const format = typeof s.format === "string" && /^[a-z-]+$/.test(s.format) && s.format !== "regex" ? s.format : null;
  return [
    ...(format ? [`format ${format}`] : []),
    ...range(limit(s.minimum), limit(s.maximum)),
    ...(s.exclusiveMinimum === undefined ? [] : [`more than ${s.exclusiveMinimum}`]),
    ...(s.exclusiveMaximum === undefined ? [] : [`less than ${s.exclusiveMaximum}`]),
    ...(s.multipleOf === undefined ? [] : [`a multiple of ${s.multipleOf}`]),
    ...range(s.minLength, s.maxLength, "character"),
    ...(typeof s.pattern === "string" && (!format || s.pattern.length <= 60) ? [`matches ${code(cut(oneLine(`/${s.pattern}/`), 200))}`] : []),
    ...(s.prefixItems ? [] : range(s.minItems, s.maxItems, "item")),
    ...(s.uniqueItems === true ? ["no repeats"] : []),
    ...(s.default === undefined ? [] : [`default ${code(cut(JSON.stringify(s.default), 100))}`]),
  ];
}

const isDefinition = (ref) => /^#\/(\$defs|definitions)\/[^/]+$/.test(ref);

/** $ref -> its name, for the ones to describe once by name: used more than once, or able to contain themselves. */
function namesOf(root) {
  const uses = new Map();
  const todo = [root];
  while (todo.length) {
    const schema = todo.shift();
    if (!isObject(schema)) continue;
    if (typeof schema.$ref === "string") {
      uses.set(schema.$ref, (uses.get(schema.$ref) ?? 0) + 1);
      if (uses.get(schema.$ref) === 1) todo.push(resolve(root, schema.$ref));
    }
    for (const [where, s] of inside(schema)) if (!/^(\$defs|definitions)\./.test(where)) todo.push(s);
  }
  return new Map([...uses].filter(([ref, n]) => n > 1 || !isDefinition(ref)).map(([ref]) => [ref, ref === "#" ? "Input" : ref.split("/").at(-1)]));
}

/** A schema's type, like TypeScript's, as [text, whether it needs brackets inside another], noting what else it asks. */
function typeText(schema, path, by) {
  if (schema === false || (isObject(schema?.not) && !Object.keys(schema.not).length)) return ["never", false];
  if (!isObject(schema)) return ["any", false];
  const inner = (s, where) => typeText(s, where, by);
  const whole = ([text, loose]) => (loose ? `(${text})` : text);
  const either = (parts) => {
    const texts = [...new Set(parts.map(([text]) => text))];
    return texts.includes("any") ? ["any", false] : [texts.join(" | "), texts.length > 1 || parts.some(([, loose]) => loose)];
  };
  const note = by.notes.get(path) ?? { about: [], asks: [] };
  by.notes.set(path, note);
  if (typeof schema.description === "string") note.about.push(oneLine(schema.description).replace(/\.$/, ""));
  note.asks.push(...asks(schema));

  const objectText = () => {
    const others = schema.additionalProperties ?? false;
    if (!isObject(schema.properties) && others === false) return "object";
    const required = schema.required ?? [];
    const fields = Object.entries(schema.properties ?? {}).map(([name, s]) =>
      `${/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name)}${required.includes(name) ? "" : "?"}: ${inner(s, path ? `${path}.${name}` : name)[0]}`);
    const each = path ? `${path}.*` : "*";
    const names = () => inner({ type: "string", ...schema.propertyNames }, `${each} (its name)`)[0];
    if (others !== false) fields.push(`[name: ${names()}]: ${inner(others, each)[0]}`);
    if (!fields.length) return "{}";
    return by.tall && path === "" ? `{\n${fields.map((f) => `  ${f},\n`).join("")}}` : `{ ${fields.join(", ")} }`;
  };
  const arrayText = () => {
    const rest = (schema.items ?? false) === false ? null : `${whole(inner(schema.items, `${path}[]`))}[]`;
    if (!schema.prefixItems) return rest ?? "array";
    return `[${[...schema.prefixItems.map((s, i) => inner(s, `${path}[${i}]`)[0]), ...(rest ? [`...${rest}`] : [])].join(", ")}]`;
  };

  const parts = [];
  if (schema.$ref !== undefined) parts.push(by.names.has(schema.$ref) ? [by.names.get(schema.$ref), false] : inner(resolve(by.root, schema.$ref), path));
  const values = schema.enum ?? (Object.hasOwn(schema, "const") ? [schema.const] : null);
  if (values) parts.push(either(values.map((v) => [JSON.stringify(v), false])));
  else if (schema.type !== undefined) parts.push(either([schema.type].flat().map((t) => [t === "object" ? objectText() : t === "array" ? arrayText() : t, false])));
  else if (isObject(schema.properties)) parts.push([objectText(), false]);
  for (const branches of [schema.anyOf, schema.oneOf]) if (branches) parts.push(either(branches.map((s) => inner(s, path))));
  for (const s of schema.allOf ?? []) parts.push(inner(s, path));
  const useful = parts.filter(([text], i) => text !== "any" && parts.findIndex((p) => p[0] === text) === i);
  if (!useful.length) return ["any", false];
  return useful.length === 1 ? useful[0] : [useful.map(whole).join(" & "), true];
}

/** A schema's type, and what else to know about it, each a line of Markdown. */
function describe(root, tall = false) {
  const by = { root, tall, names: namesOf(root), notes: new Map() };
  const [text] = typeText(root, "", by);
  const named = [...by.names].map(([ref, name]) => (ref === "#" ? "`Input` is this whole input" : `${code(name)} is ${code(typeText(resolve(root, ref), name, by)[0])}`));
  const notes = [...by.notes].filter(([, n]) => n.about.length || n.asks.length).map(([path, n]) => {
    const [about, more] = [[...new Set(n.about)].join(". "), [...new Set(n.asks)].join(", ")];
    return `${path ? code(oneLine(path)) : "The input"}: ${about && more ? `${about} (${more})` : about || more}`;
  });
  return { text, lines: [...named, ...notes] };
}

/** A schema's type in a few words, for an error. */
export const shortType = (schema, root) => cut(typeText(schema, "", { root, names: namesOf(root), notes: new Map() })[0], 200);

/** A capability's input on one line of Markdown. */
export function renderInput(input) {
  if (!isSchema(input)) return renderShape(input);
  const { text, lines } = describe(input);
  return text === "{}" ? "—" : [code(text), ...lines].join("; ");
}

const isBig = (input) => isSchema(input) && [...renderInput(input)].length > 300;

/** The same for a table's cell. A big one goes under the table, by renderBelow. */
export function renderCell(input) {
  if (!isSchema(input)) return renderShape(input);
  return isBig(input) ? "Described below this table" : renderInput(input).replaceAll("|", "\\|");
}

/** The inputs too big for their table, as Markdown to put after it, or "". `prefix` goes before each capability's name. */
export function renderBelow(capabilities, prefix = "") {
  return capabilities.filter((c) => isBig(c.input)).map((c) => {
    const { text, lines } = describe(c.input, true);
    const fence = "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((run) => run.length + 1)));
    return `\n**Input of \`${prefix}${c.name}\`:**\n\n${fence}ts\n${text}\n${fence}\n${lines.length ? `\n${lines.map((l) => `- ${l}\n`).join("")}` : ""}`;
  }).join("");
}

/** For GRAFT.md, when a capability takes a schema. */
export const SCHEMA_NOTE = " An input that says more is written like a TypeScript type: `{ name: string }[]` is a list of such objects, `\"a\" | \"b\"` one of those values, and `integer` a whole number. What follows it is about its fields: limits are checked too.";
