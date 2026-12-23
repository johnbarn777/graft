"""One QuickJS WebAssembly instance with one feature in it, entered from any thread, one job at a time.

A job gives back what happened, as strings and numbers only: the calls the feature made, what it logged, and how its
run ended. Nothing here touches the event loop, and the feature can't reach anything else. The prelude and the
describe script are the same JavaScript the Node SDK runs (src/cell.js), so a feature sees the same `graft` object in
every host.
"""

from __future__ import annotations

import json
import time
from collections import deque
from dataclasses import dataclass, field

from ._quickjs import EVAL_GLOBAL, EVAL_MODULE, PENDING, REJECTED, QuickJS, compiled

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

# The most a feature may hand over at once, in bytes of UTF-8: a call's input, a run's result, what it declares.
# Reading more would hold up the app.
MOST = 2 * 1024 * 1024
# The most the inputs of the calls made without waiting may add up to.
MOST_AT_ONCE = 16 * 1024 * 1024
LOGS = 100

# How long past its time a job may take to stop by itself before the engine is stopped, in seconds: some of its own
# loops never look at the time.
GRACE = 1.0


@dataclass
class Out:
    """What a job came to. `done` is (ok, text) once the run ended; `promise` is what to pass on until then."""

    calls: list = field(default_factory=list)  # (name, input, resolve, reject, reading, refusal or None)
    logs: deque = field(default_factory=lambda: deque(maxlen=LOGS))  # (level, text, when)
    until: float = 0.0
    overran: bool = False
    broken: bool = False
    error: str | None = None
    text: str | None = None
    promise: int = 0
    done: tuple | None = None
    applied: int = 0


