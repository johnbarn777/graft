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
