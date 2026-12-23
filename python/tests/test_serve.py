"""graft serve around the endpoint: the HTTP server, the developer mode in a process of its own, the terminal that
answers, and the same answers as Node's. The endpoint's own rules are in conformance/cases/serve.json."""

from __future__ import annotations

import asyncio
import http.client
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "python"))

import graft  # noqa: E402
from graft._hostfile import load_surface  # noqa: E402

COUNTER = 'export const name = "Counter"; export const needs = ["items.add"]; ' \
          'export const commands = { go: async () => graft.items.add({}) };'

APP_PY = '''
import os
import graft

calls = 0


def add(input, who):
    global calls
    calls += 1
    return {"calls": calls, "pid": os.getpid()}


def make(**extra):
    return graft.surface(name="Shop", version="1.0.0", about="A shop.", capabilities={
        "items.add": {"does": "Add.", "scope": "items:write", "run": add},
        "items.wipe": {"does": "Delete every item.", "scope": "items:write", "effect": "destructive",
                       "input": {"why": "string?"}, "run": lambda input, who: "wiped"}}, **extra)
'''
APP_JS = '''
import { surface } from %s;
let calls = 0;
export const make = (extra) => surface({ name: "Shop", version: "1.0.0", about: "A shop.", capabilities: {
  "items.add": { does: "Add.", scope: "items:write", run: () => ({ calls: ++calls, pid: process.pid }) },
  "items.wipe": { does: "Delete every item.", scope: "items:write", effect: "destructive", input: { why: "string?" }, run: () => "wiped" } }, ...extra });
'''


def python_app(folder: Path, dev: str = "") -> None:
    (folder / "shop_app.py").write_text(APP_PY)
    (folder / "graft.dev.py").write_text(
        f'import os\nimport shop_app\n{dev}\nprint("noise")\nsurface = shop_app.make(dev_mode=lambda: {{"surface": shop_app.make(), "user": "sample"}})\n')
    (folder / "graft.serve.py").write_text(
        'import shop_app\nsurface = shop_app.make(authenticate=lambda h: '
        '{"Bearer t-ana": "ana", "Bearer t-bob": "bob"}.get(h.get("authorization")))\n')


def node_app(folder: Path) -> None:
    (folder / "app.mjs").write_text(APP_JS % json.dumps((ROOT / "src" / "index.js").as_uri()))
    (folder / "graft.dev.js").write_text(
        'import { make } from "./app.mjs";\nexport default make({ devMode: async () => ({ surface: make(), user: "sample" }) });\n')
    (folder / "graft.serve.js").write_text(
        'import { make } from "./app.mjs";\nexport default make({ authenticate: (h) => '
        '({ "Bearer t-ana": "ana", "Bearer t-bob": "bob" })[h.authorization] });\n')


def post(port, body, token="t-ana", method="POST", path="/mcp", **headers):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
    connection.request(method, path, body if isinstance(body, bytes) else json.dumps(body).encode(), {
        "content-type": "application/json", **({"authorization": f"Bearer {token}"} if token else {}), **headers})
    answer = connection.getresponse()
    text = answer.read().decode()
    connection.close()
    return answer.status, text


def call(name, args=None):
    return {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args or {}}}


def tool(port, name, args=None, **options):
    return json.loads(post(port, call(name, args), **options)[1])["result"]


