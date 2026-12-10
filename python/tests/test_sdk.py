"""The Python SDK: the conformance suite, parity with the Node host, and the Python-only edges."""

from __future__ import annotations

import asyncio
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(ROOT / "examples" / "notes"))

import conformance_runner  # noqa: E402
import graft  # noqa: E402

COUNT = "export const needs = [\"x.count\"];\nexport const commands = { go: (i) => graft.x.count(i) };"


def run(coro):
    return asyncio.run(coro)


class Conformance(unittest.TestCase):
    def test_every_must_case_passes(self):
        results = run(conformance_runner.run_suite())
        failures = [f"{c['file']} › {c['name']}: {reason}" for c, ok, reason in results
                    if not ok and c.get("level") != "should"]
        self.assertEqual(failures, [])
        self.assertGreaterEqual(len(results), 87)


class NodeParity(unittest.TestCase):
    def test_graft_md_and_contract_match_the_node_host(self):
        import json

        from app import notes

        notes_dir = ROOT / "examples" / "notes"
        self.assertEqual(notes.describe(), (notes_dir / "GRAFT.md").read_text("utf-8"))
        self.assertEqual(json.dumps(notes.contract, indent=2, ensure_ascii=False) + "\n",
                         (notes_dir / "graft.json").read_text("utf-8"))

    def test_the_wasm_is_the_one_node_runs(self):
        import hashlib

        from graft import _quickjs

        node_copy = ROOT / "node_modules" / "@jitl" / "quickjs-wasmfile-release-sync" / "dist" / "emscripten-module.wasm"
        ours = hashlib.sha256(_quickjs.WASM.read_bytes()).hexdigest()
        self.assertEqual(ours, _quickjs.WASM_SHA256)
        if node_copy.exists():
            self.assertEqual(ours, hashlib.sha256(node_copy.read_bytes()).hexdigest())


class Capabilities(unittest.TestCase):
    def surface(self, run_fn, **extra):
        return graft.surface(name="T", capabilities={
            "x.count": {"does": "Count.", "scope": "x", "input": {"n": "number?"}, "run": run_fn}}, **extra)

    async def call(self, s, value=None):
        f = await s.install(COUNT, user="ana", grant=["x"])
        try:
            return await f.run("go", value or {})
        finally:
            f.uninstall()

    def test_sync_and_async_capabilities_both_work(self):
        async def later(value, who):
            await asyncio.sleep(0)
            return value["n"] * 2

        self.assertEqual(run(self.call(self.surface(lambda v, who: v["n"] + 1), {"n": 1})), 2)
        self.assertEqual(run(self.call(self.surface(later), {"n": 4})), 8)

    def test_who_names_the_user_and_the_feature_id(self):
        seen = []
        run(self.call(self.surface(lambda v, who: seen.append(who))))
        self.assertEqual(seen[0].user, "ana")
        self.assertTrue(seen[0].feature_id.startswith("f"))

    def test_capability_error_and_bare_exception_reach_the_feature(self):
        def refuse(v, who):
            raise graft.CapabilityError("Pick a smaller n")

        def plain(v, who):
            raise Exception("plain message")

        with self.assertRaisesRegex(graft.GraftError, "Pick a smaller n"):
            run(self.call(self.surface(refuse)))
        with self.assertRaisesRegex(graft.GraftError, "plain message"):
            run(self.call(self.surface(plain)))

    def test_other_exceptions_are_internal_errors_with_detail_in_the_audit_log(self):
        def broken(v, who):
            raise KeyError("db-password")

        s = self.surface(broken)
        with self.assertRaises(graft.GraftError) as caught:
            run(self.call(s))
        self.assertIn("internal error", str(caught.exception))
        self.assertNotIn("db-password", str(caught.exception))
        self.assertIn("db-password", s.audit_log[-1]["error"])

    def test_non_json_results_are_internal_errors(self):
        for bad in ({1, 2}, float("nan"), object()):
            with self.subTest(bad=repr(bad)), self.assertRaisesRegex(graft.GraftError, "internal error"):
                run(self.call(self.surface(lambda v, who, bad=bad: bad)))


class Surfaces(unittest.TestCase):
    def test_misconfigured_surfaces_say_what_to_fix(self):
        ok = {"does": "x", "run": lambda v, w: None}
        for capabilities, words in [
            ({"bad name": ok}, "notes.list"),
            ({"storage.wipe": ok}, "built in"),
            ({"x.y": {"run": lambda v, w: None}}, "does"),
            ({"x.y": {"does": "x"}}, "run"),
            ({"x.y": {**ok, "input": {"a": "strng"}}}, "strng"),
        ]:
            with self.subTest(words=words), self.assertRaisesRegex(graft.GraftError, words):
                graft.surface(name="T", capabilities=capabilities)
        with self.assertRaisesRegex(graft.GraftError, "memory_mb"):
            graft.surface(name="T", limits={"memoryMB": 8})

    def test_an_async_store_object_works(self):
        class Store:
            def __init__(self):
                self.data = {}

            async def get(self, key):
                return self.data.get(key)

            async def set(self, key, text):
                self.data[key] = text

        store = Store()
        s = graft.surface(name="T", store=store)
        source = "export const commands = { put: () => graft.storage.set({ key: \"k\", value: 1 }), get: () => graft.storage.get({ key: \"k\" }) };"

        async def go():
            f = await s.install(source, user="u", name="n")
            await f.run("put")
            return await f.run("get")

        self.assertEqual(run(go()), 1)
        self.assertEqual(len(store.data), 1)

    def test_give_back_describes_real_use(self):
        s = graft.surface(name="T", capabilities={"x.count": {"does": "Count.", "scope": "x", "input": {"n": "number?"},
                                                             "run": lambda v, w: 1}})

        async def go():
            f = await s.install("export const name = \"Counter\";\n" + COUNT, user="u", grant=["x"])
            await f.run("go", {})
            return f.give_back(why="Counting matters.")

        text = run(go())
        self.assertIn("# Feature proposal: Counter", text)
        self.assertIn("| `x.count` | `x` | 1 | 0 |", text)
        self.assertIn("**Why:** Counting matters.", text)
        self.assertIn("command go ×1", text)

    def test_the_scheduler_starts_with_the_first_install_and_stops_on_close(self):
        s = graft.surface(name="T", schedule=True)

        async def go():
            await s.install("export const on = { \"every.day\": () => 1 };", user="u")
            running = s._clock is not None and not s._clock.done()
            s.close()
            return running, s._clock

        self.assertEqual(run(go()), (True, None))


class Commands(unittest.TestCase):
    def test_the_graft_md_template_installs_and_runs_with_its_declared_input(self):
        import re

        s = graft.surface(name="Notes", events={"note.saved": "Saved."}, capabilities={
            "notes.list": {"does": "List notes.", "scope": "notes:read", "run": lambda v, who: []}})
        template = re.search(r"```js\n(.*?)```", s.describe(), re.S).group(1)

        async def go():
            f = await s.install(template, user="u", grant=["notes:read"])
            [listed] = s.commands("u")
            self.assertEqual(listed["command"], "Do the thing")
            self.assertIsInstance(listed["does"], str)
            self.assertEqual(listed["input"], {"note": "string?"})
            self.assertEqual(await listed["run"]({"note": "x"}), [])
            with self.assertRaisesRegex(graft.GraftError, r'unknown field "notes".*It takes \{ note\?: string \}'):
                await f.run("Do the thing", {"notes": "x"})
            self.assertIn('"Do the thing" `{ note?: string }`', f.give_back())
            f.uninstall()

        run(go())


if __name__ == "__main__":
    unittest.main()
