// Built-in capabilities and events every Graft-compatible host provides
// (Graft Protocol 0.3): time, per-feature storage, granted network access with
// host-held secrets, and scheduled events. Hosts don't write these; they only
// switch on network, secrets and scheduling.

export const RESERVED_CAPABILITY_PREFIXES = ["net.", "storage.", "time.", "graft."];
export const RESERVED_EVENT_PREFIX = "every.";
export const BEFORE_PREFIX = "before.";

export const STORAGE_MAX_BYTES = 256 * 1024;
export const NET_PER_FEATURE = 4;
export const NET_PER_SURFACE = 32;
export const FETCH_MAX_BYTES = 1024 * 1024;
const KEY = /^[\w.:-]{1,200}$/;
const NO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const BUILTIN_CAPABILITIES = {
  "time.now": {
    does: "The current time: { at, day: \"YYYY-MM-DD\", month: \"YYYY-MM\", hour: \"HH\", timeZone }. day, month and hour are in the user's time zone; at is UTC (ISO 8601). Use this instead of new Date(), which may be UTC.",
    input: {},
  },
  "storage.get": { does: "Read a value this feature saved, or null.", input: { key: "string" } },
  "storage.set": {
    does:
      `Save a JSON value under a key, replacing any old value. Private to this feature and user; ${STORAGE_MAX_BYTES / 1024} KB in total ` +
      "(a set that would exceed it fails and changes nothing). Calls run one at a time, so each one is atomic. Kept across updates of the feature.",
    input: { key: "string", value: "any" },
  },
  "storage.delete": { does: "Delete a saved key.", input: { key: "string" } },
  "storage.keys": { does: "List the keys this feature saved.", input: {} },
  "net.fetch": {
    does:
      "Make an HTTPS request to a domain this feature declared in `network` and the user granted. " +
      "Returns { status, ok, headers, body } with body as text (parse JSON yourself). Redirects are not followed: " +
      "a 3xx comes back with headers.location. Pass `secret` to have the app add the user's stored key for that " +
      "secret's domain (see Secrets); you never see the key.",
    input: { url: "string", method: "string?", headers: "object?", body: "string?", secret: "string?" },
  },
};

const PAYLOAD =
  "Payload: `{ at, day, month, hour, timeZone, previous }`, in the user's time zone except `at` (UTC): `day`/`month` are the period that just started, " +
  "`hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null).";
export const TIME_EVENTS = {
  "every.hour": `Fires once per hour, soon after it starts (the app checks about every minute). ${PAYLOAD}`,
  "every.day": `Fires once per day, soon after it starts. ${PAYLOAD}`,
  "every.month": `Fires once per month, soon after it starts. ${PAYLOAD}`,
};

const pad = (n) => String(n).padStart(2, "0");

const ZONE = /^[A-Za-z][\w+-]*(\/[\w+-]+){0,2}$/;
const formats = new Map();

