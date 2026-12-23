"""The Python SDK: the conformance suite, parity with the Node host, and the Python-only edges."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import tempfile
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

    def test_a_surface_with_network_secrets_and_scheduling_renders_like_node(self):
        import json
        import shutil
        import subprocess

        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        spec = {
            "name": "Hub", "about": "A hub.", "version": "2.0.0", "network": ["api.example.com", "*.cdn.example.com"],
            "schedule": True, "events": {"thing.done": "A thing finished."},
            "secrets": {"key": {"domain": "api.example.com", "does": "Your Example API key."},
                        "token": {"domain": "api.example.com", "header": "X-Api-Key", "does": "A token."}},
            "capabilities": {
                "x.list": {"does": "List things.", "scope": "x:read", "input": {"q": "string?"}},
                "x.tag": {"does": "Tag things.", "scope": "x:write", "input": {
                    "type": "object", "required": ["tags"], "additionalProperties": {"type": "number", "maximum": 1e-7},
                    "properties": {"tags": {"type": "array", "items": {"$ref": "#/$defs/Tag"}, "minItems": 1},
                                   "kind": {"enum": ["a|b", 1.0, None], "description": "What `kind`,\n of | thing."}},
                    "$defs": {"Tag": {"type": "object", "properties": {"name": {"type": "string"},
                                                                      "in": {"$ref": "#/$defs/Tag"}}}}}},
                "x.big": {"does": "Takes a lot.", "scope": "x:write", "input": {
                    "type": "object", "properties": {f"field{i}": {"anyOf": [{"type": "integer", "default": 2.0},
                                                                            {"type": "null"}]} for i in range(12)}}}},
        }
        script = ("import { surface } from './src/index.js';\n"
                  "const spec = JSON.parse(process.argv[1]);\n"
                  "for (const c of Object.values(spec.capabilities)) c.run = () => null;\n"
                  "const s = surface(spec); s.close();\n"
                  "process.stdout.write(JSON.stringify({ md: s.describe(), contract: s.contract }));")
        out = subprocess.run([node, "--input-type=module", "-e", script, json.dumps(spec)], cwd=ROOT,
                             capture_output=True, text=True, check=True).stdout
        theirs = json.loads(out)
        for c in spec["capabilities"].values():
            c["run"] = lambda v, who: None
        ours = graft.surface(**spec)
        self.assertEqual(ours.describe(), theirs["md"])
        self.assertEqual(ours.contract, theirs["contract"])

    def test_a_surface_with_before_hooks_approvals_and_developer_mode_renders_like_node(self):
        import json
        import shutil
        import subprocess

        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        spec = {
            "name": "Desk", "schedule": True, "events": {"ticket.opened": "A ticket was opened. Payload: { id }."},
            "before": {"ticket.close": {"means": "A ticket is about to close.", "scope": "t:write",
                                        "changes": {"reason": "string"}}},
            "capabilities": {"t.delete": {"does": "Delete a ticket.", "scope": "t:write", "effect": "destructive",
                                          "input": {"id": "string"}}},
        }
        script = ("import { surface } from './src/index.js';\n"
                  "const spec = JSON.parse(process.argv[1]);\n"
                  "for (const c of Object.values(spec.capabilities)) c.run = () => null;\n"
                  "const out = {};\n"
                  "for (const dev of [false, true]) {\n"
                  "  const s = surface({ ...spec, ...(dev && { devMode: () => null }) }); s.close();\n"
                  "  out[dev] = { md: s.describe(), contract: s.contract };\n"
                  "}\n"
                  "process.stdout.write(JSON.stringify(out));")
        theirs = json.loads(subprocess.run([node, "--input-type=module", "-e", script, json.dumps(spec)], cwd=ROOT,
                                           capture_output=True, text=True, check=True).stdout)
        for c in spec["capabilities"].values():
            c["run"] = lambda v, who: None
        for dev in (False, True):
            ours = graft.surface(**spec, **({"dev_mode": lambda: None} if dev else {}))
            ours.close()
            self.assertEqual(ours.describe(), theirs[str(dev).lower()]["md"])
            self.assertEqual(ours.contract, theirs[str(dev).lower()]["contract"])

    def test_grafts_own_surface_renders_like_node_and_both_clis_print_it(self):
        import json
        import os
        import shutil
        import subprocess
        import tempfile

        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        spec = {"name": "Desk", "extensions": {"user": "admin", "network": ["logs.example.com"],
                                               "secrets": {"logs": {"domain": "logs.example.com", "does": "A log key.",
                                                                    "header": "X-Key"}}}}
        script = ("import { surface } from './src/index.js';\n"
                  "const s = surface(JSON.parse(process.argv[1])); s.close();\n"
                  "process.stdout.write(JSON.stringify({ md: s.extensions.describe(), contract: s.extensions.contract }));")
        theirs = json.loads(subprocess.run([node, "--input-type=module", "-e", script, json.dumps(spec)], cwd=ROOT,
                                           capture_output=True, text=True, check=True).stdout)
        ours = graft.surface(**spec)
        ours.close()
        self.assertEqual(ours.extensions.describe(), theirs["md"])
        self.assertEqual(ours.extensions.contract, theirs["contract"])

        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            (folder / "graft.dev.js").write_text(
                f"import {{ surface }} from {json.dumps((ROOT / 'src' / 'index.js').as_uri())};\n"
                f"export default surface({json.dumps(spec)});\n", "utf-8")
            (folder / "graft.dev.py").write_text(f"import graft\napp = graft.surface(**{spec!r})\n", "utf-8")
            env = {**os.environ, "PYTHONPATH": str(ROOT / "python")}
            outputs = {}
            for name, runner in (("js", [node, str(ROOT / "bin" / "graft.js")]), ("py", [sys.executable, "-m", "graft"])):
                for args in (["guide", "--extensions"], ["guide", "--other"]):
                    r = subprocess.run([*runner, *args, "--host", str(folder / f"graft.dev.{name}")], cwd=folder, env=env,
                                       capture_output=True, text=True)
                    outputs[(name, args[1])] = (r.returncode, r.stdout, r.stderr)
            self.assertEqual(outputs[("js", "--extensions")], (0, theirs["md"], ""))
            self.assertEqual(outputs[("py", "--extensions")], outputs[("js", "--extensions")])
            self.assertEqual(outputs[("py", "--other")], outputs[("js", "--other")])
            self.assertIn("remove --other", outputs[("js", "--other")][2])

    def test_graft_try_prints_what_the_node_cli_prints(self):
        import os
        import re
        import shutil
        import subprocess
        import sys

        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        notes_dir = ROOT / "examples" / "notes"
        env = {**os.environ, "PYTHONPATH": str(ROOT / "python")}

        def same(text):
            text = re.sub(r"\(\d+ms\)", "(Nms)", text)
            return re.sub(r'"ms": \d+', '"ms": N', text)

        runs = [
            ["try"],
            ["try", "features/todo-tagger.js", "Show my TODOs", "--emit", "note.saved",
             '{"id":"n1","title":"Launch plan","body":"TODO a. TODO b."}', "--run", "Show my TODOs"],
            ["try", "features/todo-tagger.js", "--emit", "note.saved", "{}", "--json"],
            ["try", "features/nosy.js", "--grant", "notes:read", "--run", "Read Bo's notes"],
            ["try", "features/todo-tagger.js", "--grant", "notes:read"],
            ["try", "features/todo-tagger.js", "--tick", "2027-01-01T21", "--run", "Nope"],
            ["try", "features/todo-tagger.js", "--frob"],
            ["try", "features/todo-tagger.js", "--call", "notes.list", "--call", "notes.get", '{"id":7}', "--call",
             "notes.nope", "--call", "notes.update", '{"id":"n1","title":"Renamed"}', "--run", "Show my TODOs",
             "--call", "notes.get", '{"id":"n1"}'],
            ["guide"],
            ["guide", "--extensions"],
            ["try", "--extensions"],
            ["try", "--extensions", "extensions/reviewed-writes.js", "--install", '{"file":"features/todo-tagger.js"}',
             "--install", '{"file":"features/nosy.js"}', "--app-run", '{"command":"Read Bo\'s notes"}', "--json"],
            ["try", "--extensions", "extensions/reviewed-writes.js", "--install", '{"file":"nowhere.js"}'],
        ]
        for args in runs:
            with self.subTest(args=args):
                js = subprocess.run([node, str(ROOT / "bin" / "graft.js"), *args], cwd=notes_dir,
                                    capture_output=True, text=True)
                py = subprocess.run([sys.executable, "-m", "graft", *args], cwd=notes_dir, env=env,
                                    capture_output=True, text=True)
                self.assertEqual(py.returncode, js.returncode, py.stderr)
                self.assertEqual(same(py.stdout), same(js.stdout))
                self.assertEqual(py.stderr, js.stderr)

    def test_a_developer_mode_that_fails_to_load_names_the_apps_own_file_and_line(self):
        with tempfile.TemporaryDirectory() as folder:
            at = Path(folder)
            (at / "db_broken.py").write_text("A = 1\n\nimport json\nB = json.loads('{')\n")
            (at / "typo_broken.py").write_text("A = 1\nB = }\n")
            dev = "import graft\ndef dev():\n    import db_broken\nsurface = graft.surface(name='App', dev_mode=dev)\n"
            for code, says in [("import db_broken\n", r"didn't load: .*\(\S*db_broken\.py:4\)"),
                               ("import typo_broken\n", r"didn't load: .*\(\S*typo_broken\.py:2\)"),
                               (dev, r"App's dev_mode failed: .*\(\S*db_broken\.py:4\)")]:
                (at / "graft.dev.py").write_text(code)
                ran = subprocess.run([sys.executable, "-m", "graft", "try"], cwd=folder, capture_output=True, text=True,
                                     env={**os.environ, "PYTHONPATH": str(HERE.parent), "PYTHONDONTWRITEBYTECODE": "1"})
                self.assertEqual(ran.returncode, 1)
                self.assertRegex(ran.stderr, says)

    def test_graft_new_writes_what_the_node_cli_writes(self):
        import os
        import shutil
        import subprocess
        import sys
        import tempfile

        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        notes_dir = ROOT / "examples" / "notes"
        env = {**os.environ, "PYTHONPATH": str(ROOT / "python")}
        with tempfile.TemporaryDirectory() as tmp:
            outputs = []
            for runner, name in (([node, str(ROOT / "bin" / "graft.js")], "js"), ([sys.executable, "-m", "graft"], "py")):
                folder = Path(tmp) / name
                folder.mkdir()
                r = subprocess.run([*runner, "new", "my-tagger.js", "--host", str(notes_dir / f"graft.dev.{name}")],
                                   cwd=folder, env=env, capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, r.stderr)
                outputs.append((r.stdout, (folder / "my-tagger.js").read_text("utf-8")))
            self.assertEqual(outputs[0], outputs[1])
            self.assertIn('export const name = "My tagger";', outputs[0][1])

    def test_a_long_guide_comes_in_the_parts_the_node_server_gives(self):
        import subprocess

        from graft._mcp import guide_parts

        guide = (ROOT / "examples/actual-budget/GRAFT.md").read_text()
        script = ('import { guideParts } from "./src/mcp.js"; import { readFileSync } from "node:fs";'
                  'console.log(JSON.stringify(guideParts(readFileSync("examples/actual-budget/GRAFT.md", "utf8"))))')
        node = subprocess.run(["node", "--input-type=module", "-e", script], cwd=ROOT,
                              capture_output=True, text=True, check=True)
        parts = guide_parts(guide)
        self.assertEqual(parts, json.loads(node.stdout))
        self.assertEqual("".join(parts), guide)
        self.assertGreater(len(parts), 1)

    def test_graft_mcp_answers_what_the_node_server_answers(self):
        import os
        import re
        import shutil
        import subprocess
        import sys
        import tempfile

        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        notes_dir = ROOT / "examples" / "notes"
        env = {**os.environ, "PYTHONPATH": str(ROOT / "python")}
        tagger = (notes_dir / "features" / "todo-tagger.js").read_text("utf-8")
        nosy = (notes_dir / "features" / "nosy.js").read_text("utf-8")

        def call(id, name, arguments=None):
            return {"jsonrpc": "2.0", "id": id, "method": "tools/call",
                    "params": {"name": name, **({"arguments": arguments} if arguments is not None else {})}}

        lines = [json.dumps(m) for m in [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "1999-01-01"}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
            call("g", "guide"),
            call("p", "guide", {"part": 2}),
            call(3, "try", {"code": tagger, "args": ["Show my TODOs", "--emit", "note.saved",
                                                    '{"id":"n1","title":"Plan","body":"TODO a. TODO b."}']}),
            call(4, "try", {}),
            call(5, "try", {"code": tagger, "args": ["--frob"]}),
            call(6, "try", {"code": nosy, "args": ["Read Bo's notes"], "extra": 1}),
            call(7, "request_install", {"code": tagger, "why": "Lists my TODOs."}),
            call(8, "request_install", {"code": nosy, "grant": ["notes:write"]}),
            call(9, "nope"),
            {"jsonrpc": "2.0", "id": 10, "method": "tools/call"},
            {"jsonrpc": "2.0", "id": 11, "method": "resources/list"},
            {"jsonrpc": "2.0", "id": 12, "method": "ping"},
        ]] + ["{oops", "[1]"]

        def same(text, folder):
            text = text.replace(str(folder), "FOLDER")
            text = re.sub(r"\(\d+ms\)", "(Nms)", text)
            return re.sub(r'"ms":\d+', '"ms":N', text)

        with tempfile.TemporaryDirectory() as tmp:
            outputs = []
            for name, runner in (("js", [node, str(ROOT / "bin" / "graft.js")]), ("py", [sys.executable, "-m", "graft"])):
                folder = Path(tmp).resolve() / name
                folder.mkdir()
                host = folder / f"graft.dev.{name}"
                host.write_text(
                    f"export {{ default }} from {json.dumps((notes_dir / 'graft.dev.js').as_uri())};\n" if name == "js"
                    else f"import sys\nsys.path.insert(0, {str(notes_dir)!r})\nfrom app import notes  # noqa: F401\n",
                    "utf-8")
                r = subprocess.run([*runner, "mcp", "--host", str(host)], cwd=folder, env=env, input="\n".join(lines) + "\n",
                                   capture_output=True, text=True)
                self.assertEqual(r.returncode, 0, r.stderr)
                files = {f.name: f.read_text("utf-8") for f in sorted((folder / "graft-requests").iterdir())}
                outputs.append((same(r.stdout, folder), r.stderr, files))
            self.assertEqual(outputs[0], outputs[1])
            self.assertEqual(len(outputs[0][0].splitlines()), 16)
            self.assertEqual(sorted(outputs[0][2]), ["todo-tagger.js", "todo-tagger.json", "todo-tagger.md"])
            self.assertEqual(outputs[0][2]["todo-tagger.js"], tagger)

    def test_deprecations_and_migration_briefs_read_like_nodes(self):
        import shutil
        import subprocess
        from graft._versions import migration_brief

        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        old = {
            "name": "Desk", "version": "1.4.0", "network": ["api.example.com", "b.example.com"],
            "secrets": {"key": {"domain": "b.example.com", "does": "A key."}, "left": {"domain": "b.example.com", "does": "Left."}},
            "events": {"ticket.opened": {"means": "A ticket was opened.", "deprecated": "Use ticket.made"}, "ticket.made": "Made."},
            "before": {"ticket.close": {"means": "About to close.", "scope": "t:write", "changes": {"reason": "string", "by": "string"}},
                       "ticket.drop": {"means": "About to drop.", "deprecated": "Use ticket.close"}},
            "capabilities": {
                "t.add": {"does": "Add — a ticket.", "scope": "t:write", "input": {"title": "string", "cost": "number?"},
                          "deprecated": "Use t.create; this goes in 2.0"},
                "t.list": {"does": "List.", "scope": "t:read", "effect": "read", "input": {"query": "string?", "max": "number"}},
                "t.drop": {"does": "Drop.", "scope": "t:write", "effect": "destructive"},
                "t.old": {"does": "Old.", "scope": "t:read"},
                "t.tag": {"does": "Tag.", "scope": "t:write", "input": {"tags": "array", "by": "string?", "at": "string"}}},
        }
        new = {
            "name": "Desk", "version": "2.0.0", "network": ["b.example.com"], "secrets": {"left": old["secrets"]["left"]},
            "events": {"ticket.made": "Made. Payload: { id }"},
            "before": {"ticket.close": {"means": "About to close.", "scope": "t:close", "changes": {"reason": "number"}},
                       "ticket.move": {"means": "About to move."}},
            "capabilities": {
                "t.create": {"does": "Create a ticket.", "scope": "t:write", "input": {"title": "string", "cents": "number"}},
                "t.list": {"does": "List.", "scope": "t:all", "effect": "read", "input": {"query": "string", "max": "string", "by": "string"}},
                "t.drop": {"does": "Drop.", "scope": "t:write", "deprecated": "Use t.create"},
                "t.tag": {"does": "Tag.", "scope": "t:write", "input": {
                    "type": "object", "required": ["tags", "to"], "properties": {
                        "tags": {"type": "array", "items": {"type": "string"}}, "at": {"type": ["integer", "null"]},
                        "to": {"type": "string"}}}}},
        }
        source = """export const name = "Désk \\"helper\\"";
