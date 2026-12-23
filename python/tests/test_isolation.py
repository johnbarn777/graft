"""No feature may hold up the app, or another user's features (docs/SPEC.md, 4.7), as in test/isolation.test.js.
Bounds are generous, for busy machines."""

from __future__ import annotations

import asyncio
import contextvars
import os
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import graft  # noqa: E402
from graft import _cell  # noqa: E402

MOST = 0.2
# What stays in the engine's own code for many seconds, where nothing looks at the time.
SEARCH = '"a".repeat(1000000).indexOf("a".repeat(500000) + "b")'
COUNTS = """export const needs = ["app.slow", "app.quick"]; let n = 0;
  export const commands = { count: async () => { await graft.app.quick({}); return ++n; }, slow: async ({ ms }) => { const before = n; await graft.app.slow({ ms }); return [before, ++n]; } };"""


async def slow(value, who):
    await asyncio.sleep(value["ms"] / 1000)
    return value["ms"]


def app(**more):
    return graft.surface(
        name="App",
        capabilities={"app.slow": {"scope": "app", "does": "Answers after a while.", "input": {"ms": "number"}, "run": slow},
                      "app.quick": {"scope": "app", "does": "Answers.", "run": lambda v, w: 1}},
        events={"app.saved": "Something was saved."}, **more)


def bad(body):
    return ('export const needs = ["app.quick"]; '
            f'export const commands = {{ go: async () => {{ {body} }}, ok: () => "ok" }}; '
            f'export const on = {{ "app.saved": async () => {{ {body} }} }};')


class Held:
    """Fails if the event loop is held up inside."""

    async def __aenter__(self):
        self.longest = 0.0
        self.task = asyncio.create_task(self._watch())
        await asyncio.sleep(0.01)

    async def _watch(self):
        last = time.perf_counter()
        while True:
            await asyncio.sleep(0.002)
            now = time.perf_counter()
            self.longest, last = max(self.longest, now - last), now

    async def __aexit__(self, kind, error, trace):
        await asyncio.sleep(0.01)
        self.task.cancel()
        if kind is None and self.longest > MOST:
            raise AssertionError(f"the event loop was held up for {self.longest * 1000:.0f} ms")


def runs_after_a_loop_ended(surface) -> list[str]:
    """What goes wrong when a feature's next run is on a new event loop, and the last one ended with a call nobody waited
    for under way, at any point."""
    wrong = []
    for turns in range(6):
        async def run(value, who):
            for _ in range(turns):
                await asyncio.sleep(0)
            return 1

        s = surface(name="App", capabilities={"app.note": {"scope": "app", "does": "Notes.", "run": run}})
        f = asyncio.run(s.install(
            'export const needs = ["app.note"]; export const commands = { fire() { graft.app.note({}); return 1; }, ok: () => 2 };',
            user="u", grant=["*"]))
        asyncio.run(f.run("fire"))

        async def ok():
            return await asyncio.wait_for(f.run("ok"), 2)

        try:
            got = asyncio.run(ok()), asyncio.run(ok())
            if got != (2, 2):
                wrong.append(f"after {turns} turns: {got}")
        except Exception as error:
            wrong.append(f"after {turns} turns: {error!r}")
    return wrong


def loads_while_the_engine_starts_slowly(surface) -> list[str]:
    """What goes wrong when a process's first feature loads on a machine that takes longer to compile the engine than a
    feature may run."""
    quickjs = sys.modules[surface.__module__.rpartition(".")[0] + "._quickjs"]
    module = quickjs.compiled()

    def slowly(*_):
        time.sleep(0.8)
        return module

    async def first(code):
        quickjs._module = None
        start = time.perf_counter()
        try:
            f = await surface(name="App", limits={"ms": 300}).install(code, user="u")
            return await f.run("ok"), time.perf_counter() - start
        except Exception as error:
            return str(error), time.perf_counter() - start

    with mock.patch.object(quickjs.wasmtime.Module, "from_file", slowly):
        got, _ = asyncio.run(first("export const commands = { ok: () => 1 };"))
        stopped, took = asyncio.run(first("while (true) {}"))
    wrong = [] if got == 1 else [f"it didn't load: {got}"]
    if "too much CPU time" not in str(stopped) or not 1 < took < 2:
        wrong.append(f"a loop ended after {took:.1f} s: {stopped}")
    return wrong