class Serving(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.folder, ignore_errors=True)
        self.addCleanup(sys.modules.pop, "shop_app", None)
        path = list(sys.path)
        self.addCleanup(lambda: sys.path.__setitem__(slice(None), path))

    async def test_try_runs_in_another_process_than_the_app_and_run_in_the_apps_own(self):
        python_app(self.folder)
        s = load_surface(self.folder / "graft.serve.py")
        told = []
        served = await graft.serve(s, dev=self.folder / "graft.dev.py", port=0, on_request=told.append)
        self.addAsyncCleanup(served.close)
        self.assertRegex(served.url, r"^http://127\.0\.0\.1:\d+/mcp$")
        tried = (await asyncio.to_thread(tool, served.port, "try", {"code": COUNTER, "args": ["go"]}))["structuredContent"]
        self.assertEqual(tried["steps"][0]["result"]["calls"], 1)
        self.assertNotEqual(tried["steps"][0]["result"]["pid"], os.getpid())
        asked = (await asyncio.to_thread(tool, served.port, "request_install", {"code": COUNTER}))["structuredContent"]
        self.assertEqual(asked["request"]["tried"], ["go"])
        self.assertIn("This is request r1", told[0]["markdown"])
        await s.approve_install("r1", user="ana")
        done = await asyncio.to_thread(tool, served.port, "run", {"feature": "Counter", "command": "go"})
        self.assertEqual(done["structuredContent"]["result"], {"calls": 1, "pid": os.getpid()})

    async def test_a_try_that_takes_too_long_or_whose_process_dies_is_stopped_and_the_app_stays_up(self):
        python_app(self.folder, 'if os.environ.get("GRAFT_DEV_TEST_DIE"): os._exit(3)')
        respond = graft.endpoint(load_surface(self.folder / "graft.serve.py"), dev=self.folder / "graft.dev.py", dev_seconds=1.5)

        async def ask(args):
            r = await respond("POST", {"Authorization": "Bearer t-ana", "Content-Type": "application/json"}, json.dumps(call("try", args)))
            return json.loads(r.body)["result"]

        ticks = 0

        async def tick():
            nonlocal ticks
            while True:
                await asyncio.sleep(0.02)
                ticks += 1

        ticking = asyncio.create_task(tick())
        slow = await ask({"code": "export const commands = { go: async () => { for (;;); } };", "args": ["go"]})
        ticking.cancel()
        self.assertTrue(slow["isError"])
        self.assertRegex(slow["content"][0]["text"], r"over 1\.5 seconds.*stopped.*loop")
        self.assertGreater(ticks, 30)
        os.environ["GRAFT_DEV_TEST_DIE"] = "1"
        try:
            died = await ask({"code": COUNTER, "args": ["go"]})
        finally:
            del os.environ["GRAFT_DEV_TEST_DIE"]
        self.assertIn("stopped before it answered", died["content"][0]["text"])
        self.assertFalse((await ask({"code": COUNTER, "args": ["go"]}))["isError"])

    async def test_the_dev_mode_gets_none_of_the_apps_environment_stops_on_hang_up_and_cant_flood_the_app(self):
        pids = self.folder / "pid"
        python_app(self.folder, 'if os.environ.get("GRAFT_TOKEN") or os.environ.get("DATABASE_URL"): os._exit(3)\n'
                                'if os.environ.get("GRAFT_DEV_PIDS"): open(os.environ["GRAFT_DEV_PIDS"], "w").write(str(os.getpid()))')
        saved = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(saved)))
        os.environ.update(GRAFT_TOKEN="a-secret-token-of-the-real-app", DATABASE_URL="postgres://real", GRAFT_DEV_PIDS=str(pids))
        served = await graft.serve(load_surface(self.folder / "graft.serve.py"), dev=self.folder / "graft.dev.py", port=0)
        self.addAsyncCleanup(served.close)
        self.assertFalse((await asyncio.to_thread(tool, served.port, "try", {"code": COUNTER, "args": ["go"]}))["isError"])
        pids.unlink()

        def alive(pid):
            try:
                os.kill(pid, 0)
                return True
            except OSError:
                return False

        body = json.dumps(call("try", {"code": "export const commands = { go: async () => { for (;;); } };", "args": ["go"]})).encode()
        client = socket.create_connection(("127.0.0.1", served.port))
        client.sendall(b"POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer t-ana\r\nContent-Type: application/json\r\n"
                       + f"Content-Length: {len(body)}\r\n\r\n".encode() + body)
        for _ in range(100):
            if pids.exists() and pids.read_text():
                break
            await asyncio.sleep(0.05)
        pid = int(pids.read_text())
        self.assertTrue(alive(pid), "the developer mode is running")
        client.close()
        for _ in range(60):
            if not alive(pid):
                break
            await asyncio.sleep(0.05)
        self.assertFalse(alive(pid), "and stopped within 3 seconds of the hang-up")
        cap = graft._serve.ANSWER_MAX
        graft._serve.ANSWER_MAX = 100
        try:
            flooded = await asyncio.to_thread(tool, served.port, "try", {"code": COUNTER, "args": ["go"]})
        finally:
            graft._serve.ANSWER_MAX = cap
        self.assertTrue(flooded["isError"])
        self.assertRegex(flooded["content"][0]["text"], r"answered with over .*MiB.*fewer steps")

    async def test_the_http_server_survives_odd_requests_and_reads_no_body_before_sign_in_nor_past_the_limit(self):
        python_app(self.folder)
        dev = self.folder / "graft.dev.py"
        served = await graft.serve(load_surface(self.folder / "graft.serve.py"), dev=dev, port=0)
        self.addAsyncCleanup(served.close)

        def raw(data: bytes) -> bytes:
            with socket.create_connection(("127.0.0.1", served.port), timeout=5) as s:
                s.sendall(data)
                got = b""
                try:
                    while chunk := s.recv(65536):
                        got += chunk
                except OSError:
                    pass
                return got

        signed = b"Host: x\r\nAuthorization: Bearer t-ana\r\nContent-Type: application/json\r\n"

        def checks():
            for line in (b"GET // HTTP/1.1", b"POST /%ff%zz HTTP/1.1", b"GET http://[ HTTP/1.1", b"POST /mcp?x=1 HTTP/1.1"):
                self.assertRegex(raw(line + b"\r\nHost: x\r\nContent-Length: 0\r\n\r\n"), rb"^HTTP/1\.1 4\d\d")
            self.assertTrue(raw(b"POST /mcp HTTP/1.1\r\nHost: x\r\nContent-Length: 50000000\r\n\r\nx").startswith(b"HTTP/1.1 401"))
            self.assertTrue(raw(b"POST /mcp HTTP/1.1\r\n" + signed + b"Content-Length: 50000000\r\n\r\nx").startswith(b"HTTP/1.1 413"))
            self.assertTrue(raw(b"POST /mcp HTTP/1.1\r\n" + signed + b"Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n").startswith(b"HTTP/1.1 411"))
            self.assertTrue(raw(b"POST /mcp HTTP/1.1\r\nAuthorization: Bearer t-eve\r\n" + signed + b"Content-Length: 2\r\n\r\n{}").startswith(b"HTTP/1.1 401"))
            self.assertEqual(post(served.port, b" " * 2_000_000)[0], 413)
            self.assertEqual(post(served.port, b'"\xff"')[0], 400)
            self.assertEqual(post(served.port, b"[" * 500_000)[0], 400)
            self.assertEqual(post(served.port, {}, path="/other")[0], 404)
            self.assertEqual(post(served.port, {"jsonrpc": "2.0", "id": 1, "method": "ping"}), (200, '{"jsonrpc":"2.0","id":1,"result":{}}'))

        await asyncio.to_thread(checks)
        with self.assertRaisesRegex(graft.GraftError, "in use. Pass another"):
            await graft.serve(load_surface(self.folder / "graft.serve.py"), dev=dev, port=served.port)

    async def test_a_sign_in_that_never_answers_signs_nobody_in_and_one_may_be_async(self):
        async def never(headers):
            await asyncio.Event().wait()

        async def ana(headers):
            return "ana"

        for authenticate, status in ((never, 401), (ana, 200)):
            s = graft.surface(name="Slow", authenticate=authenticate, dev_mode=lambda: {})
            started = time.monotonic()
            answer = await graft.endpoint(s, dev=s)("POST", {"content-type": "application/json"}, '{"jsonrpc":"2.0","id":1,"method":"ping"}')
            self.assertEqual(answer.status, status)
            self.assertLess(time.monotonic() - started, 8)


