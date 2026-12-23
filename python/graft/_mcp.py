"""graft mcp: the host's developer mode as an MCP server, so an agent reaches a surface without being handed a
file. Four tools: guide (GRAFT.md), try (graft try on sample data), migrate (the brief for moving a feature to the
surface's version now) and request_install, which saves a request for a person to approve and never installs anything. JSON-RPC 2.0, one message per line, over stdio
(`python -m graft mcp`); conformance runners call handle() directly. The same rules and answers as src/mcp.js."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sys

from ._builtins import maybe_await
from ._describe import current
from ._devmode import open_dev_mode, render_report, try_feature
from ._request import render_request
from ._surface import SPEC, HostError
from ._versions import migration_brief

PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
STATELESS_VERSIONS = ["2026-07-28"]
META = "io.modelcontextprotocol/"
TOOLS = ["guide", "try", "migrate", "request_install"]
LIVE_TOOLS = ["features", "run", "approvals"]
TRIED_KEEP = 20
TRIED_SIZE = 1024 * 1024


def _clip(text: str, limit: int) -> str:
    return text[:limit] + "…" if len(text) > limit else text


def _object(properties: dict, required=()) -> dict:
    return {"type": "object", "properties": properties, **({"required": list(required)} if required else {}),
            "additionalProperties": False}


def _strings(description: str) -> dict:
    return {"type": "array", "items": {"type": "string"}, "description": description}


SHOWN = 4000  # the most of any one value try shows an agent, as JSON characters: an MCP client may refuse more


def _json_text(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


REPORT = 10000  # the most of a whole report: a longer one has each value cut to less, down to the last of these
LESS = (SHOWN, 1000, 250)


def clip_value(value, shown=SHOWN, by="try"):
    """A value cut to `shown` characters of JSON, saying what was left out: a list keeps its first items whole."""
    text = _json_text(value)
    if len(text) <= shown:
        return value
    whole, fewer = ("", "") if shown == SHOWN or by != "try" else (" in a report this long", ", fewer steps")
    why = (f"{len(text):,} characters as JSON, over the {shown:,} {by} shows{whole}. Ask for less (a shorter date range, "
           f"one account{fewer}), or pick out what you need in a command.")
    if isinstance(value, list):
        kept, size = [], 2
        for item in value:
            length = len(_json_text(item)) + 1
            if size + length > shown:
                break
            kept.append(item)
            size += length
        return [*kept, f"… {len(value) - len(kept)} more of {len(value)} items not shown: the list is {why}"]
    return f"{text[:shown]}… The rest isn't shown: this is {why}"


def _fold_calls(calls: list[dict]) -> list[dict]:
    """Calls with each run of the same one, all ok, as one entry: {…, times, ms: their total}."""
    folded: list[dict] = []
    for call in calls:
        last = folded[-1] if folded else None
        if last and last["ok"] and call["ok"] and last["capability"] == call["capability"]:
            last["ms"] += call["ms"]
            last["times"] = last.get("times", 1) + 1
        else:
            folded.append(dict(call))
    return folded


TRY_STEPS = 50  # the most steps one try takes over MCP: each runs on its own, so more only make the report longer


def _sections_clipped(all: dict, shown: int) -> dict:
    return {k: clip_value(v, shown) for k, v in all.items()}


def _text_clipped(text, shown: int):
    return f"{text[:shown]}… (cut: {len(text):,} characters in all)" if isinstance(text, str) and len(text) > shown \
        else text


KEPT = 256 * 1024  # over this many characters, a step's value is cut as soon as the step is done


def clip_step(step: dict, shown: int = SHOWN, over: int | None = None) -> dict:
    """One step of a report with each result, section, delivery and error over `over` characters cut to `shown`. A
    bigger `over` than `shown` is how try keeps long runs from filling memory."""
    over = shown if over is None else over

    def value(v):
        return clip_value(v, shown) if over == shown or len(_json_text(v)) > over else v

    def text(t):
        return _text_clipped(t, shown) if isinstance(t, str) and len(t) > over else t

    s = dict(step)
    if "result" in s:
        s["result"] = value(s["result"])
    if "error" in s:
        s["error"] = text(s["error"])
    if s.get("sections"):
        s["sections"] = {k: value(v) for k, v in s["sections"].items()}
    if s.get("deliveries"):
        s["deliveries"] = [{**d, **({"result": value(d["result"])} if "result" in d else {}),
                            **({"error": text(d["error"])} if "error" in d else {})}
                           for d in s["deliveries"]]
    return s


def _clip_step_kept(step: dict) -> dict:
    return clip_step(step, SHOWN, KEPT)


def clip_report(report: dict) -> dict:
    """The report cut to what an agent's MCP client takes: every result, section and delivery clipped, repeated calls
    folded."""
    folded = {**report, **({"calls": _fold_calls(report["calls"])} if report.get("calls") is not None else {})}
    for shown in LESS:
        clipped = {**folded, "steps": [clip_step(s, shown) for s in report["steps"]]}
        if report.get("sample"):
            clipped["sample"] = _sections_clipped(report["sample"], shown)
        if len(_json_text(clipped)) <= REPORT:
            break
    return clipped


def slug_of(name: str) -> str:
    """The file name a request is saved under: the feature's name in lowercase words joined by dashes."""
    slug = re.sub(r"^-+|-+$", "", re.sub(r"[^a-z0-9]+", "-", str(name).lower()))
    return re.sub(r"-+$", "", slug[:60]) or "feature"


