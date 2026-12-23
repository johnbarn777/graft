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

from ._cause import both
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
# after that, so its instance is thrown away.
CRASHES = (Trap, wasmtime.Trap, wasmtime.WasmtimeError)
CRASHED = "This feature was stopped because its sandbox ran out of memory or stack"
OVERRAN = "Stopped: the feature used too much CPU time"
UNINSTALLED = "This feature was uninstalled"

# How many times in a row a feature may be stopped for running over its limits before it stays stopped.
STOPS = 3
AGAIN = "Its next run starts it afresh: what it saved is kept, what it held in memory is gone"
STAYS_STOPPED = (f"Stopped {STOPS} times in a row for running over its limits, so it stays stopped until the app "
                 "restarts. Install a version that does less in each run, or uninstall it")


class SandboxError(Exception):
    """A feature failed: it threw, timed out, or was stopped."""


class Sandbox:
    """A run that goes over its limits is stopped, instance and all, and the next run gets a fresh one.
    `on_call(name, raw, refusal, cause, command)` answers a capability call, `cause` being what led to it (_cause.py)
    and `command` the one running, {"command", "input"}, or None."""

    def __init__(self, *, source, filename, capability_names, limits, on_call, on_log):
        self._code = (source, filename, capability_names)
        self._limits = limits
        self._on_call = on_call
        self._on_log = on_log
        self._closed = False
        self._reason = UNINSTALLED
        self._running = False
        self._calls = 0
        self._deadline = 0.0
        self._overran = False  # interrupted for using up its CPU time
        self._lock = asyncio.Lock()
        # What caused the run under way, and what caused the call whose answer the feature is reading: work an
        # earlier run left behind isn't this run's.
        self._cause = None
        self._answering = None
        self._command = None  # the command under way and its input, for what a person is asked about it
        self._current = 0
        self._done: asyncio.Future | None = None
        self.stops = 0  # times in a row it was stopped, with no run that worked in between
        self.vm = None
        self._open()

    def _open(self):
        """Start a fresh instance and load the feature in it."""
        self.vm = QuickJS(on_call=self._host, interrupt=self._interrupt, memory_mb=self._limits["memory_mb"])
        self.vm.set_max_stack_size(1024 * 1024)
        self._boot(*self._code)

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
            self._shut(message)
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

        refusal = None
        if not self._running:
            refusal = "Call capabilities only while a command or event handler is running"
        else:
            self._calls += 1
            if self._calls > self._limits["calls"]:
                refusal = f"Too many capability calls (limit {self._limits['calls']} per run)"

        # Read here, not in the task: the run may be over by the time that starts, if the feature didn't wait.
        cause = self._cause and both(self._cause, self._answering)
        task = asyncio.get_running_loop().create_task(self._answer(
            vm, (resolve, reject), name, raw, refusal, cause, self._command))
        _IN_FLIGHT.add(task)
        task.add_done_callback(_IN_FLIGHT.discard)
        return promise

    async def _answer(self, vm, deferred, name, raw, refusal, cause, command):
        try:
            ok, text = True, await self._on_call(name, raw, refusal, cause, command)
        except Exception as error:
            ok, text = False, str(error)
        if self.vm is not vm:
            return  # its instance was stopped meanwhile: the answer is nobody's
        self._answering = cause
        try:
            self._settle_now(deferred, ok, text)
        except CRASHES:
            self._kill(CRASHED)
        finally:
            self._answering = None
        if self._overran and self.vm is vm:
            self._kill(OVERRAN)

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
        if self.vm is None:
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
        self._overran = self._overran or time.monotonic() > self._deadline
        return self._overran

    def _arm(self):
        self._deadline = time.monotonic() + self._limits["ms"] / 1000
        self._overran = False

    # ── runs ────────────────────────────────────────────────────────────────

    async def invoke(self, kind, name, payload, cause=None, check=None):
        """Run a command or event handler. Runs are queued: one at a time per feature. `cause` is what led to it.
        `check` is awaited when this one's turn comes; if it raises, nothing runs."""
        async with self._lock:
            if check:
                await check()
            return await self._invoke_now(kind, name, payload, cause)

    async def _invoke_now(self, kind, name, payload, cause):
        if self._closed:
            raise SandboxError(UNINSTALLED)
        if self.vm is None:
            if self.stops >= STOPS:
                raise SandboxError(STAYS_STOPPED)
            try:
                self._open()
            except Exception:
                self.stops += 1
                raise
        vm = self.vm
        ms = self._limits["ms"]
        self._cause = cause
        self._command = {"command": name, "input": payload} if kind == "command" else None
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
                raise self._failed(error)

            self._current = value
            self._done = asyncio.get_running_loop().create_future()
            self._pump()
            if self._overran:
                raise self._kill(OVERRAN)
            try:
                state, result = await asyncio.wait_for(asyncio.shield(self._done), ms / 1000)
            except (TimeoutError, asyncio.TimeoutError):
                self._done.cancel()
                raise self._kill(f"Timed out after {ms}ms, so it was stopped") from None
            finally:
                if self.vm is vm:
                    vm.free_value(self._current)
                self._current = 0
                self._done = None

            if self.vm is not vm:
                raise SandboxError(self._reason)
            try:
                if state == REJECTED:
                    raise self._failed(result, owned=False)
                value = json.loads(vm.get_string(result))
                self.stops = 0
                return value
            finally:
                if self.vm is vm:
                    vm.free_value(result)
        except CRASHES:
            raise self._kill(CRASHED) from None
        finally:
            self._running = False
            self._cause = None
            self._command = None

    def _failed(self, error, owned=True) -> SandboxError:
        """What a run that threw is told: its own error, unless it ran over a limit."""
        text = self._describe_error(error, owned)
        if self._overran:
            return self._kill(OVERRAN)
        return self._kill(CRASHED) if text == "out of memory" else SandboxError(text)

    def _kill(self, reason) -> SandboxError:
        """Stop a run that went over its limits, and throw its instance away: the next run gets a fresh one."""
        self.stops += 1
        self._shut(f"{reason}. {AGAIN if self.stops < STOPS else STAYS_STOPPED}")
        return SandboxError(self._reason)

    def _shut(self, reason):
        """Let the instance go. It is dropped whole, never freed from inside, so pending promises can't crash the
        engine. Capability calls already in flight run to completion, as in Node: the host's own work must never be
        cut off halfway. Their results are dropped."""
        self._reason = reason
        self.vm = None
        if self._done and not self._done.done():
            self._done.set_exception(SandboxError(reason))

    def dispose(self):
        """Stop the feature for good."""
        if not self._closed:
            self._closed = True
            self._shut(UNINSTALLED)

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
