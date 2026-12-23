"""What conformance/cases/causes.json can't show: when a cause ends, and what an app's own code sees. test/causes.test.js
is the same for Node."""

from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import graft  # noqa: E402
from graft import _cause  # noqa: E402

LISTENS = 'export const needs = ["item.add"]; export const on = { "item.added": () => "heard" }; ' \
          "export const commands = { go: () => graft.item.add({}) };"


class Causes(unittest.TestCase):
    def app(self, add, **more):
        return graft.surface(name="S", events={"item.added": "Added."},
                             capabilities={"item.add": {"does": "Add.", "scope": "i", "run": add}}, **more)

    def test_a_cause_holds_a_moment_after_its_call_and_not_for_what_the_call_started_for_good(self):
        now, seen = [0.0], []

        async def look(times):
            for _ in range(times):
                await asyncio.sleep(0.002)
                seen.append(len(_cause.cause_now().chain))

        async def go():
            with _cause.caused_by(_cause.Cause(("f",))):
                task = asyncio.create_task(look(30))
                now[0] = 1000.0
                await asyncio.sleep(0.01)
            for later, count in ((_cause.LINGERS - 1, 1), (_cause.LINGERS + 1, 0)):
                now[0] = 1000.0 + later
                await asyncio.sleep(0.015)
                self.assertEqual(seen[-1], count)
            await task

        with mock.patch.object(_cause, "time", mock.Mock(monotonic=lambda: now[0])):
            asyncio.run(go())

    def test_a_blocking_capability_that_emits_from_a_thread_keeps_the_cause(self):
        heard = []

        async def go():
            loop = asyncio.get_running_loop()

            def blocking(user):
                return asyncio.run_coroutine_threadsafe(s.emit("item.added", {}, user=user), loop).result(5)

            async def add(value, who):
                heard.extend(d["id"] for d in await asyncio.to_thread(blocking, who.user))

            s = self.app(add)
            f = await s.install(LISTENS, user="u", grant=["i"])
            g = await s.install('export const on = { "item.added": () => 1 };', user="u")
            await f.run("go")
            return g.id

        self.assertEqual([asyncio.run(go())], heard)

    def test_an_async_audit_callback_runs_and_its_failure_is_ignored(self):
        seen, unhandled = [], []

        async def audit(entry):
            await asyncio.sleep(0)
            if entry["capability"] == "item.add":
                seen.append(await s.emit("item.added", {}, user=entry["user"]))
            raise ValueError("the audit table is down")

        async def go():
            asyncio.get_running_loop().set_exception_handler(lambda loop, context: unhandled.append(context))
            f = await s.install(LISTENS, user="u", grant=["i"])
            await f.run("go")
            await asyncio.sleep(0.05)

        s = self.app(lambda value, who: 1, audit=audit)
        asyncio.run(go())
        self.assertEqual((seen, unhandled), ([[]], []))

    def test_an_install_saved_after_a_newer_one_of_its_name_takes_a_newer_id_so_exactly_one_stays(self):
        saved = {}

        class Store:
            def __init__(self, held=None):
                self.held = held

            async def get(self, key):
                return saved.get(key)

            async def set(self, key, text):
                saved[key] = text

            async def swap(self, key, old, new):
                if self.held and key == '["installs","u"]':
                    await self.held.wait()
                if saved.get(key) != old:
                    return False
                saved[key] = new
                return True

        async def go():
            held = asyncio.Event()
            a, b = graft.surface(name="S", store=Store(held)), graft.surface(name="S", store=Store())
            code = "export const commands = {};"
            first = asyncio.create_task(a.install(code, user="u", name="digest"))
            await asyncio.sleep(0.02)
            second = await b.install(code, user="u", name="digest")
            held.set()
            late = await first
            await b.sync("u")
            return second.id, late.id, [f.id for f in a.features("u")], b.features("u")

        self.assertEqual(asyncio.run(go()), ("f2", "f3", ["f3"], []))


if __name__ == "__main__":
    unittest.main()
