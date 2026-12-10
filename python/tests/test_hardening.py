"""Regressions from the security review of the Python SDK (December 2026).

Each test reproduces a finding: a feature that could leak host memory, write
into the engine's own memory, cut off a capability halfway, or flood the log.
"""

from __future__ import annotations

import asyncio
import gc
import sys
import unittest
import weakref
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import graft  # noqa: E402
from graft import _quickjs  # noqa: E402


def run(coro):
    return asyncio.run(coro)


class Hardening(unittest.TestCase):
    def test_uninstalled_features_free_their_instance(self):
        live = weakref.WeakSet()
        real_init = _quickjs.QuickJS.__init__

        def tracking_init(vm, *args, **kwargs):
            real_init(vm, *args, **kwargs)
            live.add(vm)

        async def churn():
            s = graft.surface(name="T")
            for _ in range(30):
                f = await s.install("export const commands = { go: () => 1 };", user="u")
                await f.run("go")
                f.uninstall()

        _quickjs.QuickJS.__init__ = tracking_init
        try:
            run(churn())
        finally:
            _quickjs.QuickJS.__init__ = real_init
        gc.collect()
        self.assertLessEqual(len(live), 1)

    def test_a_full_instance_stops_the_feature_instead_of_writing_at_address_zero(self):
        source = """export const commands = {
          go: async () => {
            await graft.storage.set({ key: "k", value: "A".repeat(200000) });
            const hog = [];
            try { while (true) hog.push("x".repeat(100000) + hog.length); } catch {}
            return (await graft.storage.get({ key: "k" })).length;
          },
          ok: () => "ok",
        };"""

        async def go():
            s = graft.surface(name="T", limits={"ms": 4000, "memory_mb": 8})
            f = await s.install(source, user="u")
            with self.assertRaisesRegex(graft.GraftError, "stopped"):
                await asyncio.wait_for(f.run("go"), 3)
            with self.assertRaisesRegex(graft.GraftError, "stopped"):
                await f.run("ok")
            other = await s.install("export const commands = { ok: () => \"ok\" };", user="u")
            return await other.run("ok")

        self.assertEqual(run(go()), "ok")

    def test_a_stack_overflow_stops_the_feature_and_the_host_keeps_serving(self):
        async def go():
            s = graft.surface(name="T")
            f = await s.install("export const commands = { r: () => { const f = (n) => f(n + 1); return f(0); } };", user="u")
            with self.assertRaisesRegex(graft.GraftError, "stack"):
                await f.run("r")
            other = await s.install("export const commands = { ok: () => 2 };", user="u")
            return await other.run("ok")

        self.assertEqual(run(go()), 2)

    def test_a_capability_in_flight_finishes_when_its_feature_times_out(self):
        books = {"debit": 0, "credit": 0}

        async def transfer(value, who):
            books["debit"] += 1
            await asyncio.sleep(0.3)
            books["credit"] += 1
            return "done"

        async def go():
            s = graft.surface(name="T", limits={"ms": 100},
                              capabilities={"bank.transfer": {"does": "Move money.", "scope": "bank", "run": transfer}})
            f = await s.install("export const needs = [\"bank.transfer\"];\n"
                                "export const commands = { go: () => graft.bank.transfer({}) };", user="u", grant=["bank"])
            with self.assertRaisesRegex(graft.GraftError, "Timed out"):
                await f.run("go")
            await asyncio.sleep(0.5)

        run(go())
        self.assertEqual(books, {"debit": 1, "credit": 1})

    def test_log_entries_stay_small(self):
        async def go():
            s = graft.surface(name="T")
            f = await s.install("export const commands = { go: () => { const big = \"x\".repeat(1000000); "
                                "for (let i = 0; i < 5; i++) __graft_log(big, big); } };", user="u")
            await f.run("go")
            return f.logs

        logs = run(go())
        self.assertEqual(len(logs), 5)
        self.assertTrue(all(len(e["level"]) <= 20 and len(e["text"]) <= 1001 for e in logs))

    def test_big_integers_arrive_as_javascript_numbers(self):
        seen = []

        async def go():
            s = graft.surface(name="T", capabilities={"x.n": {"does": "n", "scope": "x", "input": {"n": "number"},
                                                             "run": lambda v, w: seen.append(v["n"]) or v["n"]}})
            f = await s.install("export const needs = [\"x.n\"];\nexport const commands = { go: () => graft.x.n({ n: 2 ** 60 }) };",
                                user="u", grant=["x"])
            return await f.run("go")

        self.assertEqual(float(run(go())), 2.0**60)
        self.assertIsInstance(seen[0], float)


if __name__ == "__main__":
    unittest.main()