def unsupported(id, requested) -> dict:
    """The error for an MCP version this server doesn't speak, with the ones it does."""
    supported = [*STATELESS_VERSIONS, *PROTOCOL_VERSIONS]
    return {"jsonrpc": "2.0", "id": id, "error": {
        "code": -32022, "message": f"Unsupported MCP protocol version. This server speaks {', '.join(supported)}",
        "data": {"supported": supported, "requested": _clip(str(requested), 100)}}}


def guide_parts(text: str, size: int = REPORT) -> list[str]:
    """GRAFT.md in parts an MCP client takes: as many whole sections (from one "## " heading to the next) as fit in
    `size` characters, and a longer section split between its lines. Joined, the parts are the text."""
    parts = [""]

    def add(piece):
        if parts[-1] and len(parts[-1]) + len(piece) > size:
            parts.append(piece)
        else:
            parts[-1] += piece

    for section in re.split(r"(?m)^(?=## )", text):
        for piece in [section] if len(section) <= size else re.split(r"(?<=\n)", section):
            add(piece)
    return parts


def _guide_part(app: str, parts: list[str], n) -> str:
    """Part `n` of a guide, saying which it is and how to get the rest."""
    count = len(parts)
    if n != int(n) or not 1 <= n <= count:
        raise ValueError(f"guide has no part {_json_text(n)}: {app}'s GRAFT.md has "
                         + ("only part 1" if count == 1 else f"parts 1 to {count}"))
    n = int(n)
    if count == 1:
        return parts[0]
    next_one = (f'Call guide with {{"part": {n + 1}}} for the next one, and read them all before you write a feature.'
                if n < count else "This is the last one.")
    end = f"\n(End of part {n} of {count}. {next_one})\n" if n < count else ""
    return f"(Part {n} of {count} of {app}'s GRAFT.md. {next_one})\n\n{parts[n - 1].rstrip()}\n{end}"


def _arguments_of(tool: str, args, types: dict) -> dict:
    """Check a tool's arguments: an object with only these keys, each of the right type. Raises naming the fix."""
    if args is None:
        return {}
    if not isinstance(args, dict):
        raise ValueError(f"{tool}'s arguments should be an object, like {{}}")
    for key, value in args.items():
        kind = types.get(key)
        if kind is None:
            raise ValueError(f'{tool} has no argument "{_clip(str(key), 100)}". It takes: '
                             f'{", ".join(types) or "nothing"}')
        ok = {"strings": isinstance(value, list) and all(isinstance(v, str) for v in value),
              "object": isinstance(value, dict), "string": isinstance(value, str),
              "number": isinstance(value, (int, float)) and not isinstance(value, bool)}[kind]
        if not ok:
            wanted = {"strings": "a list of strings", "object": "an object, like {}", "string": "a string",
                      "number": "a number"}[kind]
            raise ValueError(f"{tool}'s {key} should be {wanted}")
    return args


