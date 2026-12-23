"""The Python runner for the Graft conformance suite.

It reads the language-neutral cases in ../conformance/cases and runs them
against a host SDK, the Python one by default. The case format is documented in
../conformance/README.md; this file mirrors ../conformance/runner.js.

    python python/conformance_runner.py            run every case
    python python/conformance_runner.py network    run the cases in cases/network.json
"""

from __future__ import annotations

import asyncio
import importlib
import json
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import graft  # noqa: E402

CASES = Path(__file__).resolve().parent.parent / "conformance" / "cases"


def load_suite(only=None):
    suite = []
    for path in sorted(CASES.glob("*.json")):
        if only and path.stem != only:
            continue
        doc = json.loads(path.read_text("utf-8"))
        for c in doc["cases"]:
            suite.append({"file": path.stem, **c, "surface": {**doc.get("surface", {}), **c.get("surface", {})}})
    return suite


# ── declarative pieces every runner implements ────────────────────────────


class Unserializable:
    """Python's equivalent of a BigInt: a value json can't write."""


def capability(definition, shared):
    b = definition.get("behavior", {"return": None})

    async def run(value, who):
        if "return" in b:
            return b["return"]
        if "echo" in b:
            return value if b["echo"] is True else value.get(b["echo"])
        if b.get("who"):
            return {"user": who.user, "feature": who.feature}
        if "perUser" in b:
            return b["perUser"].get(who.user)
        if "append" in b:
            shared["log"].append(value[b["append"]])
            return list(shared["log"])
        if "code" in b:
            raise ConnectionRefusedError(b["throw"])
        if "throw" in b:
            raise Exception(b["throw"]) from (Exception(b["cause"]) if "cause" in b else None)
        if "emit" in b or "before" in b:
            async def tell():
                await asyncio.sleep(b.get("delayMs", 0) / 1000)
                return await shared["tell"](b, b.get("user", who.user))

            if b.get("wait", True):
                return await tell()
            task = asyncio.create_task(tell())
            shared["telling"].add(task)
            task.add_done_callback(shared["telling"].discard)
            return None
        if "queue" in b:
            shared["queue"]({"emit": b["queue"], "user": b.get("user", who.user)})
            return None
        if "throwInternal" in b:
            raise OSError(b["throwInternal"])
        if b.get("never"):
            await asyncio.get_running_loop().create_future()
        if b.get("unserializable"):
            return {"n": Unserializable()}
        raise Exception(f"conformance runner: unknown behavior {json.dumps(b)}")

    return {"does": definition.get("does", "A test capability."), "scope": definition.get("scope"),
            "input": definition.get("input"), "effect": definition.get("effect"), "run": run,
            **{k: definition[k] for k in ("deprecated", "label") if k in definition},
            **({"explain": capability({"behavior": definition["explain"]}, shared)["run"]} if "explain" in definition else {})}


def policy_check(policy, user, scope):
    if policy.get("throws"):
        raise Exception("policy service is down")
    if policy.get("never"):
        return asyncio.get_running_loop().create_future()
    if "returns" in policy:
        return policy["returns"]
    denied = any((d["user"] in ("*", user)) and (d["scope"] in ("*", scope)) for d in policy.get("deny", []))
    if policy.get("async"):
        async def later():
            return not denied
        return later()
    return not denied


class FetchFailed(Exception):
    def __init__(self, code):
        super().__init__("fetch failed")
        self.code = code


def fake_fetch(rules, log):
    async def fetch(request: graft.FetchRequest) -> graft.FetchResponse:
        log["calls"].append({
            "url": request.url, "method": request.method, "followRedirects": request.follow_redirects,
            "sendsCookies": request.send_cookies, "headers": dict(request.headers), "body": request.body,
        })
        log["in_flight"] += 1
        log["peak"] = max(log["peak"], log["in_flight"])
        try:
            rule = next((r for r in rules if request.url.startswith(r.get("urlPrefix", ""))), None)
            if rule and rule.get("delayMs"):
                await asyncio.sleep(rule["delayMs"] / 1000)
            if not rule or rule.get("fail"):
                raise FetchFailed((rule or {}).get("fail") or "ENOTFOUND")
            if "bodyRepeat" in rule:
                body = rule["bodyRepeat"]["char"] * rule["bodyRepeat"]["count"]
            else:
                body = rule.get("body") or ""
            return graft.FetchResponse(status=rule.get("status", 200), headers=rule.get("headers", {}),
                                       body=body.encode("utf-8"))
        finally:
            log["in_flight"] -= 1

    return fetch


def local_time(text):
    """"2026-12-09T09:00" in the host's local time (a naive datetime); with a "Z", in UTC."""
    utc = text.endswith("Z")
    day, _, clock = (text[:-1] if utc else text).partition("T")
    y, m, d = (int(x) for x in day.split("-"))
    h, mi = (int(x) for x in (clock or "00:00").split(":"))
    return datetime(y, m, d, h, mi, tzinfo=timezone.utc if utc else None)


