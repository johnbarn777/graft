import { newQuickJSWASMModule, newVariant, RELEASE_SYNC, shouldInterruptAfterDeadline } from "quickjs-emscripten";

// The engine's own memory: the wasm module's declared minimum, 16 MB.
const BASE_PAGES = 256;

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
 * One feature's sealed world. Each sandbox gets its own WebAssembly instance:
 * separate memory, and it can be thrown away whole if the feature leaves work
 * half-finished. Only JSON strings cross the boundary.
 */
export class Sandbox {
  #rt;
  #vm;
  #limits;
  #queue = Promise.resolve();
  #alive = true;
  #reason = "This feature was uninstalled";
  #running = false;
  #calls = 0;
  #deferreds = new Set();
  #stop = null;
  #stuck = false;

  static async create({ source, filename, capabilityNames, limits, onCall, onLog }) {
    // This QuickJS build can't measure its own allocations (no malloc_usable_size),
    // so setMemoryLimit never trips. Capping the instance's WebAssembly memory is
    // what actually holds: past it, allocation fails and the feature gets "out of memory".
    const wasmMemory = new WebAssembly.Memory({ initial: BASE_PAGES, maximum: BASE_PAGES + Math.ceil(limits.memoryMB * 16) });
    const box = new Sandbox(await newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmMemory })).catch(engineFailed), limits);
    box.#boot(source, filename, capabilityNames, onCall, onLog);
    return box;
  }

  constructor(module, limits) {
    this.#limits = limits;
    this.#rt = module.newRuntime();
    this.#rt.setMemoryLimit(limits.memoryMB * 1024 * 1024);
    this.#rt.setMaxStackSize(1024 * 1024);
    this.#vm = this.#rt.newContext();
  }

  #boot(source, filename, capabilityNames, onCall, onLog) {
    const vm = this.#vm;
    this.#arm();

    const callFn = vm.newFunction("__graft_call", (nameHandle, inputHandle) => {
      const name = vm.getString(nameHandle);
      const input = vm.getString(inputHandle);
      const deferred = vm.newPromise();
      this.#deferreds.add(deferred);

      let refusal = null;
      if (!this.#running) refusal = "Call capabilities only while a command or event handler is running";
      else if (++this.#calls > this.#limits.calls) refusal = `Too many capability calls (limit ${this.#limits.calls} per run)`;

      Promise.resolve()
        .then(() => onCall(name, input, refusal))
        .then(
          (text) => this.#settle(deferred, true, text),
          (error) => this.#settle(deferred, false, error?.message ?? String(error)),
        );
      return deferred.handle;
    });
    vm.setProp(vm.global, "__graft_call", callFn);
    callFn.dispose();

    const logFn = vm.newFunction("__graft_log", (levelHandle, textHandle) => {
      onLog(vm.getString(levelHandle), vm.getString(textHandle));
    });
    vm.setProp(vm.global, "__graft_log", logFn);
    logFn.dispose();

    const names = vm.newString(JSON.stringify(capabilityNames));
    vm.setProp(vm.global, "__graft_capability_names", names);
    names.dispose();

    vm.unwrapResult(vm.evalCode(PRELUDE, "graft-prelude.js")).dispose();

    const loaded = vm.evalCode(source, filename, { type: "module" });
    if (loaded.error) {
      const error = vm.dump(loaded.error);
      loaded.error.dispose();
      this.dispose();
      throw new Error(`${filename} failed to load: ${describeError(error)}`);
    }
    vm.setProp(vm.global, "__graft_feature", loaded.value);
    loaded.value.dispose();
    this.#pump();
  }

  #settle(deferred, ok, text) {
    this.#deferreds.delete(deferred);
    if (!this.#alive) return;
    const vm = this.#vm;
    const handle = ok ? vm.newString(text) : vm.newError({ name: "GraftError", message: text });
    ok ? deferred.resolve(handle) : deferred.reject(handle);
    handle.dispose();
    this.#pump();
  }

  #pump() {
    const result = this.#rt.executePendingJobs();
    if (result.error) result.error.dispose();
  }

  #arm() {
    this.#rt.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + this.#limits.ms));
  }

  describe() {
    this.#arm();
    const handle = this.#vm.unwrapResult(this.#vm.evalCode(DESCRIBE, "graft-describe.js"));
    const text = this.#vm.getString(handle);
    handle.dispose();
    return JSON.parse(text);
  }

  /** Run a command or event handler. Runs are queued: one at a time per feature. `check` is asked when this one's turn comes; if it throws, nothing runs. */
  invoke(kind, name, payload, check) {
    const run = this.#queue.then(check).then(() => this.#invokeNow(kind, name, payload));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #invokeNow(kind, name, payload) {
    if (!this.#alive) throw new Error(this.#reason);
    const vm = this.#vm;
    this.#running = true;
    this.#calls = 0;
    this.#arm();

    try {
      const fn = vm.getProp(vm.global, "__graft_invoke");
      const args = [kind, name, JSON.stringify(payload === undefined ? null : payload)].map((s) => vm.newString(s));
      const called = vm.callFunction(fn, vm.undefined, ...args);
      fn.dispose();
      args.forEach((a) => a.dispose());
      if (called.error) {
        const error = vm.dump(called.error);
        called.error.dispose();
        throw new Error(describeError(error));
      }

      const settled = vm.resolvePromise(called.value);
      called.value.dispose();
      this.#pump();

      let timer;
      const stopped = new Promise((_, reject) => {
        this.#stop = reject;
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${this.#limits.ms}ms`));
          this.#kill(`This feature was stopped after running longer than ${this.#limits.ms}ms. Reinstall it to try again.`);
        }, this.#limits.ms);
      });
      const result = await Promise.race([settled, stopped]).finally(() => {
        clearTimeout(timer);
        this.#stop = null;
      });

      if (result.error) {
        const error = vm.dump(result.error);
        result.error.dispose();
        throw new Error(describeError(error));
      }
      const text = vm.getString(result.value);
      result.value.dispose();
      return JSON.parse(text);
    } finally {
      this.#running = false;
    }
  }

  #kill(reason) {
    this.#stuck = true;
    this.#reason = reason;
    this.dispose();
  }

  dispose() {
    if (!this.#alive) return;
    this.#alive = false;
    if (this.#running) this.#stuck = true;
    this.#stop?.(new Error(this.#reason));
    for (const deferred of this.#deferreds) deferred.dispose();
    this.#deferreds.clear();
    if (!this.#stuck) {
      try {
        this.#vm.dispose();
        this.#rt.dispose();
      } catch {}
    }
    this.#vm = this.#rt = null;
  }
}

/** The engine didn't start. In a browser that's nearly always one of two things about the page, so name the fix. */
function engineFailed(error) {
  const why = String(error?.message ?? error);
  if (/content security policy|unsafe-eval/i.test(why)) {
    throw new Error(`Graft's sandbox runs on WebAssembly, and this page's Content-Security-Policy blocks it. Add 'wasm-unsafe-eval' to its script-src`, { cause: error });
  }
  if (/fetching of the wasm|BufferSource|magic (word|number)/i.test(why)) {
    throw new Error(`Graft's sandbox couldn't load its engine, emscripten-module.wasm. Serve that file where your bundle looks for it: copy it from node_modules/@jitl/quickjs-wasmfile-release-sync/dist to the folder your bundled JavaScript is in`, { cause: error });
  }
  throw error;
}

function describeError(error) {
  if (error && typeof error === "object") {
    if (error.message === "interrupted") return "Stopped: the feature used too much CPU time";
    if (error.message) return error.message;
  }
  return typeof error === "string" ? error : JSON.stringify(error);
}