/** Why `zone` isn't an IANA time zone name, naming the fix, or null. */
export function zoneProblem(zone) {
  const fix = `use an IANA name like "America/New_York"`;
  if (typeof zone !== "string" || !ZONE.test(zone)) return `${clipZone(zone)} isn't a time zone name; ${fix}`;
  try {
    if (!formats.has(zone)) {
      formats.set(zone, new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" }));
    }
    return null;
  } catch {
    return `"${zone}" isn't a known time zone; ${fix}`;
  }
}

const clipZone = (zone) => JSON.stringify(zone)?.slice(0, 80) ?? String(zone);

/**
 * The periods and scheduled-event payload for `date` in `zone` (an IANA name,
 * already checked with zoneProblem), or in the host's own zone if zone is null.
 */
export function clockOf(date, zone = null) {
  let day, hour;
  if (zone) {
    const p = Object.fromEntries(formats.get(zone).formatToParts(date).map((x) => [x.type, x.value]));
    day = `${p.year}-${p.month}-${p.day}`;
    hour = p.hour;
  } else {
    day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    hour = pad(date.getHours());
  }
  const timeZone = zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {
    payload: { at: date.toISOString(), day, month: day.slice(0, 7), hour, timeZone },
    periods: { "every.hour": `${day}T${hour}`, "every.day": day, "every.month": day.slice(0, 7) },
  };
}

export function timeNow(date = new Date(), zone = null) {
  const { payload } = clockOf(date, zone);
  return { at: payload.at, day: payload.day, month: payload.month, hour: payload.hour, timeZone: payload.timeZone };
}

/** A call into the host's store: what goes wrong there (a path, a database error) is the host's to read, not the feature's. */
async function hosts(fn) {
  try {
    return await fn();
  } catch (error) {
    throw Object.assign(new Error(String(error?.message ?? error), { cause: error }), { hostOnly: true });
  }
}

/** Per-feature key-value storage over a host-provided store with get(key) and set(key, text). */
export function createStorage(store) {
  const locks = new Map();
  return (namespace, op, input, fail) => {
    const run = (locks.get(namespace) ?? Promise.resolve()).then(async () => {
      if ("key" in input && (!KEY.test(input.key) || NO_KEYS.has(input.key))) {
        fail(`${op}: keys are 1–200 letters, digits, or . _ : -`);
      }
      const raw = await hosts(() => store.get(namespace));
      let saved = {};
      try {
        saved = raw ? JSON.parse(raw) : {};
      } catch {
        fail(`${op}: this feature's saved data can't be read; ask the app's admin to reset it`);
      }
      const data = Object.assign(Object.create(null), saved);
      if (op === "storage.get") return Object.hasOwn(data, input.key) ? data[input.key] : null;
      if (op === "storage.keys") return Object.keys(data);
      if (op === "storage.delete") delete data[input.key];
      if (op === "storage.set") data[input.key] = input.value;
      const text = JSON.stringify(data);
      if (new TextEncoder().encode(text).byteLength > STORAGE_MAX_BYTES) fail(`storage.set: this feature's storage would exceed ${STORAGE_MAX_BYTES / 1024} KB`);
      await hosts(() => store.set(namespace, text));
      return { ok: true };
    });
    const tail = run.catch(() => {});
    locks.set(namespace, tail);
    tail.then(() => {
      if (locks.get(namespace) === tail) locks.delete(namespace);
    });
    return run;
  };
}

/** At most `max` of these at a time; the rest wait their turn. */
export function limiter(max) {
  let active = 0;
  const waiting = [];
  return async (fn) => {
    if (active >= max) await new Promise((resolve) => waiting.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** A host pattern is "example.com" or "*.example.com": lowercase, no scheme, port or path. */
export function isHostPattern(pattern) {
  return typeof pattern === "string" && /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(pattern);
}

export function hostMatches(host, pattern) {
  return pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern;
}

/** Is everything `pattern` can match also matched by one of `allowed`? */
export function isCovered(pattern, allowed) {
  const base = pattern.startsWith("*.") ? pattern.slice(1) : pattern;
  return allowed.some((a) => a === pattern || (a.startsWith("*.") && base.endsWith(a.slice(1)) && base !== a.slice(1)));
}

const SECRET_NAME = /^[a-zA-Z]\w{0,63}$/;
const SECRET_VALUE = /^[\x20-\x7e]{8,4096}$/;
export const REDACTED = "[secret]";

/**
 * Check one secret a surface declares and fill in its defaults, or throw an
 * error naming the fix. A secret goes to one exact host the surface allows,
 * in one header.
 */
export function secretSpec(name, spec, network) {
  if (!SECRET_NAME.test(name)) throw new Error(`Secret name "${name}" should be a plain name like "github"`);
  if (!spec || typeof spec !== "object") throw new Error(`Secret "${name}" should be { domain, does }`);
  const { domain, does, header = "Authorization" } = spec;
  const prefix = spec.prefix ?? (String(header).toLowerCase() === "authorization" ? "Bearer " : "");
  if (!does || typeof does !== "string") throw new Error(`Secret "${name}" needs a one-sentence "does" description, for the user storing it`);
  if (!isHostPattern(domain) || domain.startsWith("*.")) throw new Error(`Secret "${name}" needs a domain: one exact host like "api.example.com", no wildcard`);
  if (!network.some((p) => hostMatches(domain, p))) throw new Error(`Secret "${name}" goes to ${domain}, which isn't in network. Add "${domain}" to network`);
  if (typeof header !== "string" || !TOKEN.test(header) || BLOCKED_HEADERS.has(header.toLowerCase())) {
    throw new Error(`Secret "${name}" has header ${JSON.stringify(header)}; use a header name like "Authorization" or "X-Api-Key"`);
  }
  if (typeof prefix !== "string" || !/^[\x20-\x7e]*$/.test(prefix)) throw new Error(`Secret "${name}" needs a prefix of plain text, like "Bearer "`);
  return { domain, does, header, prefix };
}

/** Why a secret value can't be stored, or null. Values go into a header, so they're plain ASCII. */
export function secretValueProblem(value) {
  if (typeof value !== "string" || !SECRET_VALUE.test(value)) return "a secret is 8 to 4096 plain ASCII characters, with no line breaks";
  return null;
}

/** A response with every copy of the secret's value replaced, so the feature never reads it. */
export function redact(response, value) {
  const scrub = (text) => text.split(value).join(REDACTED);
  return { ...response, headers: Object.fromEntries(Object.entries(response.headers).map(([k, v]) => [k, scrub(v)])), body: scrub(response.body) };
}

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const BLOCKED_HEADERS = new Set(["cookie", "host", "proxy-authorization", "connection", "content-length", "transfer-encoding"]);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

/** Validate a net.fetch request; returns { url, host, init } or calls fail(). */
export function prepareFetch(input, fail) {
  let url;
  try {
    url = new URL(input.url);
  } catch {
    fail("net.fetch: url is not a valid URL");
  }
  if (url.protocol !== "https:") fail("net.fetch: only https:// URLs are allowed");
  if (url.username || url.password) fail("net.fetch: URLs can't contain credentials");
  if (url.port && url.port !== "443") fail("net.fetch: only the default HTTPS port is allowed");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const method = (input.method ?? "GET").toUpperCase();
  if (!METHODS.has(method)) fail(`net.fetch: method must be one of ${[...METHODS].join(", ")}`);
  if (input.body !== undefined && (method === "GET" || method === "HEAD")) fail(`net.fetch: a ${method} request can't have a body`);
  const headers = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    if (typeof value !== "string") fail(`net.fetch: header "${name}" must be a string`);
    if (!TOKEN.test(name) || /[\r\n\0]/.test(value)) fail(`net.fetch: header ${JSON.stringify(name)} is not a valid header`);
    if (BLOCKED_HEADERS.has(name.toLowerCase())) fail(`net.fetch: the "${name}" header isn't allowed`);
    headers[name] = value;
  }
  return { url, host, init: { method, headers, body: input.body, redirect: "manual", credentials: "omit" } };
}

/** Run a prepared request with a timeout and a cap on the response size. */
export async function runFetch(fetchImpl, { url, host, init }, ms) {
  let response;
  try {
    response = await fetchImpl(url.href, { ...init, signal: AbortSignal.timeout(ms) });
  } catch (error) {
    const reason = error?.name === "TimeoutError" || error?.name === "AbortError" ? "timed out" : (error?.cause?.code ?? "failed");
    throw new Error(`net.fetch: request to ${host} ${reason}`);
  }
  if (response.type === "opaqueredirect") {
    throw new Error(`net.fetch: ${host} answered with a redirect, and this app runs in a browser, which hides where to. Request the final URL directly`);
  }
  const body = await readCapped(response, FETCH_MAX_BYTES, host);
  const headers = {};
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") headers[name] = value;
  });
  return { status: response.status, ok: response.ok, headers, body };
}

async function readCapped(response, max, host) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error(`net.fetch: response from ${host} is larger than ${max / 1024 / 1024} MB`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