def _camel(key: str) -> str:
    """feature_hash -> featureHash: audit entries in Python style, compared as the cases spell them."""
    head, *rest = key.split("_")
    return head + "".join(w[:1].upper() + w[1:] for w in rest)


def _snake(key: str) -> str:
    """featureHash -> feature_hash."""
    return re.sub("[A-Z]", lambda m: "_" + m[0].lower(), key)


# ── matching ──────────────────────────────────────────────────────────────


_ABSENT = object()


def _same(a, b):
    """JavaScript's Object.is for JSON values: 1 == 1.0, but True != 1."""
    if isinstance(a, bool) or isinstance(b, bool):
        return type(a) is type(b) and a == b
    return a == b and (a is None) == (b is None)


def _show(v):
    return "undefined" if v is _ABSENT else json.dumps(v, ensure_ascii=False, default=str)


def mismatch(expected, actual, path="result"):
    """Every key in `expected` must match `actual`, recursively. Arrays must match in length and order."""
    if expected is None or not isinstance(expected, (dict, list)):
        return None if _same(expected, actual) else f"{path}: expected {_show(expected)}, got {_show(actual)}"
    if isinstance(expected, list):
        if not isinstance(actual, list) or len(actual) != len(expected):
            return f"{path}: expected {_show(expected)}, got {_show(actual)}"
        for i, (e, a) in enumerate(zip(expected, actual)):
            m = mismatch(e, a, f"{path}[{i}]")
            if m:
                return m
        return None
    if not isinstance(actual, dict):
        return f"{path}: expected an object, got {_show(actual)}"
    for k, v in expected.items():
        m = mismatch(v, actual.get(k, _ABSENT), f"{path}.{k}")
        if m:
            return m
    return None


def exact(expected, actual, path):
    return None if _canon(expected) == _canon(actual) else f"{path}: expected {_show(expected)}, got {_show(actual)}"