def _scopes_used(contract: dict, feature) -> list[str]:
    """The scopes a feature uses: its needs', its before hooks', and net: and secret: for what it declares."""
    caps = {c["name"]: c for c in contract["capabilities"]}
    hooks = {h["name"]: h for h in contract["before"]}
    return list(dict.fromkeys([
        *(caps[n]["scope"] for n in feature.needs),
        *(hooks[e[7:]]["scope"] for e in feature.on if e.startswith("before.")),
        *(f"net:{d}" for d in feature.network),
        *(f"secret:{s}" for s in feature.secrets),
    ]))


async def request_of(host, source: str, grant=None, why=None, tried=None) -> dict:
    """Check a feature on the host's sample data and build the request to install it. Never installs it anywhere
    else. Raises an error naming the fix."""
    if not source.strip():
        raise ValueError("request_install needs the feature's code in code")
    session = await open_dev_mode(host)
    try:
        s, user = session["surface"], session["user"]
        try:
            feature = await s.install(source, user=user, grant=["*"] if grant is None else grant)
        except Exception as error:
            raise ValueError(f"The feature didn't install on {host.name}'s sample data, so nothing was requested. "
                             f"{re.sub(r'[.]$', '', str(error))}. Fix it, and try it first.") from None
        contract = s.contract
        slug = slug_of(feature.name)
        request = {
            "name": feature.name,
            "file": f"{slug}.js",
            "hash": feature.hash,
            "grant": _scopes_used(contract, feature),
            "needs": list(feature.needs),
            "commands": list(feature.commands),
            "events": list(feature.on),
            "network": list(feature.network),
            "secrets": list(feature.secrets),
            "why": None if not why else _clip(why, 2000),
            "surfaceVersion": host.version,
            "tried": tried,
        }
        return {"slug": slug, "source": source, "request": request,
                "markdown": render_request(contract, request, slug, f"Graft's own surface on {host._extending.name}, as an extension"
                                            if getattr(host, "_extending", None) else None)}
    finally:
        if callable(session.get("close")):
            await maybe_await(session["close"]())
        close = getattr(session["surface"], "close", None)
        if callable(close):
            close()


