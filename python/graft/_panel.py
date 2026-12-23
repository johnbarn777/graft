"""The server side of <graft-panel>: panel() serves its JavaScript (graft-panel.js, the same file as the Node SDK's) and
the small JSON API behind it, for the app to mount at a path of its own. Who is asking comes only from the app's
`user(request)`, and every action passes it on, so an id from the browser never reaches another user's things.
The same rules and answers as src/panel.js."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sys
import traceback
from collections.abc import Mapping
from pathlib import Path
from urllib.parse import urlsplit

from ._builtins import maybe_await
from ._request import plain
from ._serve import BODY_MAX, SIGN_IN_SECONDS, HungUp, Response, _asgi, _body_of
from ._surface import GraftError, HostError, Surface
from ._versions import tried_line

# The most the browser is sent of each: characters of a result, of code and of an approval's input; and how many things.
RESULT = 50_000
ITEMS = 200
CODE = 200_000
INPUT = 50_000
COMMANDS = 200
FIELDS = 50
ASKS = 100
LOG = 50
TOO_MANY = (f"It asks for more than {ASKS} things, too many to show, so it can't be installed here. Ask for a version "
            "that names only what it needs")

_WORKING: set = set()  # actions under way, finished also when the browser hangs up


def _clip(text: str, most: int) -> str:
    return text[:most] + "…" if len(text) > most else text


def _line(text, most: int = 100) -> str | None:
    """Words of a feature or an agent, on one line without hidden characters."""
    return None if text is None else _clip(plain(str(text)[:20_000]), most)


def _pretty(value) -> str:
    return json.dumps(value, indent=2, ensure_ascii=False)


def _cut(value, most: int) -> dict:
    """A value whole, or the start of a long list and how many items it has, or the start of its text and how long
    that is."""
    if isinstance(value, list) and len(value) > ITEMS:
        return {**_cut(value[:ITEMS], most), "items": len(value)}
    try:
        text = value if isinstance(value, str) else _pretty(value)
    except (RecursionError, ValueError):
        return {"text": "It is nested too deeply to show.", "size": None}
    return {"value": value} if len(text) <= most else {"text": text[:most], "size": len(text)}


def _foreign(headers: dict, reading: bool) -> str | None:
    """Why a request isn't from a page of this app, or None. A page elsewhere can't send x-graft without the app's
    leave (CORS), and the browser itself says where a request comes from. An action with no word from the browser is
    refused. Schemes aren't compared, since a proxy that ends TLS hides the app's own."""
    if "x-graft" not in headers:
        return "Only the Graft panel's own requests are answered here. They carry an X-Graft header"
    if "sec-fetch-site" in headers:
        return None if headers["sec-fetch-site"] == "same-origin" else "This request comes from another site"
    if "origin" not in headers:
        return None if reading else ("The browser didn't say which site this comes from. Pass its Origin and "
                                     "Sec-Fetch-Site headers on to the app")
    try:
        origin = urlsplit(headers["origin"])
        port = origin.port
        named = origin.hostname or ""
        named = f"[{named}]" if ":" in named else named
        found = named if port in (None, {"http": 80, "https": 443}.get(origin.scheme)) else f"{named}:{port}"
    except ValueError:
        found = ""
    if found and found == headers.get("host", "").lower():
        return None
    return ("This request comes from another site. If a proxy is in front of the app, have it pass the Host header on "
            "as it came")


def panel(surface: Surface, *, user, log=None, mcp: str | None = None):
    """The screens for a surface's features, to mount in your own web server at one path, like /graft. It serves the
    JavaScript of `<graft-panel src="/graft">` and what that asks for. It's an ASGI app, so Starlette and FastAPI take
    `app.mount("/graft", graft.panel(surface, user=...))`, and also an async function
    `respond(method, path, headers, body, request)` that returns a Response with status, headers and body.

    `user` gets the request as your server has it (the ASGI scope, or the `request` you pass on), and returns the
    signed-in user's id from the app's own session, or None to refuse. `log` returns a user's saved audit entries;
    default: this process's. `mcp` is the address of your endpoint(), which the panel shows to people who want to
    connect an agent."""
    if not isinstance(surface, Surface):
        raise GraftError("panel() needs the app's surface: panel(surface, user=lambda request: id)")
    if not callable(user):
        raise GraftError("panel() needs user=lambda request: id, which returns the signed-in user's id from your app's own "
                         "session, or None to refuse. Without it, anyone could act as any user")
    s, user_of = surface, user
    entries_of = log or (lambda who: [e for e in reversed(s.audit_log) if e.get("user") == who])
    script = (Path(__file__).parent / "graft-panel.js").read_bytes()
    tag = f'"{hashlib.sha256(script).hexdigest()}"'

    def uses(events, asks):
        """What a feature or a request may do, and what it listens for, in the surface's words."""
        return {"asks": asks[:ASKS], "tooMany": len(asks) > ASKS,
                "events": [e.get("label") or e["means"] for e in s.contract["events"] if e["name"] in events]}

    def names(commands):
        return {"commands": [_line(c) for c in commands[:FIELDS]], "more": max(0, len(commands) - FIELDS)}

    def request_uses(r):
        return uses(r["events"], s._asks(r["needs"], r["events"], r["network"], r["secrets"]))

    async def state(who):
        await s.sync(who)
        found = [e for e in await maybe_await(entries_of(who)) if e.get("user") == who]
        entries = sorted(found, key=lambda e: e["at"], reverse=True)
        features, commands = s.features(who), s.commands(who)

        def last_run(f):
            return f.stats["last_run_at"] or next(
                (e["at"] for e in entries if e.get("feature_id") == f.id and not e["capability"].startswith("graft.")), None)

        def request(r):
            had = {scope for old in r["replaces"] for scope in old["grant"]} if r["replaces"] else None
            used = request_uses(r)
            used["asks"] = [{**a, **({"added": True} if had is not None and a["scope"] not in had else {})} for a in used["asks"]]
            return {"id": r["id"], "name": _line(r["name"]), "why": _line(r["why"], 2000), "at": r["at"], **used,
                    **names(r["commands"]), "replaces": had is not None,
                    "tried": _line(tried_line(r["file"], r["tried"]), 1000) if r["tried"] else None}

        def approval(a):
            text, run = _pretty(a["input"]), a.get("run")
            whole = _pretty(run["input"]) if run else ""
            again = run and len(whole) <= INPUT and any(c["id"] == a["feature_id"] and c["command"] == run["command"] for c in commands)
            return {"id": a["id"], "featureId": a["feature_id"], "feature": _line(a["feature"]), "capability": a["capability"],
                    "label": a["label"], "explanation": _line(a["explanation"], 301), "status": a["status"], "at": a["at"], "expiresAt": a["expires_at"],
                    "input": text if len(text) <= INPUT else None, "size": len(text),
                    "run": {**run, "name": _line(run["command"]), "text": whole} if again else None}

        return {
            "app": s.name,
            "mcp": mcp,
            "features": [{"id": f.id, "name": _line(f.name), "installedAt": f.stats["installed_at"], "lastRunAt": last_run(f),
                          **uses(f.on, s._asks(f.needs, f.on, f.network, f.secrets))} for f in features],
            "notRunning": [{"id": k["id"], "name": _line(k["name"]), "error": _line(k["error"], 1000)} for k in await s.kept(who)],
            "commands": [{"id": c["id"], "feature": _line(c["feature"]), "command": c["command"], "name": _line(c["command"]),
                          "does": _line(c["does"], 500), "input": c["input"] and dict(list(c["input"].items())[:FIELDS])}
                         for c in commands[:COMMANDS]],
            "moreCommands": max(0, len(commands) - COMMANDS),
            "requests": [request(r) for r in await s.install_requests(who) if r["status"] == "waiting"],
            "approvals": [approval(a) for a in await s.approvals(who) if a["status"] != "denied"],
            "secrets": await s.secrets(who),
            "log": [{"at": e["at"], "feature": _line(e.get("feature")), "capability": _line(e["capability"]), "ok": e["ok"],
                     "outcome": e.get("outcome"), "internal": e.get("internal") is True, "waiting": e.get("waiting") is True, "detail": _line(e.get("detail"), 300),
                     "error": None if e.get("internal") else _line(e.get("error"), 1000)} for e in entries[:LOG]],
        }

    async def run(who, given):
        await s.sync(who)
        found = next((c for c in s.commands(who) if c["id"] == given.get("id") and c["command"] == given.get("command")), None)
        if found is None:
            raise GraftError("You have no such command. Its feature may have been uninstalled or updated: reload the page")
        value = given.get("input")
        return _cut(await found["run"]({} if value is None else value), RESULT)

    async def uninstall(who, given):
        await s.uninstall(str(given.get("id")), user=who)

    async def inspect(who, given):
        await s.sync(who)
        found = await s.inspect(given.get("source"))
        used = uses(found["events"], found["asks"])
        if used.pop("tooMany"):
            raise GraftError(TOO_MANY)
        had = [*(f.name for f in s.features(who)), *(k["name"] for k in await s.kept(who))]
        return {"name": found["name"], "label": _line(found["name"]), **used, **names([c["name"] for c in found["commands"]]),
                "replaces": found["name"] in had}

    async def install(who, given):
        name, scopes = given.get("name"), given.get("scopes")
        if not isinstance(name, str) or not isinstance(scopes, list) or not all(isinstance(x, str) for x in scopes):
            raise GraftError("Send source, name and scopes, as inspect returned them")
        await s.install(given.get("source"), user=who, name=name, grant=scopes)

    async def approve(who, given):
        asked = next((a for a in await s.approvals(who) if a["id"] == given.get("id")), None)
        if asked and len(_pretty(asked["input"])) > INPUT:
            raise GraftError("Its input is too long to show, so it can't be approved here. Say no, and run it with less at a time")
        await s.approve(str(given.get("id")), user=who)

    async def deny(who, given):
        await s.deny(str(given.get("id")), user=who)

    async def asked_for(who, given):
        return next((r for r in await s.install_requests(who) if r["id"] == given.get("id")), None)

    async def approve_install(who, given):
        asked = await asked_for(who, given)
        if asked and request_uses(asked)["tooMany"]:
            raise GraftError(TOO_MANY)
        await s.approve_install(str(given.get("id")), user=who)

    async def deny_install(who, given):
        await s.deny_install(str(given.get("id")), user=who)

    async def code(who, given):
        asked = await asked_for(who, given)
        if asked is None:
            raise GraftError("No such install request is waiting. It may have been answered already: reload the page")
        return _cut(asked["source"], CODE)

    async def set_secret(who, given):
        await s.set_secret(who, str(given.get("name")), given.get("value") or None)

    actions = {"run": run, "uninstall": uninstall, "inspect": inspect, "install": install, "approve": approve, "deny": deny,
               "approveInstall": approve_install, "denyInstall": deny_install, "code": code, "setSecret": set_secret}

    def answer(status, body, **extra):
        headers = {"cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
                   "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "content-type": "application/json",
                   **{k.replace("_", "-"): v for k, v in extra.items()}}
        return Response(status, headers, body if isinstance(body, bytes) else json.dumps(body, separators=(",", ":")).encode())

    def refuse(status, error, **extra):
        return answer(status, {"error": error}, **extra)

    async def signed_in(request):
        async def ask():
            return await maybe_await(user_of(request))
        try:
            return await asyncio.wait_for(ask(), SIGN_IN_SECONDS)
        except Exception:
            print("Graft: panel()'s user(request) failed, so nobody was signed in:", file=sys.stderr)
            traceback.print_exc()
            return None

    async def finished(work):
        """An action's answer. If the browser hangs up (this is cancelled), the action still finishes: half of one
        could lose what the user has."""
        task = asyncio.ensure_future(work)
        _WORKING.add(task)

        def over(done):
            _WORKING.discard(done)
            done.cancelled() or done.exception()

        task.add_done_callback(over)
        return await asyncio.shield(task)

    async def respond(method: str, path: str, given: Mapping, body=b"", request=None) -> Response:
        headers = {str(k).lower(): str(v) for k, v in given.items()}
        what = re.split(r"[?#]", path)[0].rsplit("/", 1)[-1]
        act = actions.get(what)
        if act is None and what not in ("state", "panel.js"):
            return refuse(404, 'Nothing is here. <graft-panel src="..."> takes the path panel() is mounted at, and asks for '
                               "what's under it")
        expected = "POST" if act else "GET"
        if method != expected:
            return refuse(405, f"Use {expected}", allow=expected)
        if what == "panel.js":
            fresh = headers.get("if-none-match") == tag
            return answer(304 if fresh else 200, b"" if fresh else script, content_type="text/javascript; charset=utf-8",
                          cache_control="no-cache", etag=tag)
        why = _foreign(headers, act is None)
        if why:
            return refuse(403, why)
        who = await signed_in(headers if request is None else request)
        if who is None or who is False or who == "":
            return refuse(401, "Sign in first")
        if not isinstance(who, str):
            return refuse(500, "panel()'s user(request) should return the user's id as a string, or nothing to refuse. It "
                               "returned something else, so nobody was signed in")
        try:
            if act is None:
                return answer(200, await state(who))
            if not re.match(r"application/json\s*(;|$)", headers.get("content-type", ""), re.I):
                return refuse(415, "Send Content-Type: application/json")
            raw = await _body_of(body)
            raw = raw.encode("utf-8", "surrogatepass") if isinstance(raw, str) else raw
            if raw is None or len(raw) > BODY_MAX:
                return refuse(413, f"Send up to {BODY_MAX:,} bytes")
            try:
                value = json.loads(bytes(raw).decode("utf-8"))
            except (ValueError, RecursionError):
                value = None
            if not isinstance(value, dict):
                return refuse(400, "Send a JSON object")
            return answer(200, await finished(act(who, value)) or {})
        except HungUp:
            raise
        except Exception as error:
            if act and isinstance(error, GraftError) and not isinstance(error, HostError):
                return refuse(400, _line(error, 1000))
            print(f"Graft: the panel's {what} failed:", file=sys.stderr)
            traceback.print_exc()
            return refuse(500, f"{s.name} had a problem of its own, so this may not have gone through. Try again later")

    async def either(*args, **named):
        if args and isinstance(args[0], Mapping):
            scope = args[0]
            return await _asgi(lambda method, headers, body: respond(method, scope["path"], headers, body, scope), *args)
        return await respond(*args, **named)

    return either
