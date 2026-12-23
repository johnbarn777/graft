"""QuickJS in WebAssembly, driven from Python through wasmtime.

This loads the exact `quickjs.wasm` the Node SDK runs (quickjs-emscripten 0.32,
release-sync variant), so features meet the same engine, with the same limits,
in every host. The file is an emscripten build: its imports and exports have
minified names, mapped below from its JavaScript glue. If you upgrade the wasm,
regenerate both tables from the new glue (`emscripten-module.cjs`).

Only the pieces Graft needs are wrapped. Pointers are plain ints. A "value" is
a heap `JSValue*` the caller owns and must free with `free_value`.
"""

from __future__ import annotations

import math
import os
import threading
import time
import weakref
from contextlib import contextmanager
from pathlib import Path

import wasmtime

WASM = Path(__file__).with_name("quickjs.wasm")
WASM_SHA256 = "105c3bed22d457e43e3d1c3c1c6959fda62a8fe06f0fc8a985303c3a2be72232"

# Export letter -> QTS function, from the glue's `c._QTS_X = b.y` lines.
EXPORTS = {
    "ctors": "u", "malloc": "v", "Throw": "w", "NewError": "x", "RuntimeSetMemoryLimit": "y",
    "RuntimeSetMaxStackSize": "D", "GetUndefined": "E", "GetNull": "F", "NewRuntime": "K",
    "FreeRuntime": "L", "free": "M", "NewContext": "N", "FreeContext": "O", "FreeValuePointer": "P",
    "FreeValuePointerRuntime": "Q", "FreeCString": "S", "DupValuePointer": "T", "NewObject": "U",
    "NewFloat64": "Y", "GetFloat64": "Z", "NewString": "_", "GetString": "$", "IsJobPending": "fa",
    "ExecutePendingJob": "ga", "GetProp": "ha", "SetProp": "ja", "Call": "ma",
    "ResolveException": "na", "Dump": "oa", "Eval": "pa", "Typeof": "ra", "GetGlobalObject": "ua",
    "NewPromiseCapability": "va", "PromiseState": "wa", "PromiseResult": "xa", "NewFunction": "Da",
    "ArgvGetJSValueConstPointer": "Ea", "RuntimeEnableInterruptHandler": "Fa",
}

BASE_PAGES = 256  # the module's declared minimum: 16 MB
EVAL_GLOBAL = 0
EVAL_MODULE = 1
PENDING, FULFILLED, REJECTED = 0, 1, 2

# The engine's own interrupt handler stops JavaScript, but not a long loop in the engine's native code, like a search
# in a long string. Those look at wasmtime's epoch instead, which moves on by one every TICK seconds.
TICK = 0.1
_config = wasmtime.Config()
_config.epoch_interruption = True
_engine = wasmtime.Engine(_config)
_module: wasmtime.Module | None = None


def _reset():
    global _compiling, _entered, _entries, _ticker
    _compiling = threading.Lock()
    _entered = threading.Condition()
    _entries = 0
    _ticker = None


_reset()
if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset)


def compiled() -> wasmtime.Module:
    """The engine, compiled the first time a process asks. That takes 0.1 s, or several times more on a slow machine."""
    global _module
    with _compiling:
        if _module is None:
            _module = wasmtime.Module.from_file(_engine, str(WASM))
        return _module


@contextmanager
def ticking():
    """Have the epoch move on while an instance is entered. `stop_after` works only in here."""
    global _entries, _ticker
    with _entered:
        _entries += 1
        if _ticker is None:
            _ticker = threading.Thread(target=_tick, name="graft-epoch", daemon=True)
            _ticker.start()
        elif _entries == 1:
            _entered.notify()
    try:
        yield
    finally:
        with _entered:
            _entries -= 1


def _tick():
    while True:
        with _entered:
            while not _entries:
                _entered.wait()
        time.sleep(TICK)
        _engine.increment_epoch()


class Trap(Exception):
    """The engine aborted or ran out of memory. The instance can't be used again."""