export const needs = ["t.add", "t.list", "t.drop", "t.tag"];
export const network = ["api.example.com", "b.example.com"];
export const secrets = ["key"];
// ```fenced```
export const commands = { "Do it": { input: { title: "string", n: "number?" }, run: () => null }, "Plain": () => null };
export const on = { "ticket.opened": () => {}, "before.ticket.close": () => {}, "before.ticket.drop": () => {} };
"""
        hash = "sha256:" + __import__("hashlib").sha256(source.encode("utf-8")).hexdigest()
        requests = [{"hash": hash, "file": "desk-helper.js", "surfaceVersion": "1.4.0",
                     "tried": ["Do it", '{"title":"it\'s é","n":1}', "--grant", "*,net:b.example.com"]}]
        script = ("import { surface } from './src/index.js';\n"
                  "import { migrationBrief } from './src/versions.js';\n"
                  "const [old, now, source, requests] = JSON.parse(process.argv[1]);\n"
                  "const make = (spec) => { for (const c of Object.values(spec.capabilities)) c.run = () => null; const s = surface(spec); s.close(); return s; };\n"
                  "const [a, b] = [make(old), make(now)];\n"
                  "const briefs = [await migrationBrief(b, source, { contracts: [a.contract], requests }), await migrationBrief(b, source, { contracts: [a.contract], from: '1.4.0' })];\n"
                  "process.stdout.write(JSON.stringify({ md: a.describe(), contract: a.contract, briefs }));")
        theirs = json.loads(subprocess.run([node, "--input-type=module", "-e", script, json.dumps([old, new, source, requests])],
                                           cwd=ROOT, capture_output=True, text=True, check=True).stdout)

        def make(spec):
            caps = {k: {**c, "run": lambda v, who: None} for k, c in spec["capabilities"].items()}
            return graft.surface(**{**spec, "capabilities": caps})

        a, b = make(old), make(new)
        self.assertEqual(a.describe(), theirs["md"])
        self.assertEqual(a.contract, theirs["contract"])
        briefs = [run(migration_brief(b, source, contracts=[a.contract], requests=requests)),
                  run(migration_brief(b, source, contracts=[a.contract], asked="1.4.0"))]
        for ours, node_brief in zip(briefs, theirs["briefs"]):
            self.assertEqual(ours["markdown"], node_brief["markdown"])
            self.assertEqual(ours, node_brief)
        self.assertEqual(len(briefs[0]["problems"]), 15, briefs[0]["problems"])
        self.assertIn("````js\n", briefs[0]["markdown"])

    def test_graft_contract_and_migrate_print_what_the_node_cli_prints(self):
        import os
        import shutil
        import subprocess
        import sys
        import tempfile

        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        notes_dir = ROOT / "examples" / "notes"
        env = {**os.environ, "PYTHONPATH": str(ROOT / "python")}
        runners = (("js", [node, str(ROOT / "bin" / "graft.js")]), ("py", [sys.executable, "-m", "graft"]))
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp).resolve()
            (folder / "graft.dev.js").write_text(f"export {{ default }} from {json.dumps((notes_dir / 'graft.dev.js').as_uri())};\n")
            (folder / "graft.dev.py").write_text(f"import sys\nsys.path.insert(0, {str(notes_dir)!r})\nfrom app import notes  # noqa: F401\n")
            shutil.copy(notes_dir / "features" / "todo-tagger.js", folder / "t.js")

            def both(*args):
                a, b = [subprocess.run([*r, *args], cwd=folder, env=env, capture_output=True, text=True) for _, r in runners]
                self.assertEqual((a.returncode, a.stdout, a.stderr), (b.returncode, b.stdout, b.stderr), args)
                return a

            self.assertIn("no saved contract of Notes", both("migrate", "t.js").stderr)
            old = json.loads(both("contract").stdout)
            both("contract", "--extensions")
            old["version"] = "0.9.0"
            next(c for c in old["capabilities"] if c["name"] == "notes.update")["input"]["reason"] = "string"
            (folder / "contracts").mkdir()
            (folder / "contracts" / "0.9.0.json").write_text(json.dumps(old))
            self.assertIn('"reason" is gone', both("migrate", "t.js").stdout)
            for args in (["t.js", "--from", "0.8.0"], ["t.js", "--from"], [], ["t.js", "x"], ["none.js"]):
                self.assertEqual(both("migrate", *args).returncode, 1)
            self.assertEqual(both("contract", "x").returncode, 1)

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
        entry = next(e for e in s.audit_log if "error" in e)
        self.assertIn("db-password", entry["error"])
        self.assertIs(entry["internal"], True)

    def test_non_json_results_are_internal_errors(self):
        for bad in ({1, 2}, float("nan"), object()):
            with self.subTest(bad=repr(bad)), self.assertRaisesRegex(graft.GraftError, "internal error"):
                run(self.call(self.surface(lambda v, who, bad=bad: bad)))


class Invalid(ValueError):
    """Like Pydantic's ValidationError."""

    def errors(self):
        return self.args[0]


