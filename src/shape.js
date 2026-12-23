const TYPES = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && Number.isFinite(v),
  boolean: (v) => typeof v === "boolean",
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  any: () => true,
};

export const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

export const unknownField = (key, known) => `unknown field "${key}"${known.length ? `; expected ${known.join(", ")}` : "; it takes no input"}`;

/** Returns a sentence describing what's wrong with `input`, or null if it fits `shape`. */
export function checkShape(input, shape) {
  if (!TYPES.object(input)) return "input must be an object";
  for (const key of Object.keys(input)) {
    if (FORBIDDEN.has(key)) return `field name "${key}" is not allowed`;
    if (!Object.hasOwn(shape, key)) return unknownField(key, Object.keys(shape));
  }
  for (const [key, spec] of Object.entries(shape)) {
    const optional = spec.endsWith("?");
    const type = optional ? spec.slice(0, -1) : spec;
    if (!TYPES[type]) throw new Error(`Unknown type "${spec}" in capability input; use ${Object.keys(TYPES).join(", ")}`);
    if (input[key] === undefined) {
      if (!optional) return `"${key}" is required (${type})`;
      continue;
    }
    if (!TYPES[type](input[key])) return `"${key}" should be a ${type}`;
  }
  return null;
}

export function renderShape(shape) {
  const entries = Object.entries(shape);
  if (!entries.length) return "—";
  return "`{ " + entries.map(([k, t]) => (t.endsWith("?") ? `${k}?: ${t.slice(0, -1)}` : `${k}: ${t}`)).join(", ") + " }`";
}

/** Why a host-declared shape is invalid, naming the fix, or null. */
export function shapeProblem(shape, where) {
  if (shape === null || typeof shape !== "object" || Array.isArray(shape)) return `${where} should map each field to its type, like { title: "string" }`;
  for (const [key, type] of Object.entries(shape)) {
    const kind = typeof type === "string" && type.endsWith("?") ? type.slice(0, -1) : type;
    if (FORBIDDEN.has(key)) return `${where}: field name "${key}" is not allowed`;
    if (typeof kind !== "string" || !Object.hasOwn(TYPES, kind)) return `${where}: field "${key}" has type ${JSON.stringify(type)}; use ${Object.keys(TYPES).join(", ")}, with "?" for optional`;
  }
  return null;
}

/** The first prototype key (__proto__, constructor, prototype) anywhere in a JSON value, or null. */
export function forbiddenKey(value) {
  const stack = [value];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v !== "object") continue;
    if (!Array.isArray(v)) for (const key of Object.keys(v)) if (FORBIDDEN.has(key)) return key;
    stack.push(...Object.values(v));
  }
  return null;
}

/** JSON with object keys sorted, so two equal values compare equal. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
  return JSON.stringify(value);
}

const FIELD = /^[a-zA-Z_]\w{0,63}$/;

/**
 * What's wrong with a command a feature declared, as the sandbox described it
 * (`run` true if callable; `does` and `input` null if absent, false if the wrong
 * kind), or null if it's fine. All of it comes from feature code, which can even
 * fake the description, so anything but the exact expected types is refused.
 */
export function commandProblem(command) {
  if (command === null || typeof command !== "object") return "commands should map each name to an async function, or to { does, input, run }";
  const { name, run, does, input } = command;
  const label = `command "${clip(name)}"`;
  if (typeof name !== "string" || run !== true) return `${label} should be an async function, or { does, input, run } with a run function`;
  if (does != null && typeof does !== "string") return `${label}: "does" should be a sentence (a string)`;
  if (input == null) return null;
  if (typeof input !== "object" || Array.isArray(input)) return `${label}: "input" should map each field to its type, like { title: "string", count: "number?" }`;
  for (const [key, type] of Object.entries(input)) {
    if (!FIELD.test(key) || FORBIDDEN.has(key)) return `${label}: input field "${clip(key)}" should be a plain name, like "title"`;
    const kind = typeof type === "string" && type.endsWith("?") ? type.slice(0, -1) : type;
    if (typeof kind !== "string" || !Object.hasOwn(TYPES, kind)) {
      return `${label}: input field "${key}" has type ${clip(JSON.stringify(type))}; use ${Object.keys(TYPES).join(", ")}, with "?" for optional`;
    }
  }
  return null;
}

/** Why `input` doesn't fit a command's declared shape, naming the fix, or null if it fits. */
export function commandInputProblem(command, input, shape) {
  const problem = checkShape(input, shape);
  if (!problem) return null;
  const takes = Object.keys(shape).length ? `. It takes ${renderShape(shape).replaceAll("`", "")}` : "";
  return `"${clip(command)}": ${problem}${takes}`;
}

function clip(text) {
  text = String(text);
  return text.length > 100 ? text.slice(0, 100) + "…" : text;
}