class QuickJS:
    """One WebAssembly instance holding one QuickJS runtime and context.

    Each instance has its own store and memory, so it can be thrown away whole,
    without freeing anything inside it, even with promises still pending.
    """

    def __init__(self, *, on_call, interrupt, memory_mb: float, stop_after: float):
        """`on_call(fn_id, args: list[int]) -> int` runs a host function (args are
        borrowed JSValue pointers; return an owned JSValue pointer or 0 for
        undefined). `interrupt() -> bool` is polled while JavaScript runs.

        `memory_mb` caps the instance's linear memory above the engine's own
        16 MB. This build can't measure its allocations (no malloc_usable_size),
        so QuickJS's own memory limit never trips: the WebAssembly memory cap is
        the one that holds. When it's reached, allocation fails inside QuickJS
        and the feature gets "out of memory".

        `stop_after` seconds from now, whatever the instance is doing traps (see stop_after)."""
        self._on_call = on_call
        self._interrupt = interrupt
        self.store = wasmtime.Store(_engine)
        self._cx = self.store
        self.stop_after(stop_after)
        self.max_bytes = (BASE_PAGES + math.ceil(memory_mb * 16)) * 65536
        self.memory = wasmtime.Memory(self.store, wasmtime.MemoryType(wasmtime.Limits(BASE_PAGES, self.max_bytes // 65536)))
        imports = self._imports()
        module = compiled()
        by_name = {imp.name: imports[imp.name] for imp in module.imports}
        self.instance = wasmtime.Instance(self.store, module, [by_name[imp.name] for imp in module.imports])
        ex = self.instance.exports(self.store)
        self._fn = {name: ex[letter] for name, letter in EXPORTS.items()}
        self.call("ctors")
        self.rt = self.call("NewRuntime")
        self.ctx = self.call("NewContext", self.rt, 0)
        self.undefined = self.call("GetUndefined")
        self.call("RuntimeEnableInterruptHandler", self.rt)

    def stop_after(self, seconds: float):
        """Trap whatever the instance does `seconds` from now. After that it can't be used again."""
        self.store.set_epoch_deadline(math.ceil(seconds / TICK) + 1)

    # ── raw calls ───────────────────────────────────────────────────────────

    def call(self, name, *args):
        return self._fn[name](self._cx, *args)

    def _with_caller(self, caller, fn, *args):
        previous, self._cx = self._cx, caller
        try:
            return fn(*args)
        finally:
            self._cx = previous

    # ── memory ──────────────────────────────────────────────────────────────

    def _read(self, ptr, n):
        return bytes(self.memory.read(self._cx, ptr, ptr + n))

    def _i32(self, ptr):
        return int.from_bytes(self._read(ptr, 4), "little", signed=True)

    def _u32(self, ptr):
        return int.from_bytes(self._read(ptr, 4), "little")

    def _put_i32(self, ptr, value):
        self.memory.write(self._cx, int(value).to_bytes(4, "little", signed=value < 0), ptr)

    def _cstring(self, ptr, most=None, cut=False):
        """The text at `ptr`. If it's over `most` bytes: None, or cut near there."""
        if not ptr:
            return ""
        out = bytearray()
        size = self.memory.data_len(self._cx)
        while ptr < size:
            chunk = self.memory.read(self._cx, ptr, min(ptr + max(4096, len(out)), size))
            end = chunk.find(0)
            if end >= 0:
                out += chunk[:end]
                break
            out += chunk
            ptr += len(chunk)
            if most is not None and len(out) > most:
                break
        if most is not None and len(out) > most:
            if not cut:
                return None
            del out[most:]
        return out.decode("utf-8", "replace")

    def _malloc(self, size: int) -> int:
        """malloc inside the instance. A full instance returns 0; writing there
        would overwrite the engine's own static data, so it's fatal instead."""
        ptr = self.call("malloc", size)
        if not ptr:
            raise Trap("out of memory")
        return ptr

    def _alloc_cstring(self, text: str):
        data = text.encode("utf-8")
        ptr = self._malloc(len(data) + 1)
        self.memory.write(self._cx, data + b"\0", ptr)
        return ptr, len(data)

    # ── values ──────────────────────────────────────────────────────────────

    def new_string(self, text: str) -> int:
        ptr, _ = self._alloc_cstring(text)
        try:
            return self.call("NewString", self.ctx, ptr)
        finally:
            self.call("free", ptr)

    def get_string(self, value: int, most: int | None = None, cut=False) -> str | None:
        ptr = self.call("GetString", self.ctx, value)
        try:
            return self._cstring(ptr, most, cut)
        finally:
            self.call("FreeCString", self.ctx, ptr)

    def typeof(self, value: int) -> str:
        ptr = self.call("Typeof", self.ctx, value)
        try:
            return self._cstring(ptr)
        finally:
            self.call("free", ptr)

    def free_value(self, value: int):
        if value:
            self.call("FreeValuePointer", self.ctx, value)

    def global_object(self) -> int:
        return self.call("GetGlobalObject", self.ctx)

    def get_prop(self, obj: int, key: str) -> int:
        k = self.new_string(key)
        try:
            return self.call("GetProp", self.ctx, obj, k)
        finally:
            self.free_value(k)

    def set_prop(self, obj: int, key: str, value: int):
        k = self.new_string(key)
        try:
            self.call("SetProp", self.ctx, obj, k, value)
        finally:
            self.free_value(k)

    def set_global(self, key: str, value: int):
        g = self.global_object()
        try:
            self.set_prop(g, key, value)
        finally:
            self.free_value(g)

    def get_global(self, key: str) -> int:
        g = self.global_object()
        try:
            return self.get_prop(g, key)
        finally:
            self.free_value(g)

    def new_function(self, name: str, fn_id: int) -> int:
        ptr, _ = self._alloc_cstring(name)
        try:
            return self.call("NewFunction", self.ctx, ptr, 0, 0, fn_id)
        finally:
            self.call("free", ptr)

    def new_error(self, name: str, message: str) -> int:
        err = self.call("NewError", self.ctx)
        for key, text in (("name", name), ("message", message)):
            v = self.new_string(text)
            self.set_prop(err, key, v)
            self.free_value(v)
        return err

    def throw(self, error: int) -> int:
        """Throw `error` (consumed); returns the exception marker to return from a host function."""
        try:
            return self.call("Throw", self.ctx, error)
        finally:
            self.free_value(error)

    def _result(self, value: int):
        """(value, None) or (None, error), both owned."""
        error = self.call("ResolveException", self.ctx, value)
        if error:
            self.free_value(value)
            return None, error
        return value, None

    def eval(self, code: str, filename: str, flags: int):
        ptr, length = self._alloc_cstring(code)
        name, _ = self._alloc_cstring(filename)
        try:
            return self._result(self.call("Eval", self.ctx, ptr, length, name, 0, flags))
        finally:
            self.call("free", ptr)
            self.call("free", name)

    def call_function(self, fn: int, this: int, args: list[int]):
        argv = self._malloc(max(4, 4 * len(args)))
        try:
            for i, a in enumerate(args):
                self._put_i32(argv + 4 * i, a)
            return self._result(self.call("Call", self.ctx, fn, this, len(args), argv))
        finally:
            self.call("free", argv)

    def new_promise(self):
        """(promise, resolve, reject), all owned."""
        out = self._malloc(8)
        try:
            self.memory.write(self._cx, bytes(8), out)
            promise = self.call("NewPromiseCapability", self.ctx, out)
            return promise, self._u32(out), self._u32(out + 4)
        finally:
            self.call("free", out)

    def promise_state(self, value: int):
        """(state, result) where result is an owned value for a settled promise, else None.
        A value that isn't a promise counts as fulfilled with itself (borrowed: result None)."""
        state = self.call("PromiseState", self.ctx, value)
        if state < 0:
            return FULFILLED, None
        if state == PENDING:
            return PENDING, None
        return state, self.call("PromiseResult", self.ctx, value)

    def dump(self, value: int) -> str:
        ptr = self.call("Dump", self.ctx, value)
        try:
            return self._cstring(ptr)
        finally:
            self.call("FreeCString", self.ctx, ptr)

    def execute_pending_jobs(self):
        """Run queued promise jobs. Returns an owned error value if a job threw, else 0."""
        out = self._malloc(4)
        try:
            self._put_i32(out, 0)
            value = self.call("ExecutePendingJob", self.rt, -1, out)
            ctx = self._u32(out)
            if not ctx:
                self.call("FreeValuePointerRuntime", self.rt, value)
                return 0
            if self.typeof(value) == "number":
                self.free_value(value)
                return 0
            return value
        finally:
            self.call("free", out)

    def set_memory_limit(self, limit_bytes: int):
        self.call("RuntimeSetMemoryLimit", self.rt, limit_bytes)

    def set_max_stack_size(self, size: int):
        self.call("RuntimeSetMaxStackSize", self.rt, size)

    # ── imports (emscripten runtime + quickjs-emscripten callbacks) ─────────

    def _imports(self):
        i32, i64, f64 = wasmtime.ValType.i32(), wasmtime.ValType.i64(), wasmtime.ValType.f64()
        store = self.store
        # wasmtime-py keeps every host callback in a process-wide table until the
        # store is dropped. If the callbacks held this object strongly, the store
        # (and its memory) could never be dropped: every feature would leak.
        me = weakref.proxy(self)

        def fn(params, results, impl, caller=False):
            return wasmtime.Func(store, wasmtime.FuncType(params, results), impl, access_caller=caller)

        def abort(*_):
            raise Trap("QuickJS aborted")

        def host_call(caller, ctx, this_ptr, argc, argv, fn_id):
            def run():
                try:
                    args = [me.call("ArgvGetJSValueConstPointer", argv, i) for i in range(argc)]
                    return me._on_call(fn_id, args)
                except Trap:
                    raise
                except Exception:  # never let a host bug unwind through the engine, or its text reach the feature
                    return me.throw(me.new_error("Error", "internal error in the Graft bridge"))
            return me._with_caller(caller, run)

        def interrupt(caller, rt):
            try:
                return 1 if me._interrupt() else 0
            except Exception:
                return 1

        def resize_heap(caller, requested):
            requested &= 0xFFFFFFFF  # an unsigned size passed as i32
            have = me.memory.data_len(caller)
            if requested <= have:
                return 1
            if requested > me.max_bytes:
                return 0
            try:
                me.memory.grow(caller, (requested - have + 65535) // 65536)
                return 1
            except Exception:
                return 0

        def localtime(caller, seconds, tm):
            t = time.localtime(seconds)
            fields = [t.tm_sec, t.tm_min, t.tm_hour, t.tm_mday, t.tm_mon - 1, t.tm_year - 1900,
                      (t.tm_wday + 1) % 7, t.tm_yday - 1, max(t.tm_isdst, 0), t.tm_gmtoff]
            data = b"".join(int(v).to_bytes(4, "little", signed=True) for v in fields)
            me.memory.write(caller, data, tm)

        def tzset(caller, timezone, daylight, std_name, dst_name):
            def put(ptr, value):
                me.memory.write(caller, int(value).to_bytes(4, "little", signed=True), ptr)
            put(timezone, time.timezone)
            put(daylight, 1 if time.daylight else 0)
            for ptr, name in ((std_name, time.tzname[0]), (dst_name, time.tzname[1])):
                me.memory.write(caller, name.encode("ascii", "replace")[:16] + b"\0", ptr)

        def fd_write(caller, fd, iov, iovcnt, pnum):
            total = 0
            for k in range(min(iovcnt, 1024)):
                length = int.from_bytes(me.memory.read(caller, iov + 8 * k + 4, iov + 8 * k + 8), "little")
                total += length
            me.memory.write(caller, total.to_bytes(4, "little"), pnum)
            return 0

        def environ_sizes(caller, count, size):
            me.memory.write(caller, bytes(4), count)
            me.memory.write(caller, bytes(4), size)
            return 0

        return {
            "a": me.memory,
            "b": fn([i32, i32, i32, i32], [], abort),
            "c": fn([i32, i32, i32, i32], [i32], fd_write, True),
            "d": fn([i32], [i32], lambda fd: 52),
            "e": fn([i32, i32], [i32], lambda a, b: 0),
            "f": fn([i32, i32], [i32], environ_sizes, True),
            "g": fn([i32, i32, i32, i32], [i32], lambda *a: 0),
            "h": fn([i32, i32, i32], [i32], lambda *a: 0),
            "i": fn([i32], [i32], interrupt, True),
            "j": fn([i32, f64], [i32], lambda a, b: 0),
            "k": fn([i32], [i32], resize_heap, True),
            "l": fn([], [], lambda: None),
            "m": fn([i64, i32], [], localtime, True),
            "n": fn([i32, i32, i32, i32], [], tzset, True),
            "o": fn([i32, i64, i32, i32], [i32], lambda *a: 70),
            "p": fn([], [f64], lambda: time.time() * 1000.0),
            "q": fn([], [], abort),
            "r": fn([i32], [], abort),
            "s": fn([i32, i32, i32, i32, i32], [i32], host_call, True),
            "t": fn([i32, i32], [], lambda rt, ref: None),
        }