class NoteModel:
    """A model class with the two methods of Pydantic's that Graft uses."""

    @classmethod
    def model_json_schema(cls):
        return {"$defs": {"Tag": {"type": "object", "properties": {"name": {"type": "string"}}, "required": ["name"]}},
                "title": "NoteModel", "type": "object", "required": ["tags"],
                "properties": {"tags": {"type": "array", "items": {"$ref": "#/$defs/Tag"}},
                               "limit": {"type": "integer", "default": 5}}}

    @classmethod
    def model_validate(cls, value):
        if value.get("limit") == 13:
            raise Exception("secret: the database is down")
        wrong = [{"loc": ("tags", i, "name"), "msg": "Input should be a valid string", "input": t}
                 for i, t in enumerate(value["tags"]) if not isinstance(t.get("name"), str)]
        if wrong:
            raise Invalid(wrong)
        note = cls()
        note.names, note.limit = [t["name"] for t in value["tags"]], value.pop("limit", 5)
        return note


class Models(unittest.TestCase):
    SOURCE = 'export const needs = ["x.tag"]; export const commands = { go: (i) => graft.x.tag(i) };'

    def surface(self, model=NoteModel, **extra):
        return graft.surface(name="T", capabilities={"x.tag": {
            "does": "Tag.", "scope": "x", "input": model, "run": lambda note, who: [note.names, note.limit], **extra}})

    def test_run_gets_the_model_and_errors_name_the_field(self):
        async def go():
            s = self.surface()
            f = await s.install(self.SOURCE, user="u", grant=["x"])
            self.assertEqual(await f.run("go", {"tags": [{"name": "a"}]}), [["a"], 5])
            for value, said in [({"tags": [{"name": 1}]}, r'"tags\[0\]\.name": Input should be a valid string$'),
                                ({"tags": [{}] * 5}, r"tags\[2\]\.name.*; and more$"),
                                ({"tags": [], "limt": 1}, 'unknown field "limt"; expected tags, limit$')]:
                with self.assertRaisesRegex(graft.GraftError, said):
                    await f.run("go", value)
            with self.assertRaisesRegex(graft.GraftError, 'internal error in "x.tag"') as caught:
                await f.run("go", {"tags": [], "limit": 13})
            self.assertNotIn("secret", str(caught.exception))
            self.assertIn("the database is down", s.audit_log[-1]["error"])
            self.assertIn("`{ tags: { name: string }[], limit?: integer }`; `limit`: default `5`", s.describe())
            self.assertEqual(json.loads(json.dumps(s.contract))["capabilities"][0]["input"], NoteModel.model_json_schema())

        run(go())

    def test_the_approval_keeps_the_input_as_it_was_sent(self):
        async def go():
            s = self.surface(effect="destructive")
            f = await s.install(self.SOURCE, user="u", grant=["x"])
            sent = {"tags": [{"name": "a"}], "limit": 7}
            with self.assertRaisesRegex(graft.GraftError, "waiting for approval"):
                await f.run("go", sent)
            waiting = (await s.approvals("u"))[0]
            self.assertEqual(waiting["input"], sent)
            await s.approve(waiting["id"])
            self.assertEqual(await f.run("go", sent), [["a"], 7])

        run(go())

    def test_a_model_that_cant_be_described_is_refused(self):
        class NoSchema(NoteModel):
            @classmethod
            def model_json_schema(cls):
                raise TypeError("Cannot generate a JsonSchema for core_schema.IsInstanceSchema")

        with self.assertRaisesRegex(graft.GraftError, 'Capability "x.tag".*JSON Schema.*IsInstanceSchema'):
            self.surface(NoSchema)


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
        self.assertEqual(sorted(store.data), ['["installs","u"]', '["installs"]', '["u","name","n"]'])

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


