const TYPES = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number" && Number.isFinite(v),
  boolean: (v) => typeof v === "boolean",
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  any: () => true,
};

export const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);

/** Returns a sentence describing what's wrong with `input`, or null if it fits `shape`. */
export function checkShape(input, shape) {
  if (!TYPES.object(input)) return "input must be an object";
  for (const key of Object.keys(input)) {
    if (FORBIDDEN.has(key)) return `field name "${key}" is not allowed`;
    if (!Object.hasOwn(shape, key)) {
      const known = Object.keys(shape);
      return `unknown field "${key}"${known.length ? `; expected ${known.join(", ")}` : "; it takes no input"}`;
    }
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