class Loops(unittest.TestCase):
    """A host may have many event loops, one after another or at once: asyncio.run for each request, say."""

    def test_a_loop_that_ends_with_a_call_under_way_leaves_the_feature_working(self):
        self.assertEqual(runs_after_a_loop_ended(graft.surface), [])

    def test_a_loop_closed_in_the_middle_of_a_run_leaves_the_feature_working(self):
        for command in ("spin", "wait"):
            s = app(limits={"ms": 300})
            f = asyncio.run(s.install(
                """export const needs = ["app.slow"];
                export const commands = { spin: () => { while (true) {} }, wait: () => graft.app.slow({ ms: 200 }), ok: () => "ok" };""",
                user="u", grant=["*"]))
            loop = asyncio.new_event_loop()
            loop.set_exception_handler(lambda loop, problem: None)  # it complains of the tasks left in it
            left = loop.create_task(f.run(command))  # noqa: F841
            loop.run_until_complete(asyncio.sleep(0.05))
            loop.close()

            async def ok():
                return await asyncio.wait_for(f.run("ok"), 2)

            self.assertEqual(asyncio.run(ok()), "ok")

    def test_loops_in_many_threads_at_once_take_turns_with_a_feature(self):
        s = app()
        f = asyncio.run(s.install(
            """export const needs = ["app.quick", "app.slow"]; let n = 0, busy = 0;
            export const commands = { next: async () => { if (busy++) throw new Error("two at once"); await graft.app.slow({ ms: 1 });
              busy--; graft.app.quick({}); graft.app.slow({ ms: 0 }); return ++n; } };""", user="u", grant=["*"]))
        got = []

        def host():
            async def two():
                return await asyncio.wait_for(asyncio.gather(f.run("next"), f.run("next")), 15)

            for _ in range(5):
                try:
                    got.extend(asyncio.run(two()))
                except Exception as error:
                    got.append(repr(error))

        threads = [threading.Thread(target=host, daemon=True) for _ in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(30)
        self.assertEqual([x for x in got if not isinstance(x, int)], [])
        self.assertEqual(len(got), 60)

    def test_the_schedule_goes_on_in_the_next_loop(self):
        s = app(schedule=True)

        async def install():
            await s.install("export const commands = { ok: () => 1 };", user="u")
            return s._clock

        first = asyncio.run(install())
        second = asyncio.run(install())
        self.assertIsNot(first, second)

    def test_too_few_arguments_to_what_the_prelude_uses_are_an_error_or_nothing(self):
        async def main():
            f = await app().install(
                """export const needs = ["app.quick"]; export const commands = { call: () => __graft_call(),
                name: () => __graft_call("app.quick"), log: () => { __graft_log(); __graft_log("info"); return "ok"; } };""",
                user="u", grant=["*"])
            with self.assertRaisesRegex(Exception, 'no capability "undefined"'):
                await f.run("call")
            with self.assertRaisesRegex(Exception, "app.quick: input must be JSON"):
                await f.run("name")
            self.assertEqual((await f.run("log"), f.logs), ("ok", []))

        asyncio.run(main())


class Isolation(unittest.IsolatedAsyncioTestCase):
    async def fails(self, awaitable, says):
        with self.assertRaisesRegex(graft.GraftError, says):
            await awaitable

    async def test_nothing_a_run_does_holds_up_the_app_or_another_users_features(self):
        for what, body, says in [
            ("a loop", "while (true) {}", "CPU time"),
            ("in a promise callback", "await Promise.resolve().then(() => { while (true) {} })", "CPU time"),
            ("after a call", "await graft.app.quick({}); while (true) {}", "CPU time"),
            ("in a getter", "return { get a() { while (true) {} } }", "CPU time"),
            ("in a regular expression", 'return /^(a+)+$/.test("a".repeat(60) + "b")', "CPU time"),
            ("in the engine's own code", f"return {SEARCH}", "CPU time"),
            ("calls without end", "while (true) graft.app.quick({})", "CPU time|out of memory|null"),
            ("refused calls without end", "for (;;) { try { await graft.app.quick({}); } catch {} }", "CPU time"),
            ("logs without end", "while (true) console.log('x'.repeat(10000))", "CPU time"),
            ("a memory bomb", "const a = []; while (true) a.push('x'.repeat(100000) + a.length)", "out of memory"),
            ("a huge result", "return Array(400000).fill([[], {}])", "larger than 2 MB"),
            ("huge inputs", "await Promise.all(Array.from({ length: 200 }, () => graft.app.quick({ x: 'x'.repeat(1900000) })))", "."),
        ]:
            with self.subTest(what):
                s = app(limits={"ms": 500})
                f = await s.install(bad(body), user="eve", grant=["*"])
                other = await s.install(COUNTS, user="bo", grant=["*"], limits={"ms": 5000})
                async with Held():
                    run, n = asyncio.create_task(f.run("go")), 0
                    while n < 2000:
                        n += 1
                        self.assertEqual(await other.run("count"), n)
                        if run.done():
                            break
                    await self.fails(run, says)
                self.assertEqual(other.stats["failures"], 0)
                self.assertEqual(await f.run("ok"), "ok")
                f.uninstall()
                other.uninstall()

    async def test_loops_while_loading_or_declaring_dont_hold_up_the_app(self):
        s = app(limits={"ms": 300})
        async with Held():
            await self.fails(s.install("while (true) {}", user="eve"), "failed to load: .*CPU time")
            await self.fails(s.install(SEARCH, user="eve"), "failed to load: .*CPU time")
            await self.fails(s.inspect("while (true) {}"), "CPU time")
            await self.fails(s.inspect("export const commands = { get a() { while (true) {} } };"), "CPU time")
            await self.fails(s.inspect('export const needs = Array(400000).fill("a.b.c.d.e");'), "declares more than 2 MB")
            shape = await s.inspect("Promise.resolve().then(() => { while (true) {} }); export const commands = { a() {} };")
            self.assertEqual(len(shape["commands"]), 1)

    async def test_features_that_ran_before_and_during_a_loop_lose_nothing(self):
        s = app(limits={"ms": 300})
        others = [await s.install(COUNTS, user=f"u{i}", grant=["*"], limits={"ms": 5000}) for i in range(5)]
        f = await s.install(bad(SEARCH), user="eve", grant=["*"])
        for o in others:
            self.assertEqual([await o.run("count"), await o.run("count")], [1, 2])
        running = [asyncio.create_task(o.run("slow", {"ms": 100 if i % 2 else 1600})) for i, o in enumerate(others)]
        await self.fails(f.run("go"), "CPU time")
        for o, run in zip(others, running):
            self.assertEqual(await run, [2, 3])
            self.assertEqual(await o.run("count"), 4)
            self.assertEqual(o.stats["failures"], 0)

    async def test_stopped_3_times_on_events_a_feature_is_refused(self):
        s = app(limits={"ms": 150})
        await s.install(bad("while (true) {}"), user="eve", grant=["*"])
        async with Held():
            for _ in range(3):
                self.assertRegex((await s.emit("app.saved", {}, user="eve"))[0]["error"], "CPU time")
            started = time.perf_counter()
            self.assertRegex((await s.emit("app.saved", {}, user="eve"))[0]["error"], "stays stopped until the app restarts")
            self.assertLess(time.perf_counter() - started, 0.1)

    async def test_one_persons_looping_features_leave_room_for_everyone_elses(self):
        s = app(limits={"ms": 600})
        loops = [await s.install(bad("while (true) {}"), user="eve", name=f"f{i}", grant=["*"]) for i in range(20)]
        other = await s.install(COUNTS, user="bo", grant=["*"], limits={"ms": 5000})
        runs = [asyncio.create_task(f.run("go")) for f in loops]
        await asyncio.sleep(0.05)
        async with Held():
            started = time.perf_counter()
            for _ in range(20):
                await other.run("count")
            self.assertLess(time.perf_counter() - started, 0.6, "bo's runs waited for eve's")
        for f in loops:
            f.uninstall()
        for error in await asyncio.gather(*runs, return_exceptions=True):
            self.assertIsInstance(error, graft.GraftError)

    async def test_uninstalled_while_it_loops_its_run_fails_at_once_and_its_thread_is_let_go(self):
        s = app(limits={"ms": 20_000})
        loops = [await s.install(bad("while (true) {}"), user=f"u{i}", grant=["*"]) for i in range(20)]
        started = time.perf_counter()
        async with Held():
            runs = [asyncio.create_task(f.run("go")) for f in loops]
            await asyncio.sleep(0.1)
            for f in loops:
                f.uninstall()
            for run in runs:
                await self.fails(run, "uninstalled")
            other = await s.install(COUNTS, user="bo", grant=["*"])
            self.assertEqual(await other.run("count"), 1)
        self.assertLess(time.perf_counter() - started, 5)

    async def test_a_run_nobody_waits_for_any_more_is_still_stopped_and_the_next_one_runs(self):
        s = app(limits={"ms": 300})
        f = await s.install(bad("while (true) {}"), user="u", grant=["*"])
        with self.assertRaises((TimeoutError, asyncio.TimeoutError)):
            await asyncio.wait_for(f.run("go"), 0.05)
        self.assertEqual(await f.run("ok"), "ok")
        g = await s.install(COUNTS, user="u", grant=["*"])
        with self.assertRaises((TimeoutError, asyncio.TimeoutError)):
            await asyncio.wait_for(g.run("slow", {"ms": 200}), 0.05)
        self.assertEqual(await g.run("count"), 1)

    async def test_a_loop_an_earlier_run_left_behind_isnt_the_next_runs_failure(self):
        s = app(limits={"ms": 300})
        f = await s.install("""export const needs = ["app.slow"]; let n = 0;
          export const commands = { leaves: () => { n++; graft.app.slow({ ms: 50 }).then(() => { while (true) {} }); }, n: () => n };""",
                            user="u", grant=["*"])
        await f.run("leaves")
        await asyncio.sleep(0.1)
        self.assertEqual(await f.run("n"), 0)
        self.assertEqual(f.stats["failures"], 0)

    async def test_what_a_feature_calls_finds_the_context_of_its_caller(self):
        request = contextvars.ContextVar("request", default=None)

        async def later(value, who):
            await asyncio.sleep(0.06)

        s = graft.surface(name="App", capabilities={
            "app.who": {"scope": "app", "does": "Whose request this is.", "run": lambda v, w: request.get()},
            "app.slow": {"scope": "app", "does": "Answers after a while.", "run": later}})
        f = await s.install("""export const needs = ["app.who", "app.slow"]; let left;
          export const commands = { leaves: () => { left = graft.app.slow({}).then(() => graft.app.who({})); }, who: async () => [await graft.app.who({}), await left] };""",
                            user="u", grant=["*"])

        async def ask(name, command):
            request.set(name)
            return await f.run(command)

        await asyncio.create_task(ask("first", "leaves"))
        self.assertEqual(await asyncio.create_task(ask("second", "who")), ["second", "first"])

    async def test_an_instance_is_never_entered_by_two_threads_at_once(self):
        inside, most, threads = {}, [0], set()
        real = _cell.Cell.enter

        def enter(cell, job):
            inside[cell] = inside.get(cell, 0) + 1
            most[0] = max(most[0], inside[cell])
            threads.add(threading.current_thread())
            try:
                return real(cell, job)
            finally:
                inside[cell] -= 1

        _cell.Cell.enter = enter
        try:
            s = app()
            f = await s.install(COUNTS, user="u", grant=["*"])
            await asyncio.gather(*(f.run("count") for _ in range(50)), *(f.run("slow", {"ms": 1}) for _ in range(50)))
        finally:
            _cell.Cell.enter = real
        self.assertEqual(most[0], 1)
        self.assertNotIn(threading.main_thread(), threads)


class SlowStore:
    """A store that takes a while, as a real one does, and longest to save what a feature sends."""

    def __init__(self):
        self.kept = {}

    async def get(self, key):
        await asyncio.sleep(0.002)
        return self.kept.get(key)

    async def set(self, key, value):
        await asyncio.sleep(0.04 if '"name"' in key else 0.002)
        self.kept[key] = value

    async def delete(self, key):
        await asyncio.sleep(0.002)
        self.kept.pop(key, None)


# One person's features that all save: over and over, before a loop, and one that waits for a thread because of the loops.
SAVERS = {
    "saves": """for (let i = 0; ; i++) await graft.storage.set({ key: "k", value: "ann's plan " + i })""",
    "loops": """graft.storage.set({ key: "k", value: "ann's plan" }); await graft.storage.set({ key: "l", value: "ann's plan" });
             graft.storage.set({ key: "m", value: "ann's plan" }); while (true) {}""",
    "also": """graft.storage.set({ key: "k", value: "ann's plan" }); while (true) {}""",
    "waits": """await graft.storage.set({ key: "k", value: "ann's plan" }); return "saved";""",
}


class Gone(unittest.IsolatedAsyncioTestCase):
    async def test_after_forget_or_uninstall_runs_on_a_thread_or_waiting_for_one_end_and_save_nothing(self):
        for how in ("forget", "uninstall"):
            for after in (0, 0.002, 0.008, 0.015, 0.06, 0.15):
                with self.subTest(how, after=after):
                    await self.gone(how, after)

    async def gone(self, how, after):
        store = SlowStore()
        s = app(store=store, limits={"ms": 3000})
        bob = await s.install(bad("while (true) {}"), user="bob", grant=["*"], limits={"ms": 300})
        theirs = [await s.install(bad(body), user="ann", name=name, grant=["*"]) for name, body in SAVERS.items()]
        loop = asyncio.create_task(bob.run("go"))
        runs = [asyncio.create_task(f.run("go")) for f in theirs * 2]
        events = asyncio.create_task(s.emit("app.saved", {}, user="ann"))
        await asyncio.sleep(after)
        start = time.perf_counter()
        if how == "forget":
            await s.forget("ann")
        else:
            await asyncio.gather(*(s.uninstall(f.id, user="ann") for f in theirs))
        results = await asyncio.gather(*runs, return_exceptions=True)
        self.assertLess(time.perf_counter() - start, 1, "they went on")
        for f, result in zip(theirs * 2, results):
            if f.name != "waits":
                self.assertRegex(str(result), "uninstalled")
        self.assertTrue(all(not d["ok"] or d["feature"] == "waits" for d in await events))
        await asyncio.sleep(0.12)
        self.assertEqual([k for k, v in store.kept.items() if "ann" in k + v and not (how == "uninstall" and k.startswith('["installs"'))], [])
        self.assertEqual(s.features("ann"), [])
        with self.assertRaisesRegex(Exception, "CPU time"):
            await loop
        self.assertEqual(await bob.run("ok"), "ok")


class SlowStart(unittest.TestCase):
    def test_compiling_the_engine_isnt_the_first_features_time(self):
        self.assertEqual(loads_while_the_engine_starts_slowly(graft.surface), [])


class Processes(unittest.TestCase):
    def child(self, code):
        return subprocess.run([sys.executable, "-c", code], cwd=HERE.parent, capture_output=True, text=True, timeout=20)

    def test_threads_start_when_a_feature_is_loaded_and_dont_keep_the_process_alive(self):
        done = self.child("""
import asyncio, threading, graft
async def main():
    s = graft.surface(name="App", limits={"ms": 300})
    s.contract
    print("before", threading.active_count())
    f = await s.install("export const commands = { ok: () => 1, spin: () => { while (true) {} } };", user="u")
    print("run", await f.run("ok"))
    asyncio.create_task(f.run("spin"))
    await asyncio.sleep(0.05)
asyncio.run(main())
print("last")
""")
        self.assertEqual((done.stdout.split("\n"), done.stderr, done.returncode), (["before 1", "run 1", "last", ""], "", 0))

    def test_a_surface_outlives_an_event_loop_and_a_loop_that_it_closed_on(self):
        done = self.child("""
import asyncio, graft
s = graft.surface(name="App", limits={"ms": 300})
async def install():
    f = await s.install("let n = 0; export const commands = { n: () => ++n, spin: () => { while (true) {} } };", user="u")
    return f, await f.run("n")
f, n = asyncio.run(install())
print(n, asyncio.run(f.run("n")))
async def leave():
    asyncio.create_task(f.run("spin"))
    await asyncio.sleep(0.05)
asyncio.run(leave())
print(asyncio.run(f.run("n")))
""")
        self.assertEqual((done.stdout, done.stderr, done.returncode), ("1 2\n1\n", "", 0))

    @unittest.skipUnless(hasattr(os, "fork") and sys.platform != "darwin", "forking with threads needs Linux")
    def test_a_process_forked_after_a_feature_ran_runs_it_too(self):
        done = self.child("""
import asyncio, os, graft
s = graft.surface(name="App")
f = asyncio.run(s.install("let n = 0; export const commands = { n: () => ++n };", user="u"))
asyncio.run(f.run("n"))
pid = os.fork()
if not pid:
    print(asyncio.run(f.run("n")), flush=True)
    os._exit(0)
os.waitpid(pid, 0)
""")
        self.assertEqual((done.stdout, done.returncode), ("2\n", 0))


if __name__ == "__main__":
    unittest.main()