class Restarts(unittest.TestCase):
    def test_saved_code_that_doesnt_match_its_hash_isnt_run_and_a_failing_store_stops_the_install(self):
        import json
        store = {}
        spec = dict(name="S", store=store, capabilities={"echo": {"does": "Echo.", "scope": "basic", "run": lambda v, w: v}})
        source = 'export const commands = { hi: () => "hi" };'

        async def go():
            await graft.surface(**spec).install(source, user="u", origin="https://example.com/hi.js")
            saved = json.loads(store['["installs","u"]'])
            saved[0]["source"] = 'export const commands = { hi: () => "tampered" };'
            store['["installs","u"]'] = json.dumps(saved)
            results = await graft.surface(**spec).restore()
            self.assertEqual([r["ok"] for r in results], [False])
            self.assertRegex(results[0]["error"], "doesn't match its hash.*Install it again from its origin")

            class Full:
                async def get(self, key):
                    return None

                async def set(self, key, text):
                    raise OSError("disk full")

            broken = graft.surface(**{**spec, "store": Full()})
            with self.assertRaisesRegex(graft.GraftError, "couldn't be saved, so it wasn't installed: disk full"):
                await broken.install(source, user="u")
            self.assertEqual(broken.features("u"), [])

        run(go())

    def test_an_install_saved_by_a_host_that_didnt_record_versions_is_stamped(self):
        store = {}

        def make(version, shape):
            return graft.surface(name="Test", version=version, store=store,
                                 capabilities={"x.read": {"does": "Reads x.", "scope": "x", "input": shape, "run": lambda v, w: 1}})

        async def go():
            f = await make("1.0.0", {"a": "string?"}).install(
                'export const needs = ["x.read"]; export const commands = { hi: () => graft.x.read({}) };', user="u", grant=["x"])
            self.assertEqual(f.surface_version, "1.0.0")
            key = '["installs","u"]'
            store[key] = json.dumps([{k: v for k, v in r.items() if k not in ("surfaceVersion", "uses")} for r in json.loads(store[key])])
            two = make("2.0.0", {"b": "string?"})
            self.assertEqual([r["ok"] for r in await two.restore()], [True])
            self.assertEqual(two.features("u")[0].surface_version, "2.0.0")
            saved = json.loads(store[key])[0]
            self.assertEqual(saved["surfaceVersion"], "2.0.0")
            self.assertEqual(saved["uses"], {"capabilities": {"x.read": {"scope": "x", "input": {"b": "string?"}}}, "before": {}})
            kept = (await make("3.0.0", {}).restore())[0]
            self.assertRegex(kept["error"], r'installed for Test 2\.0\.0.*"b" is gone.*graft migrate.*uninstall\("f1"\)')

        run(go())


