import { RELEASE_SYNC } from "quickjs-emscripten";

/** The most a feature may hand over at once, in bytes of UTF-8: a call's input, a run's result, what it declares. Reading more would hold up the app. */
export const MOST = 2 * 1024 * 1024;
/** The most the inputs of the calls made without waiting may add up to. */
const MOST_AT_ONCE = 16 * 1024 * 1024;
const LOGS = 100;
const STACK = 1024 * 1024;

// What starting an instance writes to: the engine's static data, and the first things on its heap. The numbers belong
// to this build of the engine; test/isolation.test.js checks them.
const STATIC = [0, 90_208];
const FIRST = [5_333_088, 5_333_088 + 65_536];
export const STARTS = [STATIC, FIRST];

const CALL = 1;
const LOG = 2;
const PENDING = 0;
const FULFILLED = 1;

const PRELUDE = `
const __graft_capabilities = JSON.parse(__graft_capability_names);
globalThis.graft = (() => {
  const call = (name, input) =>
    __graft_call(name, JSON.stringify(input === undefined ? {} : input)).then(JSON.parse);
  const api = { call };
  for (const name of __graft_capabilities) {
    const parts = name.split(".");
    let node = api;
    for (const part of parts.slice(0, -1)) node = node[part] = node[part] || {};
    node[parts[parts.length - 1]] = (input) => call(name, input);
  }
  return Object.freeze(api);
})();
const __graft_say = (level) => (...args) =>
  __graft_log(level, args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
globalThis.console = { log: __graft_say("log"), info: __graft_say("info"), warn: __graft_say("warn"), error: __graft_say("error") };
globalThis.__graft_invoke = async (kind, name, json) => {
  const feature = globalThis.__graft_feature;
  const table = kind === "command" ? feature.commands : feature.on;
  const entry = table && Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined;
  const declared = kind === "command" && entry !== null && typeof entry === "object";
  if (typeof (declared ? entry.run : entry) !== "function") throw new Error("This feature has no " + kind + " named " + JSON.stringify(name));
  const input = JSON.parse(json);
  const out = await (declared ? entry.run(input) : entry(input));
  return JSON.stringify(out === undefined ? null : out);
};
`;

const DESCRIBE = `JSON.stringify({
  name: typeof __graft_feature.name === "string" ? __graft_feature.name : null,
  needs: Array.isArray(__graft_feature.needs) ? __graft_feature.needs.map(String) : [],
  commands: Object.entries(__graft_feature.commands || {}).map(([name, c]) => {
    const plain = typeof c !== "function" && c !== null && typeof c === "object";
    const input = plain ? c.input : undefined;
    return {
      name,
      run: typeof c === "function" || (plain && typeof c.run === "function"),
      does: !plain || c.does === undefined ? null : typeof c.does === "string" ? c.does : false,
      input: input === undefined ? null
        : input !== null && typeof input === "object" && !Array.isArray(input)
          ? Object.fromEntries(Object.entries(input).map(([k, t]) => [k, typeof t === "string" ? t : false]))
          : false,
    };
  }),
  on: Object.keys(__graft_feature.on || {}),
  network: Array.isArray(__graft_feature.network) ? __graft_feature.network.map(String) : [],
  secrets: Array.isArray(__graft_feature.secrets) ? __graft_feature.secrets.map(String) : [],
})`;

/**
 * One QuickJS WebAssembly instance with one feature in it. It is entered with a job and gives back what happened, as
 * strings and numbers only: the calls the feature made, what it logged, and how its run ended. Everything about it is
 * in its WebAssembly memory and `state`, so when the memory is shared and nobody is inside, another thread can take it
 * over by opening it with both.
 */
export class Cell {
  #m;
  #ctx = 0;
  #rt = 0;
  #job;
  #out;
  #made = 0;
  #sent = 0;
  /** Which of the job's answers the feature is reading, or null. */
  #reading = null;