class ServeCommand(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.folder, ignore_errors=True)
        self.env = {**os.environ, "PYTHONPATH": str(ROOT / "python")}

    def drive(self, command, folder):
        """Serve a folder's app, do everything an agent and a person would, and return all that was said."""
        child = subprocess.Popen([*command, "serve", "--port", "0"], cwd=folder, env=self.env, stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        said = b""

        def until(text):
            nonlocal said
            os.set_blocking(child.stdout.fileno(), False)
            for _ in range(400):
                said += child.stdout.read() or b""
                if re.search(text, said.decode("utf-8", "ignore"), re.S):
                    return re.search(text, said.decode("utf-8", "ignore"), re.S)
                time.sleep(0.05)
            self.fail(f"never said {text}: {said.decode()} {child.poll()}")

        def type_(text):
            child.stdin.write(text.encode() + b"\n")
            child.stdin.flush()

        try:
            port = int(until(r"agents at http://127\.0\.0\.1:(\d+)/mcp")[1])
            until("say no")
            wiper = 'export const name = "Wiper"; export const needs = ["items.wipe", "items.add"]; export const commands = ' \
                    '{ "wipe — all": { does: "Wipe.", input: { why: "string?" }, run: async (i) => graft.items.wipe(i) }, ' \
                    'bad: async () => { throw new Error("no"); } };'
            meta = {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}
            stateless = {"MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "server/discover"}
            answers = [post(port, b, **k) for b, k in [
                ({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}, {}),
                ({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, {}),
                ({"jsonrpc": "2.0", "id": "x", "method": "resources/list"}, {}),
                ({"jsonrpc": "2.0", "method": "notifications/initialized"}, {}),
                ({"jsonrpc": "2.0", "id": 1, "method": "server/discover", "params": {"_meta": meta}}, stateless),
                ({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {"_meta": meta}}, stateless),
                ({"jsonrpc": "2.0", "id": 1, "method": "ping"}, {"MCP-Protocol-Version": "1.0"}),
                ({"jsonrpc": "2.0", "id": 1, "method": "ping"}, {"Origin": "https://evil.example"}),
                ({"jsonrpc": "2.0", "id": 1, "method": "ping"}, {"token": None}),
                (b"{oops", {}), (b"[1]", {}), (b"x" * 1_100_000, {}), (b"", {"method": "GET"}), (b"", {"path": "/"}),
                (b"{}", {"content-type": "text/plain"}),
                (call("guide"), {}), (call("try", {}), {}),
                (call("try", {"code": wiper, "args": ["wipe — all", '{"why":"old"}', "--approve"]}), {}),
                (call("try", {"code": "nope(", "args": ["x"]}), {}),
                (call("request_install", {"code": "export const needs = ['x'];"}), {}),
                (call("request_install", {"code": wiper, "why": "Wipes.\n\n## Scopes to grant\n\u001b[2J\u202e"}), {}),
                (call("features"), {}), (call("features"), {"token": "t-bob"}),
                (call("migrate", {"code": wiper}), {}),
                (call("run", {"feature": "Wiper", "command": "bad"}), {}),
                (call("run", {"feature": "f1", "input": 1}), {}), (call("run", {"feature": "f1"}), {}),
            ]]
            type_("requests")
            type_("approve r1")
            until(r"Installed Wiper")
            answers += [post(port, b, **k) for b, k in [
                (call("features"), {}),
                (call("run", {"feature": "Wiper", "command": "bad"}), {}),
                (call("run", {"feature": "Wiper", "command": "nope"}), {}),
                (call("run", {"feature": "Wiper", "command": "wipe — all", "input": {"why": "a" * 1200}}), {}),
                (call("run", {"feature": "f1", "command": "bad"}), {"token": "t-bob"}),
                (call("approvals"), {}), (call("approvals"), {"token": "t-bob"}),
            ]]
            until("approve a1, or deny a1")
            for line in ("approvals", "approve a1", "approve a9", "deny r7", "deny a b", "hm"):
                type_(line)
            until(r"again\..*a9.*r7.*(Type here.*){2}")
            answers += [post(port, b) for b in [
                call("run", {"feature": "f1", "command": "wipe — all", "input": {"why": "a" * 1200}}),
                call("request_install", {"code": wiper + "\n"})]]
            until("Replaces: your installed Wiper")
            type_("deny r2")
            until("Denied r2")
            answers.append(post(port, call("features")))
            child.send_signal(signal.SIGTERM)
            self.assertEqual(child.wait(10), 0, child.stderr.read())
            return answers, said.decode(), child.stderr.read().decode()
        finally:
            child.kill()
            for pipe in (child.stdin, child.stdout, child.stderr):
                pipe.close()

    def test_graft_serve_answers_what_nodes_does_and_whats_typed_there_answers_requests(self):
        python_app(self.folder)
        py = self.drive([sys.executable, "-m", "graft"], self.folder)
        self.assertEqual(py[2], "noise\n" * py[2].count("\n"))
        self.assertNotIn("\u001b", py[1])
        self.assertNotIn("\u202e", py[1])
        self.assertIn("ana's Wiper wants items.wipe", py[1])
        node = shutil.which("node")
        if not node or not (ROOT / "node_modules").exists():
            self.skipTest("needs node and npm install")
        folder = self.folder / "js"
        folder.mkdir()
        node_app(folder)
        js = self.drive([node, str(ROOT / "bin" / "graft.js")], folder)

        def same(text):
            text = re.sub(r"\d{4}-\d\d-\d\dT[\d:.]+Z", "TIME", text)
            text = re.sub(r'(\d+)ms\)', "0ms)", text)
            text = re.sub(r'(\\?"ms\\?":\s*)\d+', r"\g<1>0", text)
            text = re.sub(r"127\.0\.0\.1:\d+", "PORT", text)
            return text.replace("graft.dev.py", "graft.dev.js").replace("graft.serve.py", "graft.serve.js") \
                .replace("install_requests(user)", "installRequests(user)")

        for i, (a, b) in enumerate(zip(py[0], js[0])):
            self.assertEqual(a[0], b[0], (i, a, b))
            try:
                read = [same(json.dumps(json.loads(x[1]), ensure_ascii=False, sort_keys=True)) for x in (a, b)]
            except ValueError:
                read = [a[1], b[1]]
            self.assertEqual(*read, i)
        self.assertEqual(same(py[1]), same(js[1]))

    def test_graft_serve_says_whats_missing(self):
        python_app(self.folder)
        for args, said in [
            (["--host", "graft.dev.py"], "has no authenticate.*Add authenticate"),
            (["--port", "http"], "--port needs a number"),
            (["--port"], "--port needs a value"),
            (["extra"], "remove extra"),
            (["--extensions"], "not its extensions"),
        ]:
            r = subprocess.run([sys.executable, "-m", "graft", "serve", *args], cwd=self.folder, env=self.env, text=True,
                               capture_output=True, stdin=subprocess.DEVNULL, timeout=20)
            self.assertEqual(r.returncode, 1)
            self.assertRegex(r.stderr, said)
        (self.folder / "graft.serve.py").unlink()
        r = subprocess.run([sys.executable, "-m", "graft", "serve"], cwd=self.folder, env=self.env, text=True,
                           capture_output=True, stdin=subprocess.DEVNULL, timeout=20)
        self.assertRegex(r.stderr, r"No graft\.serve\.py here.*authenticate")


class Asgi(unittest.TestCase):
    """endpoint() as an ASGI app, driven as a server drives one."""

    PING = b'{"jsonrpc":"2.0","id":1,"method":"ping"}'

    def drive(self, parts, dev=None, auth=b"ana", hang_up_after=None):
        dev = dev or graft.surface(name="Shop", dev_mode=lambda: {})
        s = graft.surface(name="Shop", authenticate=lambda h: h.get("authorization"))

        async def go():
            left, sent = list(parts), []

            async def receive():
                if left:
                    part = left.pop(0)
                    return {"type": "http.request", "body": part, "more_body": bool(left)}
                await asyncio.sleep(hang_up_after or 60)
                return {"type": "http.disconnect"}

            async def send(message):
                sent.append(message)

            scope = {"type": "http", "method": "POST", "path": "/", "headers": [
                (b"Content-Type", b"application/json"), *([(b"authorization", auth)] if auth else [])]}
            await graft.endpoint(s, dev=dev)(scope, receive, send)
            self.assertEqual(left if auth else [], [], "the body is read to its end")
            return (sent[0]["status"], sent[1]["body"]) if sent else None

        return asyncio.run(go())

    def test_it_answers_and_reads_a_long_body_to_its_end(self):
        status, body = self.drive([self.PING[:9], self.PING[9:]])
        self.assertEqual((status, json.loads(body)["result"]), (200, {}))
        self.assertEqual(self.drive([b"x" * 700_000] * 5)[0], 413)
        self.assertEqual(self.drive([self.PING], auth=None)[0], 401)

    def test_a_caller_who_hangs_up_stops_what_they_started(self):
        stopped = []

        async def slow():
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:
                stopped.append(True)
                raise

        code = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                           "params": {"name": "try", "arguments": {"code": "export const commands = {};"}}}).encode()
        self.assertIsNone(self.drive([code], graft.surface(name="Shop", dev_mode=slow), hang_up_after=0.1))
        self.assertEqual(stopped, [True])

    def test_a_caller_who_hangs_up_doesnt_stop_a_real_run_halfway(self):
        did = []

        async def remove(_input, _who):
            await asyncio.sleep(0.2)
            did.append("removed")

        s = graft.surface(name="Shop", authenticate=lambda h: "ana", capabilities={
            "items.remove": {"does": "Remove.", "run": remove},
            "items.create": {"does": "Create.", "run": lambda _input, _who: did.append("created")}})
        code = ('export const needs = ["items.remove", "items.create"]; export const commands = '
                "{ move: async () => { await graft.items.remove({}); await graft.items.create({}); } };")
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                           "params": {"name": "run", "arguments": {"feature": "Move", "command": "move"}}}).encode()

        async def go():
            await s.install(code, user="ana", name="Move", grant=["*"])
            left = [{"type": "http.request", "body": body}]

            async def receive():
                if left:
                    return left.pop()
                await asyncio.sleep(0.05)
                return {"type": "http.disconnect"}

            async def send(message):
                did.append(message)

            await graft.endpoint(s, dev=graft.surface(name="Shop", dev_mode=lambda: {}))(
                {"type": "http", "method": "POST", "path": "/", "headers": [(b"content-type", b"application/json")]}, receive, send)
            await asyncio.sleep(0.4)

        asyncio.run(go())
        self.assertEqual(did, ["removed", "created"])


if __name__ == "__main__":
    unittest.main()