class Approvals(unittest.TestCase):
    def test_the_host_lists_approves_and_denies_and_answers_are_copies(self):
        seen = []
        s = graft.surface(name="S", audit=lambda e: "approval" in e and seen.append(e["approval"]), capabilities={
            "note.wipe": {"does": "Wipe.", "scope": "notes", "effect": "destructive", "input": {"id": "string"},
                          "run": lambda v, w: v["id"]}})

        async def go():
            f = await s.install('export const needs = ["note.wipe"]; export const commands = { w: (i) => graft.note.wipe(i) };',
                                user="u", grant=["notes"])
            with self.assertRaisesRegex(graft.GraftError, r"waiting for approval \(a1\)"):
                await f.run("w", {"id": "1"})
            listed = (await s.approvals("u"))[0]
            listed["status"] = "approved"
            self.assertEqual((await s.approvals("u"))[0]["status"], "waiting")
            self.assertNotIn("_key", listed)
            self.assertEqual((await s.approve(listed["id"]))["status"], "approved")
            self.assertEqual(await f.run("w", {"id": "1"}), "1")
            self.assertEqual(seen, ["a1", "a1"])
            self.assertEqual(s.contract["capabilities"][0], {"name": "note.wipe", "does": "Wipe.", "scope": "notes",
                                                             "input": {"id": "string"}, "effect": "destructive",
                                                             "approval": True})
            await f.uninstall()

        run(go())