def _tool_list(host, user=None) -> list[dict]:
    app = host.name
    first = (current(host.contract["capabilities"]) or {}).get("name")
    example = f', "--call", "{first}"' if first else ""
    extending = getattr(host, "_extending", None)
    for_extensions = (f" This server is Graft's own surface on {extending.name}, for extensions: it already does what "
                      "--extensions does, so leave that out of args." if extending else "")
    who = "a person" if user is None else "the user"
    live = "" if user is None else (f", in {app}. Call features to see whether they did. To update a feature of theirs, "
                                    "keep its name: the new one replaces it and gets its saved data")
    tools = [
        {
            "name": "guide",
            "title": f"{app}'s GRAFT.md",
            "description": f"{app}'s GRAFT.md: the whole API for writing a feature for {app}, with its capabilities, "
                           "events, rules and a template. Read it first, all of it: a long one comes in parts, each "
                           "saying how to get the next." + for_extensions,
            "inputSchema": _object({"part": {"type": "integer", "minimum": 1,
                                             "description": "Which part of a long GRAFT.md. Default: 1."}}),
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "try",
            "title": f"Try a feature on {app}'s sample data",
            "description": f"Try a feature on a fresh copy of {app} with sample data, never the real app, and report "
                           "what happened: graft try, as GRAFT.md describes it. code is the feature's source, what "
                           "you would save in my-feature.js. args is what follows the file on graft try's command "
                           f'line, one item per word, like ["Do the thing"{example}]. Leave code and args out to list '
                           f"{app}'s own steps and sample data. The report comes as text and as JSON, and some "
                           "clients show the JSON when the run works and the text when it fails: they are the same "
                           "report." + for_extensions,
            "inputSchema": _object({
                "code": {"type": "string", "description": "The feature's source code."},
                "args": _strings("What follows the file on graft try's command line: steps and options, one per "
                                 "item."),
            }),
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "migrate",
            "title": f"Move a feature to {app} {host.version}",
            "description": f"What an agent needs to move a feature to {app} {host.version}, when it was written for "
                           "an older version: what it uses that changed, what's new, the steps it was tried with, "
                           "and what to do. code is the feature's source as it is now. Changes and installs nothing: "
                           "edit the code, try it, then call request_install.",
            "inputSchema": _object({
                "code": {"type": "string", "description": "The feature's source code, unchanged."},
                "from": {"type": "string", "description": f"The version of {app}'s surface it was written for, like "
                                                          '"1.0.0". Default: the one its install request names, or '
                                                          "the newest before a breaking change."},
            }, ["code"]),
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "request_install",
            "title": f"Ask a person to install a feature in {app}",
            "description": f"Ask {who} to install a feature in {app}. This never installs it: it checks the "
                           'feature installs on the sample data with grant (default ["*"], as in try), then saves '
                           "the code and a request listing exactly the scopes the feature uses, for "
                           f"{'a person' if user is None else 'them'} to approve or refuse{live}. "
                           "Try it first, and end with one whole run in which every step works: the "
                           "request shows the fullest such run of exactly this code, and whoever updates the feature "
                           "later repeats it.",
            "inputSchema": _object({
                "code": {"type": "string", "description": "The feature's source code."},
                "grant": _strings('The scopes it was tried with, as in try\'s --grant: default ["*"]. Add '
                                  "net:<domain> and secret:<name> if it uses them."),
                "why": {"type": "string", "description": "What it does for the person, in a sentence or two."},
            }, ["code"]),
            "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True},
        },
    ]
    if user is None:
        return tools
    return [
        *tools,
        {
            "name": "features",
            "title": f"The user's features in {app}",
            "description": f"The features the user has installed in {app}, with the commands you can run and the input "
                           "each takes, any that aren't running and why, and the install requests waiting for them "
                           "or denied.",
            "inputSchema": _object({}),
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "run",
            "title": f"Run a command in {app}",
            "description": f"Run a command of a feature the user has installed, on their real data in {app}, not the "
                           f"sample data. Call features for the commands. A call that needs the user's approval fails "
                           "and says so: stop there, and run the same command with the same input again once they've "
                           f"approved it in {app}. You can't approve it.",
            "inputSchema": _object({
                "feature": {"type": "string", "description": "The feature's id or name, from features."},
                "command": {"type": "string", "description": "The command's name."},
                "input": {"type": "object", "description": "The command's input. Default: {}."},
            }, ["feature", "command"]),
            "annotations": {"readOnlyHint": False, "destructiveHint": True},
        },
        {
            "name": "approvals",
            "title": f"Calls waiting for the user's approval",
            "description": f"The calls by the user's features that wait for their approval in {app}, and answers not "
                           f"used yet. Only the user can answer, in {app}.",
            "inputSchema": _object({}),
            "annotations": {"readOnlyHint": True},
        },
    ]


def _hash_of(source: str) -> str:
    return f"sha256:{hashlib.sha256(source.encode('utf-8')).hexdigest()}"


def _no_constants(name):
    raise ValueError(name)


def read_json(text: str):
    """JSON as JavaScript reads it: no NaN or Infinity. Raises ValueError, also for nesting too deep to read."""
    try:
        return json.loads(text, parse_constant=_no_constants)
    except RecursionError:
        raise ValueError("nested too deep") from None


ABSENT = object()


def version_in(params):
    """The MCP version a request names in its _meta, or ABSENT."""
    meta = params.get("_meta") if isinstance(params, dict) else None
    return meta.get(f"{META}protocolVersion", ABSENT) if isinstance(meta, dict) else ABSENT


def _reply(id, result) -> dict:
    return {"jsonrpc": "2.0", "id": id, "result": result}


