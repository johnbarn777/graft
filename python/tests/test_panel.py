"""panel() around its rules, which are in conformance/cases/panel.json: ASGI, an app's own failures, a browser that
hangs up, and the client's file, which is the Node SDK's."""

from __future__ import annotations

import asyncio
import contextlib
import io
import json
import sys
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT / "python"))

import graft  # noqa: E402

SOURCE = '''export const name = "Hi"; export const needs = ["x.slow"];
export const commands = { hi: ({ to }) => "Hi " + to, slow: () => graft.x.slow({}) };'''
HEADERS = {"x-graft": "1", "content-type": "application/json", "sec-fetch-site": "same-origin"}


def boom(*_):
    raise Exception("postgres://admin@db refused")


async def app(slow=lambda input, who: "done", **options):
    s = graft.surface(name="Shop", capabilities={"x.slow": {"does": "Slow.", "scope": "x", "run": slow}},
                      network=["api.example.com"], secrets={"key": {"domain": "api.example.com", "does": "A key."}}, **options)
    return s, await s.install(SOURCE, user="ana", name="Hi", grant=["x"])


class PanelTest(unittest.IsolatedAsyncioTestCase):
    def test_both_packages_ship_the_same_client(self):
        ours, theirs = ROOT / "python/graft/graft-panel.js", ROOT / "src/graft-panel.js"
        self.assertEqual(ours.read_bytes(), theirs.read_bytes(), f"The copies differ: cp {theirs} {ours}")
        shipped = tomllib.loads((ROOT / "python/pyproject.toml").read_text())["tool"]["setuptools"]["package-data"]["graft"]
        self.assertIn("graft-panel.js", shipped)

    async def test_an_asgi_app_whose_user_gets_the_scope(self):
        s, f = await app()
        respond = graft.panel(s, user=lambda scope: scope["session"]["user"])

        async def ask(method, path, headers, body=b""):
            sent, given = [], [{"type": "http.request", "body": body}]

            async def receive():
                return given.pop(0) if given else await asyncio.Future()

            async def send(message):
                sent.append(message)

            await respond({"type": "http", "method": method, "path": path, "session": {"user": "ana"},
                           "headers": [(k.encode(), v.encode()) for k, v in headers.items()]}, receive, send)
            return sent[0]["status"], dict(sent[0]["headers"]), sent[1]["body"]

        status, headers, body = await ask("GET", "/graft/panel.js", {})
        self.assertEqual((status, body), (200, (ROOT / "src/graft-panel.js").read_bytes()))
        self.assertEqual((await ask("GET", "/graft/panel.js", {"if-none-match": headers[b"etag"].decode()}))[0], 304)
        said = await ask("POST", "/graft/run", HEADERS, json.dumps({"id": f.id, "command": "hi", "input": {"to": "you"}}).encode())
        self.assertEqual((said[0], json.loads(said[2])), (200, {"value": "Hi you"}))
        with self.assertRaisesRegex(graft.GraftError, "answers HTTP requests"):
            await respond({"type": "websocket", "path": "/graft"}, None, None)

    async def test_a_plain_call_whose_user_gets_the_apps_request(self):
        s, _ = await app()
        respond = graft.panel(s, user=lambda request: request["who"])
        got = await respond("GET", "/graft/state", HEADERS, request={"who": "ana"})
        self.assertEqual([f["name"] for f in json.loads(got.body)["features"]], ["Hi"])

    async def test_an_action_finishes_when_the_browser_hangs_up(self):
        going, done = asyncio.Event(), []

        async def slow(input, who):
            going.set()
            await asyncio.sleep(0.05)
            done.append(who.user)

        s, f = await app(slow)
        respond = graft.panel(s, user=lambda _: "ana")
        asked = asyncio.ensure_future(respond("POST", "/graft/run", HEADERS, json.dumps({"id": f.id, "command": "slow"})))
        await going.wait()
        asked.cancel()
        await asyncio.sleep(0.2)
        self.assertEqual(done, ["ana"])

    async def test_what_goes_wrong_in_the_app_is_logged_never_sent(self):
        class Broken:
            get = set = staticmethod(boom)

        s, _ = await app(secret_store=Broken())
        fine, _ = await app()
        for at, options, status, path, body in [
            (s, {"user": boom}, 401, "state", None), (s, {}, 500, "state", None),
            (s, {}, 500, "setSecret", {"name": "key", "value": "made-up-value"}), (fine, {"log": boom}, 500, "state", None),
        ]:
            with contextlib.redirect_stderr(io.StringIO()) as said:
                got = await graft.panel(at, **{"user": lambda _: "ana", **options})(
                    "POST" if body else "GET", f"/graft/{path}", HEADERS, json.dumps(body or {}))
            self.assertEqual(got.status, status)
            self.assertNotIn(b"postgres", got.body)
            self.assertIn("postgres", said.getvalue())

    async def test_only_a_caller_that_hangs_up_gets_no_answer(self):
        def down(*_):
            raise ConnectionRefusedError("postgres://admin@db refused")

        s, _ = await app()
        with contextlib.redirect_stderr(io.StringIO()):
            got = await graft.panel(s, user=lambda _: "ana", log=down)("GET", "/graft/state", HEADERS)
        self.assertEqual(got.status, 500)
        self.assertNotIn(b"postgres", got.body)

        async def ask(respond, method, path, first):
            sent = []

            async def receive():
                return first if not sent else await asyncio.Future()

            async def send(message):
                sent.append(message)

            await respond({"type": "http", "method": method, "path": path,
                           "headers": [(k.encode(), v.encode()) for k, v in HEADERS.items()]}, receive, send)
            return sent[0]["status"] if sent else None

        with contextlib.redirect_stderr(io.StringIO()):
            log_down = graft.panel(s, user=lambda _: "ana", log=down)
            self.assertEqual(await ask(log_down, "GET", "/graft/state", {"type": "http.request", "body": b""}), 500)
        self.assertIsNone(await ask(log_down, "POST", "/graft/run", {"type": "http.disconnect"}))

    async def test_it_needs_a_surface_and_a_sign_in(self):
        with self.assertRaisesRegex(graft.GraftError, "needs the app's surface"):
            graft.panel(None, user=lambda _: "ana")
        s, _ = await app()
        with self.assertRaisesRegex(graft.GraftError, "user=lambda request: id"):
            graft.panel(s, user=None)


if __name__ == "__main__":
    unittest.main()