class TimeZones(unittest.TestCase):
    def test_a_lookup_that_never_answers_falls_back_to_the_apps_zone_after_2_s(self):
        from datetime import datetime, timezone
        import time

        async def never(user):
            await asyncio.Event().wait()

        source = 'export const name = "T";\nexport const commands = { now: () => graft.time.now() };'
        clock = lambda: datetime(2026, 12, 31, 20, 0, tzinfo=timezone.utc)

        async def go():
            a = await graft.surface(name="S", capabilities={}, now=clock).install(source, user="u")
            started = time.monotonic()
            b = await graft.surface(name="S", capabilities={}, now=clock, time_zone=never).install(
                source, user="u", limits={"ms": 5000})
            self.assertLess(time.monotonic() - started, 1, "install shouldn't wait for a zone it doesn't need")
            self.assertEqual(await b.run("now"), await a.run("now"))
            self.assertLess(time.monotonic() - started, 3)

        run(go())


class Secrets(unittest.TestCase):
    def test_secrets_live_in_the_secret_store_and_a_store_without_delete_still_works(self):
        class Kept:
            def __init__(self):
                self.data = {}

            async def get(self, key):
                return self.data.get(key)

            async def set(self, key, value):
                self.data[key] = value

        kept, store, seen = Kept(), {}, []

        async def fetch(request):
            seen.append(request.headers.get("Authorization"))
            return graft.FetchResponse(status=200, body=b"ok")

        s = graft.surface(name="T", network=["api.example.com"], store=store, secret_store=kept, fetch=fetch,
                          secrets={"key": {"domain": "api.example.com", "does": "A key."}})
        source = ('export const network = ["api.example.com"]; export const secrets = ["key"];\n'
                  'export const commands = { go: () => graft.net.fetch({ url: "https://api.example.com/", secret: "key" }), '
                  'keys: () => graft.storage.keys() };')

        async def go():
            await s.set_secret("ana", "key", "sk-ana-12345678")
            self.assertEqual(list(kept.data), ['["ana","key"]'])
            f = await s.install(source, user="ana", grant=["net:api.example.com", "secret:key"])
            await f.run("go")
            self.assertEqual(seen, ["Bearer sk-ana-12345678"])
            self.assertEqual(await f.run("keys"), [])
            self.assertEqual(sorted(store), ['["installs","ana"]', '["installs"]'], "only what's installed: no secret in the store")
            self.assertNotIn("sk-ana", "".join(store.values()))
            await s.set_secret("ana", "key", None)
            self.assertEqual([x["stored"] for x in await s.secrets("ana")], [False])
            with self.assertRaisesRegex(graft.GraftError, 'hasn\'t stored the "key" secret'):
                await f.run("go")
            f.uninstall()

        run(go())


