"""One feature's sealed world: its own QuickJS WebAssembly instance.

Only JSON strings cross the boundary. The prelude and the describe script are
the same JavaScript the Node SDK runs, so a feature sees the same `graft`
object in every host.
"""

from __future__ import annotations

import asyncio
import json
import time

import wasmtime

from ._quickjs import EVAL_GLOBAL, EVAL_MODULE, PENDING, REJECTED, QuickJS, Trap

PRELUDE = """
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
"""

DESCRIBE = """JSON.stringify({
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
})"""

CALL, LOG = 1, 2

# Capability calls in flight, kept here so they finish even after their feature
# is stopped and collected (asyncio holds tasks only weakly).
_IN_FLIGHT: set[asyncio.Task] = set()

# The engine itself failed: it ran out of room for the host's own work, or hit a
# WebAssembly trap (a native stack overflow, say). Its state can't be trusted
# after that, so the feature is stopped for good.
CRASHES = (Trap, wasmtime.Trap, wasmtime.WasmtimeError)
CRASHED = ("This feature was stopped because its sandbox ran out of memory or stack. "
           "Reinstall it to try again, and keep its data and recursion smaller.")


class SandboxError(Exception):
    """A feature failed: it threw, timed out, or was stopped."""


class Sandbox:
    def __init__(self, *, source, filename, capability_names, limits, on_call, on_log):
        self._limits = limits
        self._on_call = on_call
        self._on_log = on_log
        self._alive = True
        self._reason = "This feature was uninstalled"
        self._running = False
        self._calls = 0
        self._deadline = 0.0
        self._lock = asyncio.Lock()
        self._deferreds: set[tuple[int, int]] = set()
        self._current = 0
        self._done: asyncio.Future | None = None
        self.vm = QuickJS(on_call=self._host, interrupt=self._interrupt, memory_mb=limits["memory_mb"])
        self.vm.set_max_stack_size(1024 * 1024)
        self._boot(source, filename, capability_names)

    # ── boot ────────────────────────────────────────────────────────────────

    def _boot(self, source, filename, capability_names):
        vm = self.vm
        self._arm()
        for name, fn_id in (("__graft_call", CALL), ("__graft_log", LOG)):
            f = vm.new_function(name, fn_id)
            vm.set_global(name, f)
            vm.free_value(f)
        names = vm.new_string(json.dumps(capability_names))
        vm.set_global("__graft_capability_names", names)
        vm.free_value(names)

        value, error = vm.eval(PRELUDE, "graft-prelude.js", EVAL_GLOBAL)
        if error:
            raise SandboxError(f"Graft's prelude failed: {self._describe_error(error)}")
        vm.free_value(value)

        value, error = vm.eval(source, filename, EVAL_MODULE)
        if error:
            message = self._describe_error(error)
            self.dispose()
            raise SandboxError(f"{filename} failed to load: {message}")
        vm.set_global("__graft_feature", value)
        vm.free_value(value)
        self._pump()

    def describe(self) -> dict:
        self._arm()
        value, error = self.vm.eval(DESCRIBE, "graft-describe.js", EVAL_GLOBAL)
        if error:
            raise SandboxError(self._describe_error(error))
        try:
            return json.loads(self.vm.get_string(value))
        finally:
            self.vm.free_value(value)

    # ── host functions (called from inside the engine) ──────────────────────

    def _host(self, fn_id, args):
        vm = self.vm
        if fn_id == LOG:
            if len(args) < 2:
                return 0
            level, text = (vm.get_string(a) for a in args[:2])
            self._on_log(level[:20], text)
            return 0
        if fn_id != CALL:
            return 0
        name = vm.get_string(args[0]) if len(args) > 0 else "undefined"
        raw = vm.get_string(args[1]) if len(args) > 1 else "undefined"
        promise, resolve, reject = vm.new_promise()
        deferred = (resolve, reject)
        self._deferreds.add(deferred)

        refusal = None
        if not self._running:
            refusal = "Call capabilities only while a command or event handler is running"
        else:
            self._calls += 1
            if self._calls > self._limits["calls"]:
                refusal = f"Too many capability calls (limit {self._limits['calls']} per run)"

        task = asyncio.get_running_loop().create_task(self._answer(deferred, name, raw, refusal))
        _IN_FLIGHT.add(task)
        task.add_done_callback(_IN_FLIGHT.discard)
        return promise

    async def _answer(self, deferred, name, raw, refusal):
        try:
            text = await self._on_call(name, raw, refusal)
            self._settle(deferred, True, text)
        except Exception as error:
            self._settle(deferred, False, str(error))

    def _settle(self, deferred, ok, text):
        self._deferreds.discard(deferred)
        if not self._alive:
            return
        try:
            self._settle_now(deferred, ok, text)
        except CRASHES:
            self._kill(CRASHED)

    def _settle_now(self, deferred, ok, text):
        vm = self.vm
        resolve, reject = deferred
        value = vm.new_string(text) if ok else vm.new_error("GraftError", text)
        result, error = vm.call_function(resolve if ok else reject, vm.undefined, [value])
        vm.free_value(result)
        vm.free_value(error)
        vm.free_value(value)
        vm.free_value(resolve)
        vm.free_value(reject)
        self._pump()

    def _pump(self):
        if not self._alive:
            return
        try:
            self._pump_now()
        except CRASHES:
            self._kill(CRASHED)

    def _pump_now(self):
        error = self.vm.execute_pending_jobs()
        self.vm.free_value(error)
        if self._current and self._done and not self._done.done():
            state, result = self.vm.promise_state(self._current)
            if state != PENDING:
                self._done.set_result((state, result))

    def _interrupt(self):
        return time.monotonic() > self._deadline

    def _arm(self):
        self._deadline = time.monotonic() + self._limits["ms"] / 1000

    # ── runs ────────────────────────────────────────────────────────────────

    async def invoke(self, kind, name, payload, check=None):
        """Run a command or event handler. Runs are queued: one at a time per feature. `check` is awaited when this
        one's turn comes; if it raises, nothing runs."""
        async with self._lock:
            if check:
                await check()
            try:
                return await self._invoke_now(kind, name, payload)
            except CRASHES:
                self._kill(CRASHED)
                raise SandboxError(CRASHED) from None

    async def _invoke_now(self, kind, name, payload):
        if not self._alive:
            raise SandboxError(self._reason)
        vm = self.vm
        ms = self._limits["ms"]
        self._running = True
        self._calls = 0
        self._arm()
        try:
            fn = vm.get_global("__graft_invoke")
            args = [vm.new_string(s) for s in (kind, name, json.dumps(payload, ensure_ascii=False))]
            value, error = vm.call_function(fn, vm.undefined, args)
            vm.free_value(fn)
            for a in args:
                vm.free_value(a)
            if error:
                raise SandboxError(self._describe_error(error))

            self._current = value
            self._done = asyncio.get_running_loop().create_future()
            self._pump()
            try:
                state, result = await asyncio.wait_for(asyncio.shield(self._done), ms / 1000)
            except (TimeoutError, asyncio.TimeoutError):
                self._done.cancel()
                self._kill(f"This feature was stopped after running longer than {ms}ms. Reinstall it to try again.")
                raise SandboxError(f"Timed out after {ms}ms") from None
            finally:
                if self._alive:
                    vm.free_value(self._current)
                self._current = 0
                self._done = None

            if not self._alive:
                raise SandboxError(self._reason)
            try:
                if state == REJECTED:
                    raise SandboxError(self._describe_error(result, owned=False))
                return json.loads(vm.get_string(result))
            finally:
                if self._alive:
                    vm.free_value(result)
        finally:
            self._running = False

    def _kill(self, reason):
        self._reason = reason
        self.dispose()

    def dispose(self):
        """Stop the feature. The whole instance is dropped, never freed from
        inside, so pending promises can't crash the engine."""
        if not self._alive:
            return
        self._alive = False
        if self._done and not self._done.done():
            self._done.set_exception(SandboxError(self._reason))
        # Capability calls already in flight run to completion, as in Node: the
        # host's own work must never be cut off halfway. Their results are dropped.
        self._deferreds.clear()
        self.vm = None

    # ── errors ──────────────────────────────────────────────────────────────

    def _describe_error(self, error, owned=True):
        vm = self.vm
        if vm is None:
            return self._reason
        try:
            kind = vm.typeof(error)
            if kind == "string":
                return vm.get_string(error)
            if kind == "object":
                message = vm.get_prop(error, "message")
                try:
                    if vm.typeof(message) == "string":
                        text = vm.get_string(message)
                        return "Stopped: the feature used too much CPU time" if text == "interrupted" else text
                finally:
                    vm.free_value(message)
            return vm.dump(error)
        finally:
            if owned:
                vm.free_value(error)