class Cell:
    def __init__(self):
        self._vm = None
        self.gone = False  # set from any thread: whatever it's doing, stop

    def enter(self, job: dict) -> Out:
        """Do one job: {"op": "boot" | "describe" | "invoke" | "settle", "until", "left", "told", "refusal", ...}.
        `until` is when its CPU time is up. `left` calls are still allowed, `told` are worth telling the host of, and
        any after that get `refusal` right here."""
        out = self._out = Out(until=job["until"])
        self._job = job
        self._made = self._sent = 0
        self._reading = None  # which of the job's answers the feature is reading
        try:
            if self._vm:
                self._vm.stop_after(self._time_left())
            getattr(self, f"_{job['op']}")(job, out)
        except Exception:
            # The engine itself failed: it ran out of room for the host's own work, or was stopped by a WebAssembly
            # trap. Its state can't be trusted after that.
            out.broken = True
            out.overran = out.overran or time.monotonic() > out.until + GRACE / 2
        return out

    def _time_left(self):
        return max(self._job["until"] - time.monotonic(), 0) + GRACE

    # ── jobs ────────────────────────────────────────────────────────────────

    def _boot(self, job, out):
        # Getting the engine ready isn't the feature's work, so it doesn't use up its time.
        began = time.monotonic()
        compiled()
        job["until"] = out.until = job["until"] + time.monotonic() - began
        vm = self._vm = QuickJS(on_call=self._called, interrupt=self._interrupt, memory_mb=job["memory_mb"],
                                stop_after=self._time_left())
        vm.set_max_stack_size(1024 * 1024)
        for name, fn_id in (("__graft_call", CALL), ("__graft_log", LOG)):
            f = vm.new_function(name, fn_id)
            vm.set_global(name, f)
            vm.free_value(f)
        names = vm.new_string(json.dumps(job["names"]))
        vm.set_global("__graft_capability_names", names)
        vm.free_value(names)
        value, error = vm.eval(PRELUDE, "graft-prelude.js", EVAL_GLOBAL)
        if error:
            raise RuntimeError("the prelude failed")
        vm.free_value(value)
        value, error = vm.eval(job["source"], job["filename"], EVAL_MODULE)
        if error:
            out.error = self._why(error)
            return
        vm.set_global("__graft_feature", value)
        vm.free_value(value)
        self._pump()

    def _describe(self, job, out):
        value, error = self._vm.eval(DESCRIBE, "graft-describe.js", EVAL_GLOBAL)
        if error:
            out.error = self._why(error)
            return
        out.text = self._vm.get_string(value, MOST)
        if out.text is None:
            out.error = "declares more than 2 MB. Declare less"
        self._vm.free_value(value)

    def _invoke(self, job, out):
        vm = self._vm
        fn = vm.get_global("__graft_invoke")
        args = [vm.new_string(s) for s in (job["kind"], job["name"], job["json"])]
        value, error = vm.call_function(fn, vm.undefined, args)
        for handle in (fn, *args):
            vm.free_value(handle)
        if error:
            out.done = (False, self._why(error))
            return
        self._pump()
        self._ended(value, out)

    def _settle(self, job, out):
        """Give the feature the answers to its calls, one by one, until its run ends: `applied` of them."""
        for i, (resolve, reject, ok, text) in enumerate(job["answers"]):
            self._reading = i
            self._answer(resolve, reject, ok, text)
            self._pump()
            out.applied = i + 1
            if job["promise"]:
                self._ended(job["promise"], out)
            if out.done or out.overran:
                return

    # ── the feature calls out ───────────────────────────────────────────────

    def _called(self, fn_id, args):
        """What the feature called is noted here, and done by the host once the feature waits."""
        vm = self._vm
        if fn_id == LOG:
            if len(args) >= 2:
                level, text = vm.get_string(args[0], 100, cut=True), vm.get_string(args[1], 8000, cut=True)
                self._out.logs.append((level[:20], text, time.time()))
            return 0
        if fn_id != CALL:
            return 0
        self._made += 1
        job = self._job
        promise, resolve, reject = vm.new_promise()
        if self._made > job["told"]:
            self._answer(resolve, reject, False, job["refusal"])
            return promise
        raw, problem = "", None
        if self._made <= job["left"]:
            raw = vm.get_string(args[1], MOST) if len(args) > 1 else "undefined"
            if raw is None:
                problem = "The input is larger than 2 MB as JSON. Send less in one call"
            else:
                self._sent += len(raw)
                if self._sent > MOST_AT_ONCE:
                    problem = ("The calls made at once send more than 16 MB. Wait for some with await before "
                               "making more")
            if problem:
                raw = ""
        name = vm.get_string(args[0], 1000, cut=True) if args else "undefined"
        self._out.calls.append((name, raw, resolve, reject, self._reading, problem))
        return promise

    def _interrupt(self):
        if self.gone or time.monotonic() > self._job["until"]:
            self._out.overran = True
        return self._out.overran

    # ── the engine ──────────────────────────────────────────────────────────

    def _answer(self, resolve, reject, ok, text):
        vm = self._vm
        value = vm.new_string(text) if ok else vm.new_error("GraftError", text)
        result, error = vm.call_function(resolve if ok else reject, vm.undefined, [value])
        for handle in (result, error, value, resolve, reject):
            vm.free_value(handle)

    def _pump(self):
        self._vm.free_value(self._vm.execute_pending_jobs())

    def _ended(self, promise, out):
        """Whether the run `promise` stands for has ended, and how."""
        vm = self._vm
        state, result = vm.promise_state(promise)
        if state == PENDING:
            out.promise = promise
            return
        vm.free_value(promise)
        if state == REJECTED:
            out.done = (False, self._why(result))
            return
        text = vm.get_string(result, MOST)
        vm.free_value(result)
        out.done = ((False, "The result is larger than 2 MB as JSON. Return less, or in parts") if text is None
                    else (True, text))

    def _why(self, error) -> str:
        """What an error says, or whatever else was thrown. It is freed."""
        vm = self._vm
        try:
            kind = vm.typeof(error)
            if kind == "string":
                return vm.get_string(error, MOST, cut=True)
            if kind == "object":
                message = vm.get_prop(error, "message")
                try:
                    if vm.typeof(message) == "string":
                        text = vm.get_string(message, MOST, cut=True)
                        return "Stopped: the feature used too much CPU time" if text == "interrupted" else text
                finally:
                    vm.free_value(message)
            return vm.dump(error)[:MOST]
        finally:
            vm.free_value(error)