  /** @param {WebAssembly.Memory} memory  @param {{ state?: object | null, instantiateWasm?: Function }} [options] */
  static async open(memory, { state, instantiateWasm } = {}) {
    const load = await RELEASE_SYNC.importModuleLoader();
    // Starting the engine writes over the instance that's there, so what it writes to is put back.
    const kept = state ? STARTS.map(([from, to]) => [from, new Uint8Array(memory.buffer).slice(from, to)]) : [];
    const m = await (load.default ?? load)({ wasmMemory: memory, thisProgram: "graft", ...(instantiateWasm && { instantiateWasm }) });
    for (const [from, bytes] of kept) new Uint8Array(memory.buffer).set(bytes, from);
    const cell = new Cell();
    cell.#m = m;
    if (state) ({ rt: cell.#rt, ctx: cell.#ctx } = state);
    m.callbacks = { callFunction: (_, ctx, self, argc, argv, id) => cell.#called(argc, argv, id), shouldInterrupt: () => cell.#interrupt(), freeHostRef() {} };
    return cell;
  }

  /**
   * Do one job: { op: "boot" | "describe" | "invoke" | "settle", until, left, told, refusal, ... }. `until` is when its
   * CPU time is up. `left` calls are still allowed, `told` are worth telling the host of, and any after that get
   * `refusal` right here.
   *
   * Returns { calls: [[name, input, resolve, reject, reading, refusal?]], logs: [[level, text, at]], overran, broken?, state, ... }:
   * `done: { ok, text }` once the run ended, or `promise`, to pass on with the answers it waits for.
   */
  enter(job) {
    const out = (this.#out = { calls: [], logs: [], overran: false });
    this.#job = job;
    this.#made = this.#sent = 0;
    this.#reading = null;
    try {
      this[`_${job.op}`](job, out);
    } catch {
      // The engine itself failed, so what's left in the instance can't be trusted.
      out.broken = true;
    }
    out.state = { rt: this.#rt, ctx: this.#ctx };
    return out;
  }

  _boot({ source, filename, names, memoryMB }, out) {
    const m = this.#m;
    this.#rt = m._QTS_NewRuntime();
    m._QTS_RuntimeSetMemoryLimit(this.#rt, memoryMB * 1024 * 1024);
    m._QTS_RuntimeSetMaxStackSize(this.#rt, STACK);
    m._QTS_RuntimeEnableInterruptHandler(this.#rt);
    this.#ctx = m._QTS_NewContext(this.#rt, 0);
    for (const [name, id] of [["__graft_call", CALL], ["__graft_log", LOG]]) {
      const text = this.#cstring(name);
      this.#setGlobal(name, m._QTS_NewFunction(this.#ctx, text, 0, 0, id));
      m._free(text);
    }
    this.#setGlobal("__graft_capability_names", this.#string(names));
    const prelude = this.#eval(PRELUDE, "graft-prelude.js", 0);
    if (prelude.error) throw new Error("the prelude failed");
    this.#free(prelude.value);
    const loaded = this.#eval(source, filename, 1);
    if (loaded.error) out.error = this.#why(loaded.error);
    else {
      this.#setGlobal("__graft_feature", loaded.value);
      this.#pump();
    }
  }

  _describe(job, out) {
    const { value, error } = this.#eval(DESCRIBE, "graft-describe.js", 0);
    if (error) return (out.error = this.#why(error));
    out.text = this.#text(value);
    if (out.text === null) out.error = "declares more than 2 MB. Declare less";
    this.#free(value);
  }

  _invoke({ kind, name, json }, out) {
    const fn = this.#getProp(0, "__graft_invoke");
    const args = [kind, name, json].map((s) => this.#string(s));
    const { value, error } = this.#call(fn, args);
    for (const handle of [fn, ...args]) this.#free(handle);
    if (error) return (out.done = { ok: false, text: this.#why(error) });
    this.#pump();
    this.#ended(value, out);
  }

  /** Give the feature the answers to its calls, one by one, until its run ends: `applied` of them. */
  _settle({ answers, promise }, out) {
    for (const [resolve, reject, ok, text] of answers) {
      this.#reading = out.applied ?? 0;
      this.#answer(resolve, reject, ok, text);
      this.#pump();
      out.applied = this.#reading + 1;
      if (promise) this.#ended(promise, out);
      if (out.done || out.overran) return;
    }
  }

  #answer(resolve, reject, ok, text) {
    const value = ok ? this.#string(text) : this.#error(text);
    const { value: result, error } = this.#call(ok ? resolve : reject, [value]);
    for (const handle of [result, error, value, resolve, reject]) this.#free(handle);
  }

  /** Whether the run `promise` stands for has ended, and how. */
  #ended(promise, out) {
    const state = this.#m._QTS_PromiseState(this.#ctx, promise);
    if (state === PENDING) return (out.promise = promise);
    const result = this.#m._QTS_PromiseResult(this.#ctx, promise);
    this.#free(promise);
    out.promise = 0;
    if (state !== FULFILLED) return (out.done = { ok: false, text: this.#why(result) });
    const text = this.#text(result);
    this.#free(result);
    out.done = text === null ? { ok: false, text: "The result is larger than 2 MB as JSON. Return less, or in parts" } : { ok: true, text };
  }

  #interrupt() {
    if (Date.now() > this.#job.until) this.#out.overran = true;
    return this.#out.overran ? 1 : 0;
  }

  /** The feature calls out. What it called is noted here, and done by the host once the feature waits. */
  #called(argc, argv, id) {
    const m = this.#m;
    const arg = (i) => m._QTS_ArgvGetJSValueConstPointer(argv, i);
    if (id === LOG) {
      const { logs } = this.#out;
      if (argc < 2) return 0; // only the prelude calls this, unless a feature does so itself
      logs.push([this.#text(arg(0), 100, true), this.#text(arg(1), 8000, true), Date.now()]);
      if (logs.length > LOGS) logs.shift();
      return 0;
    }
    const n = ++this.#made;
    const { left, told, refusal } = this.#job;
    const out = this.#cstring("12345678");
    const promise = m._QTS_NewPromiseCapability(this.#ctx, out);
    const [resolve, reject] = [0, 4].map((at) => this.#read32(out + at));
    m._free(out);
    if (n > told) {
      this.#answer(resolve, reject, false, refusal);
      return promise;
    }
    let input = "";
    let problem;
    if (n <= left) {
      input = argc > 1 ? this.#text(arg(1)) : "undefined";
      if (input === null) problem = "The input is larger than 2 MB as JSON. Send less in one call";
      else if ((this.#sent += input.length) > MOST_AT_ONCE) problem = "The calls made at once send more than 16 MB. Wait for some with await before making more";
      if (problem) input = "";
    }
    this.#out.calls.push([argc > 0 ? this.#text(arg(0), 1000, true) : "undefined", input, resolve, reject, this.#reading, problem]);
    return promise;
  }

  // ── the engine ────────────────────────────────────────────────────────────

  /** A full instance's malloc gives 0, and writing there would overwrite the engine's own data. */
  #malloc(size) {
    const at = this.#m._malloc(size);
    if (!at) throw new Error("out of memory");
    return at;
  }

  #cstring(text) {
    const size = this.#m.lengthBytesUTF8(text) + 1;
    const at = this.#malloc(size);
    this.#m.stringToUTF8(text, at, size);
    return at;
  }

  #string(text) {
    const at = this.#cstring(text);
    const value = this.#m._QTS_NewString(this.#ctx, at);
    this.#m._free(at);
    return value;
  }

  /** A value as text; one of more than `most` bytes is null, or cut there. */
  #text(value, most = MOST, cut = false) {
    const m = this.#m;
    const at = m._QTS_GetString(this.#ctx, value);
    if (!at) return "";
    const size = m.HEAPU8.indexOf(0, at) - at;
    const text = size <= most ? m.UTF8ToString(at) : cut ? m.UTF8ToString(at, most) : null;
    m._QTS_FreeCString(this.#ctx, at);
    return text;
  }

  #read32(at) {
    return new DataView(this.#m.HEAPU8.buffer).getUint32(at, true);
  }

  #free(value) {
    if (value) this.#m._QTS_FreeValuePointer(this.#ctx, value);
  }

  /** A property of `object`, or of the global object for 0. */
  #getProp(object, key) {
    const of = object || this.#m._QTS_GetGlobalObject(this.#ctx);
    const name = this.#string(key);
    const value = this.#m._QTS_GetProp(this.#ctx, of, name);
    this.#free(name);
    if (!object) this.#free(of);
    return value;
  }

  /** Set a property to `value`, which is freed. */
  #setProp(object, key, value) {
    const name = this.#string(key);
    this.#m._QTS_SetProp(this.#ctx, object, name, value);
    this.#free(name);
    this.#free(value);
  }

  #setGlobal(key, value) {
    const global = this.#m._QTS_GetGlobalObject(this.#ctx);
    this.#setProp(global, key, value);
    this.#free(global);
  }

  #error(message) {
    const error = this.#m._QTS_NewError(this.#ctx);
    this.#setProp(error, "name", this.#string("GraftError"));
    this.#setProp(error, "message", this.#string(message));
    return error;
  }

  #result(value) {
    const error = this.#m._QTS_ResolveException(this.#ctx, value);
    if (!error) return { value };
    this.#free(value);
    return { error };
  }

  #eval(code, filename, flags) {
    const [text, name] = [code, filename].map((s) => this.#cstring(s));
    const result = this.#result(this.#m._QTS_Eval(this.#ctx, text, this.#m.lengthBytesUTF8(code), name, 0, flags));
    this.#m._free(text);
    this.#m._free(name);
    return result;
  }

  #call(fn, args) {
    const at = this.#malloc(4 * args.length);
    const view = new DataView(this.#m.HEAPU8.buffer);
    args.forEach((arg, i) => view.setUint32(at + 4 * i, arg, true));
    const result = this.#result(this.#m._QTS_Call(this.#ctx, fn, this.#m._QTS_GetUndefined(), args.length, at));
    this.#m._free(at);
    return result;
  }

  #pump() {
    const at = this.#malloc(4);
    const value = this.#m._QTS_ExecutePendingJob(this.#rt, -1, at);
    const ctx = this.#read32(at);
    this.#m._free(at);
    if (ctx) this.#free(value);
    else this.#m._QTS_FreeValuePointerRuntime(this.#rt, value);
  }

  #typeof(value) {
    const at = this.#m._QTS_Typeof(this.#ctx, value);
    const type = this.#m.UTF8ToString(at);
    this.#m._free(at);
    return type;
  }

  /** What an error says, or whatever else was thrown. It is freed. */
  #why(error) {
    try {
      const type = this.#typeof(error);
      if (type === "string") return this.#text(error, MOST, true);
      if (type === "undefined") return "";
      if (type === "object") {
        const message = this.#getProp(error, "message");
        const text = ["string", "number"].includes(this.#typeof(message)) ? this.#text(message, MOST, true) : "";
        this.#free(message);
        if (text) return text === "interrupted" ? "Stopped: the feature used too much CPU time" : text;
      }
      const at = this.#m._QTS_Dump(this.#ctx, error);
      const text = this.#m.UTF8ToString(at, MOST);
      this.#m._QTS_FreeCString(this.#ctx, at);
      return text;
    } finally {
      this.#free(error);
    }
  }
}