def _canon(v):
    """JSON text as JavaScript would write it, so 1 and 1.0 compare equal."""
    if isinstance(v, float) and v.is_integer():
        return json.dumps(int(v))
    if isinstance(v, list):
        return "[" + ",".join(_canon(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{" + ",".join(json.dumps(k) + ":" + _canon(x) for k, x in v.items()) + "}"
    return json.dumps(v, ensure_ascii=False)


def check_outcome(expect, outcome):
    expect = expect or {"ok": True}
    if "error" in expect:
        if "error" not in outcome:
            return f"expected an error, got {_show(outcome.get('value'))}"
        text = outcome["error"].lower()
        missing = next((w for w in expect["error"] if w.lower() not in text), None)
        if missing:
            return f'error should mention "{missing}": {outcome["error"]}'
        leaked = next((w for w in expect.get("errorExcludes", []) if w.lower() in text), None)
        if leaked:
            return f'error must not mention "{leaked}": {outcome["error"]}'
        return None
    if "error" in outcome:
        return f"unexpected error: {outcome['error']}"
    if "result" in expect:
        return exact(expect["result"], outcome["value"], "result")
    if "resultMatches" in expect:
        return mismatch(expect["resultMatches"], outcome["value"])
    for key in expect.get("resultHasKeys", []):
        if not (isinstance(outcome["value"], dict) and key in outcome["value"]):
            return f'result should have "{key}"'
    return None


async def attempt(fn):
    try:
        return {"value": await fn()}
    except Exception as error:
        return {"error": str(error)}


# ── running a case ────────────────────────────────────────────────────────


def _limits(raw):
    if not raw:
        return None
    names = {"ms": "ms", "memoryMB": "memory_mb", "calls": "calls"}
    return {names[k]: v for k, v in raw.items()}


async def run_case(c, make_surface=graft.surface):
    package = make_surface.__module__.rsplit(".", 1)[0]
    shared = {"log": [], "telling": set()}

    class Store(dict):
        """The host's store, which a storeFails step can break."""

        def _check(self, key):
            if shared.get("storeFails") and key.startswith(shared.get("storeFailsFor") or ""):
                raise Exception(shared["storeFails"])

        def get(self, key, default=None):
            self._check(key)
            return super().get(key, default)

        def __setitem__(self, key, text):
            self._check(key)
            super().__setitem__(key, text)

    class SharedStore:
        """With sharedStore, a store several processes use: slow enough that they get in each other's way, with an
        atomic swap."""

        def __init__(self, texts):
            self.texts = texts

        async def get(self, key):
            await asyncio.sleep(0.005)
            return self.texts.get(key)

        async def set(self, key, text):
            await asyncio.sleep(0.005)
            self.texts[key] = text

        async def delete(self, key):
            await asyncio.sleep(0.005)
            self.texts.pop(key, None)

        async def swap(self, key, old, new):
            await asyncio.sleep(0.005)
            if self.texts.get(key) != old:
                return False
            self.texts[key] = new
            return True

    store = SharedStore(Store()) if c.get("sharedStore") else Store()
    fetch_log = {"calls": [], "in_flight": 0, "peak": 0}
    state = {"policy": c["surface"].get("policy", {}), "clock": local_time(c["surface"].get("clock", "2026-12-09T09:00"))}
    marks = {}
    secret_store = {}
    d = dict(c["surface"])
    zones = dict(d["timeZone"]) if isinstance(d.get("timeZone"), dict) else None

    def time_zone(user):
        zone = zones.get(user)
        if isinstance(zone, dict) and "throws" in zone:
            raise Exception(zone["throws"])
        return zone

    async def dev_session(dm):
        """Developer mode as the case describes it: a new surface with its own empty stores, and the sample user."""
        if "throws" in dm:
            raise Exception(dm["throws"])

        def step(a):
            async def run(input):
                if "throws" in a:
                    raise Exception(a["throws"])
                return a["returns"] if "returns" in a else {"Input": input}
            return {"does": a.get("does", "A test step."), "run": run}

        made = build({}, {}, dev=False)
        for use in dm.get("uses", []):
            used = {"host": s, "itself": made}.get(use["surface"]) or build(dev=False)
            if use.get("restore"):
                await used.restore()
            if "emit" in use:
                await used.emit(use["emit"], {}, user=dm["user"])
        session = {"surface": made, "user": dm["user"] if "user" in dm else "u"}
        if dm.get("actions"):
            session["actions"] = {k: step(a) for k, a in dm["actions"].items()}
        if "show" in dm:
            session["show"] = lambda: dm["show"]
        return session

    def authenticate(auth):
        """Who a request's Authorization header says it is, as the case describes it."""
        def who(headers):
            shared["authenticated"] = shared.get("authenticated", 0) + 1
            if "throws" in auth:
                raise Exception(auth["throws"])
            if "returns" in auth:
                return auth["returns"]
            return auth["tokens"].get(headers.get("authorization", "")[7:])
        return who

    def build(own_store=None, own_secret_store=None, dev=True, developer=False, version=None):
        auth = d.get("authenticate")
        version = version or d.get("version")
        return make_surface(
            name=d.get("name", "Test"),
            **({"version": version} if version else {}),
            **({"authenticate": authenticate(auth) if isinstance(auth, dict) else auth} if auth is not None else {}),
            capabilities={k: capability(v, shared) for k, v in d.get("capabilities", {}).items()},
            events=d.get("events", {}),
            before=d.get("before", {}),
            network=d.get("network", []),
            schedule=d.get("schedule", False),
            limits=_limits(d.get("limits")),
            store=store if own_store is None else own_store,
            secrets=d.get("secrets", {}),
            secret_store=secret_store if own_secret_store is None else own_secret_store,
            fetch=fake_fetch(d.get("fetch", []), fetch_log),
            can_grant=lambda user, scope: policy_check(state["policy"], user, scope),
            now=lambda: state["clock"],
            time_zone=time_zone if zones is not None else d.get("timeZone"),
            **({"approve": d["approve"]} if "approve" in d else {}),
            **({"dev_mode": lambda: dev_session(d["devMode"])} if d.get("devMode") and dev and (developer or d.get("authenticate") is None) else {}),
            **({"extensions": extension_options(d["extensions"])} if "extensions" in d else {}),
        )

    def extension_options(ext):
        """Graft's own surface's options: the case's, with its policy turned into can_grant. fetch and now are left
        to the SDK."""
        if not isinstance(ext, dict):
            return ext
        rest = {k: v for k, v in ext.items() if k != "policy"}
        ext_policy = ext.get("policy", {})
        return {**rest, "can_grant": lambda user, scope: policy_check(ext_policy, user, scope)}

    if "surfaceError" in c:
        async def make():
            build().close()
        problem = check_outcome({"error": c["surfaceError"]}, await attempt(make))
        return (False, f"surface: {problem}") if problem else (True, None)

    async def cut_short(step):
        """Do an uninstall, a forget or a replacing install over copies of the store, one that breaks at its first use,
        one at its second and so on, until none is left. After each: what still runs in a new process has its data, and
        what comes next, in this process or a new one, finishes the job."""
        what, user, reads = step["cutShort"], step["user"], step["reads"]

        class Breaking:
            def __init__(self, saved):
                self.saved, self.left, self.broke = saved, float("inf"), False

            def use(self):
                self.left -= 1
                if self.left < 0:
                    self.broke = True
                    raise Exception("cut short")

            def get(self, key):
                self.use()
                return self.saved.get(key)

            def set(self, key, text):
                self.use()
                self.saved[key] = text

            def delete(self, key):
                self.use()
                self.saved.pop(key, None)

        n, broke = 0, True
        while broke:
            for following in ("again", "restarted", "reinstalled"):
                saved, secrets = dict(store), dict(secret_store)
                breaking = Breaking(saved)
                p = build(breaking, secrets, dev=False)
                await p.restore()
                id = p.features(user)[0].id

                async def install():
                    return await p.install(step["source"], user=user, name=step["name"], grant=["*"])

                async def act():
                    if what == "uninstall":
                        await p.uninstall(id, user=user)
                    elif what == "forget":
                        await p.forget(user)
                    else:
                        await install()

                breaking.left = n
                await attempt(act)
                breaking.left, broke = float("inf"), breaking.broke
                where = f"with the store failing at use {n + 1} of {what}, then {following}"
                q = build(dict(saved), dict(secrets), dev=False)
                await q.restore()
                running = q.features(user)
                read = [await f.run(reads) for f in running]
                q.close()
                if any(v != step["value"] for v in read):
                    return f"{where}: a feature still runs without its data"
                if what == "replace" and len(running) != 1:
                    return f"{where}: {len(running)} features have the name"
                try:
                    if following == "restarted":
                        p.close()
                        p = build(breaking, secrets, dev=False)
                        await p.restore()
                    if following == "reinstalled":
                        f = await install()
                        if not running and await f.run(reads) is not None:
                            return f"{where}: the new install reads the old one's data"
                    elif broke and not (following == "restarted" and what == "uninstall" and not running):
                        await act()
                    if what == "replace" or following == "reinstalled":
                        for f in list(p.features(user)):
                            await p.uninstall(f.id, user=user)
                except Exception as error:
                    return f"{where}: {error}"
                finally:
                    p.close()
                stays = next((k for k, v in [*saved.items(), *secrets.items()] if step["nowhere"] in k + str(v)), None)
                if stays is not None:
                    return f"{where}: {stays} stays"
            n += 1
        return None

    s = build()
    features = {}
    ids = {}
    # The host's processes: each its own surface and features over the one store. Steps act in "main" unless they
    # name another.
    processes = {}
    current = "main"

    def enter(name):
        nonlocal s, features, current
        if name == current:
            return
        processes[current] = (s, features)
        current = name
        if name not in processes:
            processes[name] = (build(), {})
        s, features = processes[name]

    async def tell(b, user):
        """What a capability with the behavior emit or before does: tell the features, and answer with who heard it."""
        payload = b.get("payload", {})
        heard = await s.emit(b["emit"], payload, user=user) if "emit" in b else \
            (await s.before(b["before"], payload, user=user))["deliveries"]
        return [alias(d["id"]) for d in heard]

    shared["tell"] = tell
    jobs: list[str] = []  # the host's queue: a job keeps what led to it, as JSON, and any process may do it later
    shared["queue"] = lambda job: jobs.append(json.dumps({**job, "cause": s.cause()}))

    async def together(steps):
        """Steps that different processes take at the same moment. Each one's outcome is a short value; they are
        sorted, since any may come first."""
        async def take(step, host, mine):
            async def did():
                if "install" in step:
                    f = await host.install(source(step), user=step.get("user", "u"), grant=step.get("grant", []),
                                           name=step.get("name"))
                    mine[step["install"]], ids[step["install"]] = f, f.id
                    return "installed"
                if "tick" in step:
                    return len(await host.tick())
                if "uninstall" in step:
                    await host.uninstall(ids[step["uninstall"]], user=step["user"])
                    return "uninstalled"
                if "forget" in step:
                    await host.forget(step["forget"])
                    return "forgotten"
                if "run" in step:
                    return await mine[step["run"]].run(step["command"], step.get("input", {}))
                if "approveInstall" in step:
                    f = await host.approve_install(step["approveInstall"])
                    mine[step["as"]], ids[step["as"]] = f, f.id
                    return "installed"
                if "tool" in step:
                    said = await call_tool(step)
                    return said["result"] if said["ok"] else "error"
                raise Exception(f"conformance runner: unknown step in together {json.dumps(step)}")
            outcome = await attempt(did)
            return "error" if "error" in outcome else outcome["value"]

        started = []
        for step in steps:
            enter(step.get("process", "main"))
            started.append(take(step, s, features))
        return {"value": sorted(await asyncio.gather(*started), key=str)}

    def alias(fid):
        return next((a for a, i in ids.items() if i == fid), fid)

    approval_names = {}

    def approval_name(aid):
        return approval_names.get(aid, aid)

    def approval_id(name):
        return next((a for a, n in approval_names.items() if n == name), name)

    async def name_approvals():
        try:
            listed = await s.approvals()
        except Exception:
            return
        for a in listed:
            approval_names.setdefault(a["id"], f"#{len(approval_names) + 1}")

    def shown_approval(a):
        a = {_camel(k): v for k, v in a.items()}
        return {**a, "id": approval_name(a["id"]), "featureId": alias(a["featureId"])}

    def deliveries(items):
        return [{**x, "feature": alias(x["id"])} for x in items]

    def source(step):
        return "\n".join(step["source"]) if isinstance(step["source"], list) else step["source"]

    requests = []

    def save(made):
        requests.append({"slug": made["slug"], "source": made["source"], "request": made["request"],
                         "markdown": made["markdown"]})
        return f"graft-requests/{made['slug']}.md"

    contracts = []
    servers = {}

    def server_for(host):
        """One server per surface, as one graft mcp process serves one, so it remembers what it tried."""
        if id(host) not in servers:
            mcp = importlib.import_module(package + "._mcp")
            servers[id(host)] = mcp.mcp_server(host, save, lambda: contracts, lambda: [r["request"] for r in requests])
        return servers[id(host)]

    endpoints = []

    def served():
        """The surface's endpoint: one until a restart. Its developer mode is a surface of its own, as graft.dev.py's
        is, and a surface with authenticate has none itself, as graft.serve.py's doesn't."""
        if not endpoints:
            serving = importlib.import_module(package + "._serve")
            dev = build({}, {}, developer=True, version=d.get("devVersion")) if d.get("devMode") else None
            endpoints.append(serving.endpoint(s, dev=dev, contracts=lambda: contracts))
        return endpoints[0]

    async def http(h):
        """One request to the endpoint, as {status, headers, body} with the body parsed. `as` is a token."""
        body = h.get("body", "")
        text = h["repeat"]["char"] * h["repeat"]["count"] if "repeat" in h else \
            body if isinstance(body, str) else mcp_line(body)
        headers = {"Content-Type": "application/json",
                   **({"Authorization": f"Bearer {h['as']}"} if "as" in h else {}), **h.get("headers", {})}
        r = await served()(h.get("method", "POST"), headers, text)
        return {"status": r.status, "headers": dict(r.headers), "body": json.loads(r.body) if r.body else None}

    async def ask_panel(step):
        """One request to the panel, as its own page sends it unless `headers` says otherwise (None leaves one out), as
        {status, headers, body}. `as` is who the app's session says it is, and features and approvals go by the case's
        names."""
        def user(headers):
            how = d.get("panelUser", {})
            if "throws" in how:
                raise Exception(how["throws"])
            return how["returns"] if "returns" in how else headers.get("session")

        panel = importlib.import_module(package + "._panel").panel
        entries = {"log": lambda who: [{_snake(k): v for k, v in e.items()} for e in d["panelLog"]]} if "panelLog" in d else {}
        body = step.get("body")
        if isinstance(body, dict):
            body = json.dumps({**body, **({"id": ids.get(body["id"], approval_id(body["id"]))} if "id" in body else {})})
        sent = {"host": "app.example", "sec-fetch-site": "same-origin", "x-graft": "1", "content-type": "application/json",
                **({"session": step["as"]} if "as" in step else {}), **step.get("headers", {})}
        r = await panel(s, user=user, **entries)(
            step.get("method", "GET" if body is None else "POST"), f"/graft/{step['path']}",
            {k: v for k, v in sent.items() if v is not None}, body or "")
        return {"status": r.status, "headers": dict(r.headers),
                "body": json.loads(r.body) if r.headers["content-type"] == "application/json" else None}

    async def call_tool(step):
        """Call a served tool, for its structured result, or its text."""
        args = step.get("args", {})
        if "pad" in step:
            args = {**args, "code": args["code"] + "\n//" + "x" * step["pad"]}
        r = await http({"as": step.get("as", "t-ana"), "body": {
            "jsonrpc": "2.0", "id": 1, "method": "tools/call",
            "params": {"name": step["tool"], "arguments": args}}})
        if r["status"] != 200 or "error" in r["body"]:
            raise Exception(f"{r['status']}: {(r['body'].get('error') or {}).get('message')}")
        result = r["body"]["result"]
        if result.get("structuredContent"):
            return result["structuredContent"]
        if result.get("isError"):
            raise Exception(result["content"][0]["text"])
        return result["content"][0]["text"]

    def mcp_line(message):
        if isinstance(message, str):
            return message
        code = ((message.get("params") or {}).get("arguments") or {}).get("code")
        if not isinstance(code, list):
            return json.dumps(message)
        params = {**message["params"], "arguments": {**message["params"]["arguments"], "code": "\n".join(code)}}
        return json.dumps({**message, "params": params})

    def text_of(response):
        if not isinstance(response, dict):
            return ""
        if "error" in response:
            return response["error"]["message"]
        return "\n".join(c["text"] for c in (response.get("result") or {}).get("content") or [])

    def extra_text(words, text):
        extra = next((w for w in words or [] if w in str(text or "")), None)
        return None if extra is None else f'the text shouldn\'t contain "{extra}": {str(text)[:300]}'

    def missing_text(words, text):
        missing = next((w for w in words or [] if w.lower() not in str(text or "").lower()), None)
        return None if missing is None else f'the text should mention "{missing}": {str(text)[:300]}'

    try:
        for i, step in enumerate(c["steps"]):
            kind = next(k for k in step if k not in ("expect", "extensions", "process"))
            enter(step.get("process", "main"))
            expect = step.get("expect")
            problem = None
            at = s.extensions if step.get("extensions") else s
            if kind == "install":
                outcome = await attempt(lambda: at.install(source(step), user=step.get("user", "u"), grant=step.get("grant", []),
                                                          name=step.get("name"), origin=step.get("origin"),
                                                          limits=_limits(step.get("limits"))))
                if "value" in outcome:
                    features[step["install"]] = outcome["value"]
                    ids[step["install"]] = outcome["value"].id
                problem = check_outcome(expect, outcome)
            elif kind == "installed":
                f = features.get(step["installed"])
                value = f and {"id": alias(f.id), "name": f.name, "user": f.user, "hash": f.hash, "origin": f.origin,
                               "surfaceVersion": f.surface_version, "grant": sorted(f.grant)}
                problem = check_outcome(expect, {"value": value})
            elif kind == "run":
                problem = check_outcome(expect, await attempt(lambda: features[step["run"]].run(step["command"], step.get("input", {}))))
            elif kind == "commands":
                async def commands():
                    return [{"feature": alias(x["id"]), "command": x["command"], "does": x["does"], "input": x["input"]}
                            for x in s.commands(step["commands"])]
                problem = check_outcome(expect, await attempt(commands))
            elif kind == "before":
                async def before():
                    r = await s.before(step["before"], step.get("payload", {}),
                                       user=None if step.get("user", "u") is None else step.get("user", "u"))
                    vetoed = r["vetoed"] and {**r["vetoed"], "feature": alias(r["vetoed"]["id"])}
                    return {**r, "deliveries": deliveries(r["deliveries"]), "vetoed": vetoed}
                problem = check_outcome(expect, await attempt(before))
            elif kind == "secret":
                sec = step["secret"]
                problem = check_outcome(expect, await attempt(lambda: at.set_secret(sec.get("user", "u"), sec["name"], sec["value"])))
            elif kind == "secrets":
                problem = check_outcome(expect, await attempt(lambda: s.secrets(step["secrets"])))
            elif kind == "forget":
                problem = check_outcome(expect, await attempt(lambda: s.forget(step["forget"])))
                features = {k: f for k, f in features.items() if f.user != step["forget"]}
            elif kind == "uninstall":
                problem = check_outcome(expect, await attempt(lambda: s.uninstall(
                    ids.get(step["uninstall"], step["uninstall"]), **({"user": step["user"]} if "user" in step else {}))))
                if not (expect and "error" in expect):
                    features.pop(step["uninstall"], None)
            elif kind == "inspect":
                code = step["inspect"]
                problem = check_outcome(expect, await attempt(lambda: s.inspect("\n".join(code) if isinstance(code, list) else code)))
            elif kind == "kept":
                async def kept():
                    return [{**{k: v for k, v in r.items() if k != "id"}, "feature": alias(r["id"])} for r in await s.kept(step["kept"])]
                outcome = await attempt(kept)
                problem = check_outcome(expect, outcome) or missing_text(step.get("includes"), json.dumps(outcome.get("value")))
            elif kind == "restore":
                async def restore():
                    results = await s.restore()
                    for r in results:
                        found = next((x for x in s.features(r["user"]) if x.id == r["id"]), None) if r["ok"] else None
                        if found:
                            features[alias(r["id"])] = found
                    return [{"feature": alias(r["id"]), "ok": r["ok"], **({"error": r["error"]} if r.get("error") else {})}
                            for r in results]
                outcome = await attempt(restore)
                problem = check_outcome(expect, outcome)
                for f, words in ((expect or {}).get("restoreErrors") or {}).items():
                    error = next((r["error"] for r in outcome.get("value") or [] if r["feature"] == f and not r["ok"]), None)
                    problem = problem or (missing_text(words, error) if error is not None else
                                          f'"{f}" should have been kept with an error: {_show(outcome.get("value"))}')
            elif kind == "emit":
                async def emit():
                    return deliveries(await s.emit(step["emit"], step.get("payload", {}), user=step.get("user")))
                outcome = await attempt(emit)
                if expect and "error" in expect:
                    problem = check_outcome(expect, outcome)
                else:
                    problem = check_outcome({"resultMatches": (expect or {}).get("deliveries", [])}, outcome)
            elif kind == "tick":
                if isinstance(step["tick"], str):
                    state["clock"] = local_time(step["tick"])
                async def tick():
                    return deliveries(await s.tick())
                problem = check_outcome({"resultMatches": (expect or {}).get("deliveries", [])}, await attempt(tick))
            elif kind == "clock":
                state["clock"] = local_time(step["clock"])
            elif kind == "zones":
                zones.update(step["zones"])
            elif kind == "policy":
                state["policy"] = step["policy"]
            elif kind == "restart":
                s.close()
                features = {}
                endpoints.clear()
                if isinstance(step["restart"], dict):
                    d.update(step["restart"])
                s = build()
            elif kind == "flush":
                await s.flush()
            elif kind == "sleep":
                await asyncio.sleep(step["sleep"] / 1000)
            elif kind == "mark":
                marks[step["mark"]] = len(at.audit_log)
            elif kind == "audit":
                a = step["audit"]
                entries = at.audit_log[marks[a["since"]]:] if "since" in a else at.audit_log
                entries = [{_camel(k): (approval_name(v) if k == "approval" else v) for k, v in e.items()} for e in entries]

                def fits(e, want):
                    rest = {k: v for k, v in want.items() if k != "errorIncludes"}
                    inc = want.get("errorIncludes")
                    return not mismatch(rest, e) and (not inc or inc.lower() in (e.get("error") or "").lower())

                if "last" in a and not fits(entries[-1] if entries else {}, a["last"]):
                    problem = f"last audit entry {_show(entries[-1] if entries else None)} doesn't match {_show(a['last'])}"
                if "where" in a:
                    n = sum(1 for e in entries if fits(e, a["where"]))
                    if "count" in a and n != a["count"]:
                        problem = f"expected {a['count']} audit entries matching {_show(a['where'])}, found {n}"
                    if "atLeast" in a and n < a["atLeast"]:
                        problem = f"expected at least {a['atLeast']} audit entries matching {_show(a['where'])}, found {n}"
                if "nowhere" in a and a["nowhere"] in json.dumps(entries, ensure_ascii=False, default=str):
                    problem = f"the audit log must not contain {_show(a['nowhere'])}"
            elif kind == "fetched":
                f = step["fetched"]
                if "count" in f and len(fetch_log["calls"]) != f["count"]:
                    problem = f"expected {f['count']} requests to reach the network, got {len(fetch_log['calls'])}"
                elif "last" in f:
                    problem = mismatch(f["last"], fetch_log["calls"][-1] if fetch_log["calls"] else None, "last request")
                elif "lastHeaders" in f:
                    problem = exact(f["lastHeaders"], fetch_log["calls"][-1]["headers"] if fetch_log["calls"] else None,
                                    "last request's headers")
                elif "peakAtMost" in f and fetch_log["peak"] > f["peakAtMost"]:
                    problem = f"{fetch_log['peak']} requests were in flight at once; at most {f['peakAtMost']} allowed"
            elif kind == "store":
                if "size" in step["store"] and len(store) != step["store"]["size"]:
                    problem = f"expected {step['store']['size']} entries in the store, found {len(store)}"
                texts = store.texts if isinstance(store, SharedStore) else store
                kept = next((k for k, v in [*texts.items(), *secret_store.items()]
                             if step["store"].get("nowhere") and step["store"]["nowhere"] in k + str(v)), None)
                if kept is not None:
                    problem = f"the stores must not contain {_show(step['store']['nowhere'])}, but {kept} does"
            elif kind == "describe":
                md = at.describe()
                missing = next((w for w in step["describe"].get("includes", []) if w not in md), None)
                extra = next((w for w in step["describe"].get("excludes", []) if w in md), None)
                if missing:
                    problem = f'GRAFT.md should contain "{missing}"'
                elif extra:
                    problem = f'GRAFT.md shouldn\'t contain "{extra}"'
            elif kind == "contract":
                async def contract():
                    return at.contract
                problem = check_outcome(step.get("expect"), await attempt(contract))
            elif kind == "try":
                code = "\n".join(step["try"]) if isinstance(step["try"], list) else step["try"]
                devmode = importlib.import_module(make_surface.__module__.rsplit(".", 1)[0] + "._devmode")
                problem = check_outcome(step.get("expect"),
                                        await attempt(lambda: devmode.try_feature(at, code, step.get("args", []))))
            elif kind == "new":
                devmode = importlib.import_module(make_surface.__module__.rsplit(".", 1)[0] + "._devmode")

                async def made():
                    m = devmode.new_feature(s, step["new"])
                    return {"name": m["name"], "args": m["args"], "report": await devmode.try_feature(s, m["source"], m["args"])}
                problem = check_outcome(step.get("expect"), await attempt(made))
            elif kind == "mcp":
                outcome = await attempt(lambda: server_for(at).handle(mcp_line(step["mcp"])))
                problem = check_outcome(expect, outcome) or missing_text(
                    step.get("includes"), text_of(outcome.get("value"))) or extra_text(
                    step.get("excludes"), text_of(outcome.get("value")))
            elif kind == "release":
                contracts.append(json.loads(json.dumps(at.contract)))
            elif kind == "migrate":
                versions = importlib.import_module(package + "._versions")
                outcome = await attempt(lambda: versions.migration_brief(
                    at, step["migrate"], asked=step.get("from"), contracts=contracts,
                    requests=[r["request"] for r in requests]))
                text = (outcome.get("value") or {}).get("markdown", "")
                problem = check_outcome(expect, outcome) or missing_text(step.get("includes"), text) or \
                    extra_text(step.get("excludes"), text)
            elif kind == "requests":
                problem = check_outcome(expect, {"value": requests}) or missing_text(
                    step.get("includes"), "\n".join(r["markdown"] for r in requests))
            elif kind == "approvals":
                who = None if step["approvals"] is True else step["approvals"]

                async def listed():
                    return [shown_approval(a) for a in await s.approvals(who)]
                problem = check_outcome(expect, await attempt(listed))
            elif kind in ("approve", "deny"):
                async def answer():
                    return shown_approval(await getattr(s, kind)(
                        approval_id(step[kind]), **({"user": step["user"]} if "user" in step else {})))
                problem = check_outcome(expect, await attempt(answer))
            elif kind == "serve":
                async def serve():
                    served()
                problem = check_outcome(expect, await attempt(serve))
            elif kind == "panel":
                outcome = await attempt(lambda: ask_panel(step["panel"]))
                value = outcome.get("value")
                text = json.dumps([value["headers"], value["body"]], ensure_ascii=False) if value else ""
                problem = check_outcome(expect, outcome) or missing_text(step.get("includes"), text) or \
                    extra_text(step.get("excludes"), text)
            elif kind == "http":
                async def sent():
                    h = step["http"]
                    if "times" not in h:
                        return await http(h)
                    return sorted(r["status"] for r in await asyncio.gather(*(http(h) for _ in range(h["times"]))))
                outcome = await attempt(sent)
                value = outcome.get("value")
                text = json.dumps([value["headers"], value["body"]], ensure_ascii=False) if isinstance(value, dict) else ""
                problem = check_outcome(expect, outcome) or missing_text(step.get("includes"), text) or \
                    extra_text(step.get("excludes"), text)
            elif kind == "tool":
                outcome = await attempt(lambda: call_tool(step))
                value = outcome.get("value", outcome.get("error"))
                text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
                problem = check_outcome(expect, outcome) or missing_text(step.get("includes"), text) or \
                    extra_text(step.get("excludes"), text)
            elif kind == "installRequests":
                async def asked():
                    who = step["installRequests"]
                    return [{**r, "replaces": [{**x, "id": alias(x["id"])} for x in r["replaces"]]}
                            for r in await s.install_requests(None if who is True else who)]
                outcome = await attempt(asked)
                text = "\n".join(r["markdown"] for r in outcome.get("value") or [])
                problem = check_outcome(expect, outcome) or missing_text(step.get("includes"), text) or \
                    extra_text(step.get("excludes"), text)
            elif kind == "approveInstall":
                outcome = await attempt(lambda: s.approve_install(step["approveInstall"], user=step.get("user")))
                if "value" in outcome:
                    f = features[step["as"]] = outcome["value"]
                    ids[step["as"]] = f.id
                    outcome = {"value": {"id": alias(f.id), "name": f.name, "user": f.user, "hash": f.hash,
                                         "origin": f.origin, "grant": sorted(f.grant)}}
                problem = check_outcome(expect, outcome)
            elif kind == "denyInstall":
                problem = check_outcome(expect, await attempt(lambda: s.deny_install(step["denyInstall"],
                                                                                     user=step.get("user"))))
            elif kind == "cutShort":
                problem = await cut_short(step)
            elif kind == "storeFails":
                shared["storeFails"], shared["storeFailsFor"] = step["storeFails"], step.get("keys")
            elif kind == "work":
                async def worked():
                    todo, heard = [json.loads(j) for j in jobs], []
                    jobs.clear()
                    for job in todo:
                        with s.caused_by(step["cause"] if "cause" in step else job["cause"]):
                            heard.append(await shared["tell"](job, job["user"]))
                    return heard
                problem = check_outcome(expect, await attempt(worked))
            elif kind == "sync":
                async def synced():
                    await s.sync(step["sync"])
                    found = s.features(step["sync"])
                    features.update({alias(f.id): f for f in found})
                    return [alias(f.id) for f in found]
                problem = check_outcome(expect, await attempt(synced))
            elif kind == "together":
                problem = check_outcome(expect, await together(step["together"]))
            elif kind == "authenticated":
                problem = check_outcome({"result": step["authenticated"]}, {"value": shared.get("authenticated", 0)})
            else:
                problem = f"unknown step {json.dumps(step)}"
            await name_approvals()
            if problem:
                return False, f"step {i + 1} ({kind}): {problem}"
        return True, None
    finally:
        processes[current] = (s, features)
        for host, mine in processes.values():
            for f in mine.values():
                f.uninstall()
            host.close()


async def run_suite(only=None, make_surface=graft.surface):
    results = []
    for c in load_suite(only):
        try:
            ok, reason = await run_case(c, make_surface)
        except Exception as error:  # a runner or SDK crash fails the case, not the suite
            ok, reason = False, f"crashed: {type(error).__name__}: {error}"
        results.append((c, ok, reason))
    return results


def main(argv):
    results = asyncio.run(run_suite(argv[1] if len(argv) > 1 else None))
    must_failed = should_failed = 0
    for c, ok, reason in results:
        should = c.get("level") == "should"
        if not ok:
            if should:
                should_failed += 1
            else:
                must_failed += 1
        mark = "✓" if ok else ("!" if should else "✗")
        print(f"{mark} {c['file']} › {c['name']} [{c['spec']}]" + ("" if ok else f"\n    {reason}"))
    passed = sum(1 for _, ok, _ in results if ok)
    warn = f" ({should_failed} SHOULD-level warnings)" if should_failed else ""
    print(f"\n{passed} of {len(results)} cases passed{warn}.")
    print("Not Graft-compatible." if must_failed else f"Graft-compatible with the Graft Protocol {graft.SPEC}.")
    return 1 if must_failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