class InstallAudit(unittest.TestCase):
    def test_a_feature_uninstalling_itself_or_one_kept_by_restore_is_one_uninstall_entry(self):
        store = {}

        def make(**extra):
            return graft.surface(name="Test", capabilities={"x.read": {"does": "Reads x.", "scope": "x", "run": lambda v, who: 1}},
                                 store=store, extensions={"user": "admin"}, **extra)

        async def go():
            s = make()
            f = await s.install('export const commands = { hi: () => "hi" };', user="u", grant=["x"], name="Hi")
            await f.uninstall()
            self.assertIsNone(f.uninstall())
            uninstalls = [e for e in s.audit_log if e["capability"] == "graft.uninstall"]
            self.assertEqual(len(uninstalls), 1)
            self.assertEqual({**uninstalls[0], "at": 0, "ms": 0},
                             {"at": 0, "user": "u", "feature": "Hi", "feature_id": f.id, "feature_hash": f.hash, "surface_version": "0.1.0",
                              "capability": "graft.uninstall", "ok": True, "ms": 0, "outcome": "uninstalled",
                              "origin": None, "grant": ["x"]})
            g = await s.install('export const needs = ["x.read"]; export const commands = { hi: () => "hi" };',
                                user="u", grant=["x"], name="Kept")
            later = make(can_grant=lambda user, scope: False)
            self.assertFalse((await later.restore())[0]["ok"])
            await later.uninstall(g.id)
            self.assertEqual([(e["capability"], e["feature"], e["feature_id"], e["feature_hash"], e["grant"])
                              for e in later.audit_log], [("graft.uninstall", "Kept", g.id, g.hash, ["x"])])

        run(go())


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
