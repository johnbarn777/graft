"""An install request as Markdown, for the person who decides. The feature's name, the reason and the steps it was
tried with are the agent's own words, so they are kept to one plain line each, with no links, HTML or code of their
own: they can't pass for Graft's text, also where a host renders it.
The same text as src/request.js."""

from __future__ import annotations

import json
import re

from ._versions import tried_line

COMMANDS = 50  # the most a request lists by name, so that none push the rest of it out of sight
_SPACE = re.compile("[\\s\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]+")
# Characters that show nothing or reorder text: Unicode's format characters, and marks that join or hide others.
_HIDDEN = re.compile("[\u00ad\u034f\u061c\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff"
                     "\ufff9-\ufffb\U000e0000-\U000e007f]")
# Characters that look like a space but aren't one, so they could pad a line out to look like several.
_BLANK = re.compile("[\u115f\u1160\u2800\u3164\uffa0]")


def plain(text) -> str:
    """The agent's words on one line, without control characters, the ones that reorder text, or ones that show
    nothing."""
    text = re.sub("[\ud800-\udfff]", "\ufffd", str(text))
    return _SPACE.sub(" ", _BLANK.sub(" ", _HIDDEN.sub("", text))).strip()


def _clip(text: str, limit: int) -> str:
    return text[:limit] + "…" if len(text) > limit else text


def _words(text, limit: int = 100) -> str:
    """The same for Markdown, up to `limit` characters: shown as written, never as a link, an image, HTML, an entity
    or code. Bare addresses are escaped too, since GitHub's Markdown makes links of them."""
    text = re.sub(r"[\\`\[<&@]", r"\\\g<0>", _clip(plain(text), limit))
    return re.sub(r"\b(www)\.", r"\1\\.", text.replace("://", ":\\/\\/"), flags=re.IGNORECASE)


def _code(text) -> str:
    """A line of code for Markdown, in a fence longer than any run of backticks in it."""
    line = _clip(plain(text), 1000)
    fence = "`" * (1 + max([0, *(len(run) for run in re.findall("`+", line))]))
    return f"`{line}`" if fence == "`" else f"{fence} {line} {fence}"


def _quoted(value) -> str:
    return _words(json.dumps(value, ensure_ascii=False))


def _render(contract: dict, request: dict, intro: str, ending: str, replaces=()) -> str:
    caps = {c["name"]: c for c in contract["capabilities"]}
    hooks = {h["name"]: h for h in contract["before"]}
    secrets = {s["name"]: s for s in contract["secrets"]}

    def lines(scope: str) -> list[str]:
        if scope.startswith("net:"):
            return [f"- `{scope}`: sends requests to {scope[4:]}"]
        if scope.startswith("secret:"):
            secret = secrets.get(scope[7:])
            return [f"- `{scope}`: has {contract['name']} add your {scope[7:]} key to its requests"
                    f"{' to ' + secret['domain'] if secret else ''}; it never sees the key"]
        calls = [f"  - calls {n} ({caps[n]['effect']}{', asks you first each time' if caps[n]['approval'] else ''}): "
                 f"{caps[n].get('label') or caps[n]['does']}" for n in request["needs"] if n in caps and caps[n]["scope"] == scope]
        asks = [f"  - is asked before {e[7:]}: {hooks[e[7:]].get('label') or hooks[e[7:]]['means']}" for e in request["events"]
                if e.startswith("before.") and e[7:] in hooks and hooks[e[7:]]["scope"] == scope]
        return [f"- `{scope}`, so that it:", *calls, *asks]

    commands = [_quoted(c) for c in request["commands"][:COMMANDS]]
    if len(request["commands"]) > COMMANDS:
        commands.append(f"and {len(request['commands']) - COMMANDS} more")
    return "\n".join([
        f"# Install request: {_words(request['name'])}",
        "",
        intro,
        "",
        f"Why: {'(the agent gave no reason)' if request['why'] is None else _words(request['why'], 2000)}",
        "",
        "## Scopes to grant",
        "",
        *([line for s in request["grant"] for line in lines(s)] if request["grant"] else ["It asks for no scopes."]),
        "",
        "## What it adds",
        "",
        f"- Commands: {', '.join(commands) or 'none'}",
        f"- Listens for: {', '.join(request['events']) or 'nothing'}",
        f"- Code: {request['file']} ({request['hash']})",
        f"- Written for: {contract['name']} {request['surfaceVersion']}",
        "- Tried with: " + (_code(tried_line(request['file'], request['tried'])) if request["tried"]
                            else "no run in which every step worked, only that it installs"),
        *replaces,
        "",
        ending,
    ]) + "\n"


def render_request(contract: dict, request: dict, slug: str, where: str | None = None) -> str:
    """A request graft mcp saved as files."""
    where = where or contract["name"]
    return _render(
        contract, request,
        f"An agent asks you to install this feature in {where}. Nothing is installed until you do it.",
        f"To approve, install {request['file']} in {where} for yourself, named {_quoted(request['name'])} so its "
        "saved data carries over to later versions, granting exactly these scopes. That replaces an older version of "
        f"that name and keeps its data; uninstalling it first would delete that. To refuse, delete {slug}.js, {slug}.json and {slug}.md.")


def render_live_request(contract: dict, request: dict, replaces: list[dict]) -> str:
    """A request kept by a surface that serve() serves, with what approving it replaces."""
    old = []
    for r in replaces:
        added = ", ".join(f"`{s}`" for s in request["grant"] if s not in r["grant"])
        old.append(f"- Replaces: your installed {_words(request['name'])} ({r['id']}, {r['hash']}), whose saved data it "
                   f"gets. {'New scopes: ' + added if added else 'No new scopes'}")
    return _render(
        contract, request,
        f"An agent you signed in asks to install this feature in {contract['name']} for you. Nothing is installed until "
        "you approve it.",
        f"This is request {request['id']}. Approving it installs exactly this code with exactly these scopes.",
        old or ["- Replaces: nothing that's installed"])