def _fail(id, code, message) -> dict:
    return {"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}}


def _tool_json(value, is_error=False) -> dict:
    return {"content": [{"type": "text", "text": json.dumps(value, indent=2, ensure_ascii=False)}],
            "structuredContent": value, "isError": is_error}


class LocalDev:
    """The developer mode of a surface in this process: what try, migrate and request_install need from it."""

    def __init__(self, host, contracts=lambda: []):
        self.host = host
        self.contracts = contracts

    async def try_feature(self, code, args):
        """try as an MCP client runs it: each step cut down as soon as it's done, so a long run can't fill memory."""
        return await try_feature(self.host, code, args, most_steps=TRY_STEPS, clip_step=_clip_step_kept)

    async def request(self, code, grant, why, tried):
        return await request_of(self.host, code, grant, why, tried)

    async def migrate(self, code, asked, requests):
        return await migration_brief(self.host, code, asked=asked, contracts=await maybe_await(self.contracts()),
                                     requests=requests, with_code=False)


class McpServer:
    """An MCP server over the host's developer mode. `handle(line)` takes one JSON-RPC message, as text, and
    returns the response, or None when there's nothing to answer (a notification). `save(made)` keeps a request
    for a person, made of slug, source, request and markdown, and returns where it went. For migrate, `contracts()` gives the contracts the host
    saved, and `requests()` the requests saved before. With `user`, `host` is the real app: the server acts for
    that signed-in user, has the tools features, run and approvals too, and keeps requests on the surface, where
    `save` is only told of them. `dev` runs the developer mode; default: host's own, in this process."""

    def __init__(self, host, save, contracts=lambda: [], requests=lambda: [], user=None, dev=None):
        self.host = host
        self.save = save
        self.requests = requests
        self.user = user
        self.dev = dev or LocalDev(host, contracts)
        self.tools = TOOLS if user is None else [*TOOLS, *LIVE_TOOLS]
        self._passed: dict[str, dict] = {}

    async def _guide(self, args):
        part = _arguments_of("guide", args, {"part": "number"}).get("part", 1)
        text = self.host.describe() if self.user is None else self.host._describe({**self.host.contract, "devMode": True})
        return {"content": [{"type": "text", "text": _guide_part(self.host.name, guide_parts(text), part)}]}

    async def _try(self, args):
        args = _arguments_of("try", args, {"code": "string", "args": "strings"})
        code, rest = args.get("code"), args.get("args") or []
        report = clip_report(await self.dev.try_feature(code, rest))
        if code is not None and report["ok"] and report["steps"]:
            hash = _hash_of(code)
            before = self._passed.pop(hash, None)
            steps = len(report["steps"])
            self._passed[hash] = before if before and before["steps"] > steps else {"args": rest, "steps": steps}
            while len(self._passed) > 1 and (len(self._passed) > TRIED_KEEP
                                             or len(_json_text(list(self._passed.values()))) > TRIED_SIZE):
                del self._passed[next(iter(self._passed))]
        return {"content": [{"type": "text", "text": render_report(report)}], "structuredContent": report,
                "isError": not report["ok"]}

    async def _migrate(self, args):
        args = _arguments_of("migrate", args, {"code": "string", "from": "string"})
        if "code" not in args:
            raise ValueError("migrate needs the feature's code in code")
        requests = await maybe_await(self.requests()) if self.user is None else await self.host._history(self.user)
        brief = await self.dev.migrate(args["code"], args.get("from"), requests)
        return {"content": [{"type": "text", "text": brief["markdown"]}], "structuredContent": brief}

    async def _request_install(self, args):
        args = _arguments_of("request_install", args, {"code": "string", "grant": "strings", "why": "string"})
        if "code" not in args:
            raise ValueError("request_install needs the feature's code in code")
        made = await self.dev.request(args["code"], args.get("grant"), args.get("why"),
                                      (self._passed.get(_hash_of(args["code"])) or {}).get("args"))
        name, scopes = made["request"]["name"], made["request"]["grant"]
        if self.user is not None:
            return await self._ask(made, name, scopes)
        where = await maybe_await(self.save(made))
        return {
            "content": [{"type": "text", "text": f'Saved the request to install "{name}" in {self.host.name}: '
                                                 f"{where}. Nothing is installed: a person reviews the scopes it "
                                                 f"asks for ({', '.join(scopes) or 'none'}) and installs it "
                                                 "themselves, or refuses. You can't install it."}],
            "structuredContent": {"request": made["request"], "saved": where},
        }

    async def _ask(self, made, name, scopes):
        app, user, at = self.host.name, self.user, made["request"]["surfaceVersion"]
        if at != self.host.version:
            raise ValueError(f"{app} is at {self.host.version}, but its developer mode is at {at}, so nothing was "
                             f"requested. Tell the user that {app}'s graft.dev.py needs the same version")
        asked = await self.host._request_install(user, made)
        await maybe_await(self.save(asked))
        return {
            "content": [{"type": "text", "text": f'Asked the user to install "{name}" in {app}: request {asked["id"]}. '
                                                 "Nothing is installed: they review the scopes it asks for "
                                                 f"({', '.join(scopes) or 'none'}) and approve or deny it in {app}. "
                                                 "You can't approve it. Call features to see what they answered."}],
            "structuredContent": {"request": {"id": asked["id"], "status": asked["status"], **made["request"]}},
        }

    async def _features(self, args):
        _arguments_of("features", args, {})
        await self.host.sync(self.user)
        commands = self.host.commands(self.user)
        return _tool_json({
            "features": [
                *({"id": f.id, "name": f.name, "running": True, "hash": f.hash, "surfaceVersion": f.surface_version,
                   "grant": sorted(f.grant), "events": list(f.on),
                   "commands": [{"command": c["command"], "does": c["does"], "input": c["input"]}
                                for c in commands if c["id"] == f.id]} for f in self.host.features(self.user)),
                *({"id": k["id"], "name": k["name"], "running": False, "error": k["error"]}
                  for k in await self.host.kept(self.user)),
            ],
            "requests": [{k: r[k] for k in ("id", "name", "hash", "status", "at")}
                         for r in await self.host.install_requests(self.user)],
        })

    async def _run(self, args):
        args = _arguments_of("run", args, {"feature": "string", "command": "string", "input": "object"})
        if "feature" not in args or "command" not in args:
            raise ValueError("run needs feature and command. Call features for what there is")
        await self.host.sync(self.user)
        wanted, command, mine = args["feature"], args["command"], self.host.features(self.user)
        named = [f for f in mine if f.id == wanted] or [f for f in mine if f.name == wanted]
        if not named:
            raise ValueError(f'The user has no running feature "{_clip(wanted, 100)}". They have: '
                             f'{", ".join(f"{f.name} ({f.id})" for f in mine) or "none"}. Call features for more')
        if len(named) > 1:
            raise ValueError(f'The user has {len(named)} features named "{_clip(wanted, 100)}". Pass the id: '
                             f'{", ".join(f.id for f in named)}')
        feature = named[0]
        done = {"feature": feature.name, "id": feature.id, "command": _clip(command, 100)}
        try:
            result = await feature.run(command, args.get("input", {}))
        except HostError:
            raise
        except Exception as error:
            return _tool_json({"ok": False, **done, "error": _clip(str(error), SHOWN)}, True)
        return _tool_json({"ok": True, **done, "result": clip_value(result, REPORT, "run")})

    async def _approvals(self, args):
        _arguments_of("approvals", args, {})
        return _tool_json({"approvals": [
            {"id": a["id"], "feature": a["feature"], "featureId": a["feature_id"], "capability": a["capability"],
             "does": a["does"], "input": clip_value(a["input"], LESS[1], "approvals"), "status": a["status"],
             "at": a["at"], "expiresAt": a["expires_at"]} for a in await self.host.approvals(self.user)]})

    async def _call(self, id, params):
        name = params.get("name")
        if not isinstance(name, str):
            return _fail(id, -32602, f"tools/call needs the tool's name in params.name: {', '.join(self.tools)}")
        if name not in self.tools:
            return _fail(id, -32602, f'Unknown tool "{_clip(name, 100)}". Tools: {", ".join(self.tools)}')
        try:
            return _reply(id, await getattr(self, f"_{name}")(params.get("arguments")))
        except Exception as error:
            text = str(error)
            if self.user is not None and isinstance(error, HostError):
                print(f"Graft: {name} failed for {self.user}: {error}", file=sys.stderr)
                text = (f"{self.host.name} had a problem of its own, so {name} didn't go through. Try again later, and "
                        f"tell the user if it keeps failing")
            return _reply(id, {"content": [{"type": "text", "text": text}], "isError": True})

    async def _stateless(self, id, method, params):
        """One request of an MCP version in which each names its version, so there's no handshake."""
        def complete(result):
            return _reply(id, {"resultType": "complete", **result, "_meta": {f"{META}serverInfo": self._info()}})

        fresh = {"ttlMs": 0, "cacheScope": "private"}
        if method == "server/discover":
            return complete({"supportedVersions": STATELESS_VERSIONS, "capabilities": {"tools": {}},
                             "instructions": self._instructions(), **fresh})
        if method == "tools/list":
            return complete({"tools": _tool_list(self.host, self.user), **fresh})
        if method != "tools/call":
            return _fail(id, -32601, f"Method not found: {_clip(method, 100)}. This server answers server/discover, "
                                     "tools/list and tools/call")
        answer = await self._call(id, params)
        return answer if "error" in answer else complete(answer["result"])

    def _info(self) -> dict:
        title = f"{self.host.name} (Graft developer mode)" if self.user is None else f"{self.host.name} (Graft)"
        return {"name": "graft", "title": title, "version": SPEC.split("/")[1]}

    def _instructions(self) -> str:
        app, user = self.host.name, self.user
        if user is None:
            return (f"{app}'s Graft surface, in developer mode. Read guide first: it is the whole API. "
                    "Write a feature, run it with try on sample data (never the real app), fix what "
                    "fails, then call request_install so a person can approve the scopes it uses.")
        return (f"{app}'s Graft surface, for the user who signed you in. To build a feature, read guide first: it is the whole API. Run it "
                f"with try on sample data (never the user's), fix what fails, then call request_install: the user approves "
                f"it in {app}, not you. Then features lists its commands, and run runs them on the user's real data.")

    async def handle(self, line: str):
        try:
            message = read_json(line)
        except ValueError:
            return _fail(None, -32700, "Parse error: send one JSON-RPC message per line")
        is_object = isinstance(message, dict)
        if is_object and "method" not in message and ("result" in message or "error" in message):
            return None
        raw_id = message.get("id") if is_object else None
        id = raw_id if isinstance(raw_id, (str, int, float)) and not isinstance(raw_id, bool) else None
        if not is_object or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
            return _fail(id, -32600, 'Invalid request: send {"jsonrpc":"2.0","id":1,"method":"...","params":{...}}')
        if "id" not in message:
            return None
        params = message.get("params") if isinstance(message.get("params"), (dict, list)) else {}
        if isinstance(params, list):
            params = {}
        method = message["method"]
        version = version_in(params)
        if version is not ABSENT and version not in PROTOCOL_VERSIONS:
            if version not in STATELESS_VERSIONS:
                return unsupported(id, version)
            return await self._stateless(id, method, params)
        if method == "initialize":
            asked = params.get("protocolVersion")
            return _reply(id, {
                "protocolVersion": asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
                "capabilities": {"tools": {}},
                "serverInfo": self._info(),
                "instructions": self._instructions(),
            })
        if method == "ping":
            return _reply(id, {})
        if method == "tools/list":
            return _reply(id, {"tools": _tool_list(self.host, self.user)})
        if method == "tools/call":
            return await self._call(id, params)
        return _fail(id, -32601, f"Method not found: {_clip(method, 100)}. This server answers initialize, ping, "
                                 "tools/list and tools/call")


def mcp_server(host, save, contracts=lambda: [], requests=lambda: [], user=None, dev=None) -> McpServer:
    return McpServer(host, save, contracts, requests, user, dev)


async def serve_stdio(host, save, contracts=lambda: [], requests=lambda: [], input=None, output=None) -> None:
    """Serve over stdio: one JSON-RPC message per line in, one per line out, answered in order."""
    server = McpServer(host, save, contracts, requests)
    input = input or sys.stdin
    output = output or sys.stdout
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, input.readline)
        if not line:
            return
        if not line.strip():
            continue
        response = await server.handle(line)
        if response is not None:
            output.write(json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n")
            output.flush()
