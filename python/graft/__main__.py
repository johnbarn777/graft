"""graft: developer mode for any app with a Graft surface.

    python -m graft try <feature.js> [steps] [options]   try a feature on the app's sample data
    python -m graft try                                  list the app's own steps and its sample data
    python -m graft new <feature.js>                     write GRAFT.md's feature template to a new file
    python -m graft guide                                print the app's GRAFT.md
    python -m graft contract                             print the app's contract as JSON, to save for each version
    python -m graft migrate <feature.js> [--from 1.0.0]  print what an agent needs to move a feature to the version now
    python -m graft mcp                                  serve guide, try, migrate and request_install to an agent over MCP (stdio)
    python -m graft serve                                serve the real app to its signed-in users' agents over MCP (HTTP)

Add --extensions to any of them to work on Graft's own surface on the app instead, for extensions.

The app is found through graft.dev.py, in this folder or one above (or --host <file>): a module with the
app's surface, made with dev_mode, at module level.
"""

from __future__ import annotations

import asyncio
import json
import re
import signal
import sys
import threading
from pathlib import Path

from ._devmode import USAGE, new_feature, render_report, try_feature
from ._hostfile import CONTRACTS, DEV_FILE, REQUESTS, SERVE_FILE, find_up, load_dev, load_surface, read_all
from ._mcp import serve_stdio
from ._request import plain
from ._serve import serve
from ._surface import GraftError, Surface
from ._versions import migration_brief

SERVE_HELP = """Type here to answer for the app's users:
  requests        the installs agents asked for, with what each would do
  approvals       the calls waiting for a person's yes
  approve <id>    say yes to one, like approve r1 or approve a1
  deny <id>       say no"""


def find_host(explicit: str | None) -> tuple[Surface, Path]:
    path = Path(explicit).resolve() if explicit else find_up(DEV_FILE)
    if path is None:
        raise GraftError(f"No {DEV_FILE} here or in a folder above. Run graft in the app's folder, or pass "
                         f"--host <path to its {DEV_FILE}>")
    return load_dev(path), path


async def answer_typed(host: Surface, line: str) -> str | None:
    """Answer install requests and approvals typed in the terminal that runs graft serve."""
    words = line.split()
    if not words:
        return None
    if words == ["requests"]:
        waiting = [r for r in await host.install_requests() if r["status"] == "waiting"]
        return "\n".join(_shown(r) for r in waiting) or "No install requests are waiting."
    if words == ["approvals"]:
        return "\n".join(map(_shown_call, await _waiting(host))) or "No calls are waiting."
    if len(words) == 2 and words[0] in ("approve", "deny"):
        word, id = words
        if re.fullmatch(r"r[0-9]+", id):
            if word == "deny":
                await host.deny_install(id)
                return f"Denied {id}."
            f = await host.approve_install(id)
            return f"Installed {plain(f.name)} ({f.id}) for {plain(f.user)}."
        a = await (host.approve(id) if word == "approve" else host.deny(id))
        again = " It goes ahead when the same command runs again." if word == "approve" else ""
        return f"{'Approved' if word == 'approve' else 'Denied'} {id}: {a['capability']} for {plain(a['user'])}'s " \
               f"{plain(a['feature'])}.{again}"
    return SERVE_HELP


def _shown(request: dict) -> str:
    return f"For {plain(request['user'])}:\n{request['markdown']}\napprove {request['id']}, or deny {request['id']}"


INPUT_SHOWN = 500  # the most of a waiting call's input graft serve prints, so it can't push the rest out of sight


def _clipped(text: str, most: int) -> str:
    return f"{text[:most]}… ({len(text):,} characters in all: ask the app for the rest)" if len(text) > most else text


def _shown_call(a: dict) -> str:
    shown = _clipped(plain(json.dumps(a['input'], ensure_ascii=False, separators=(',', ':'))), INPUT_SHOWN)
    stands_for = f" ({a['explanation']})" if a["explanation"] else ""
    return f"{a['id']}: {plain(a['user'])}'s {plain(a['feature'])} wants {a['capability']}: {a['label']}{stands_for} Input: {shown}"


async def _waiting(host) -> list[dict]:
    return [a for a in await host.approvals() if a["status"] == "waiting"]


def _say(text: str) -> None:
    print(text, flush=True)


async def _announce_calls(host) -> None:
    """Print each call that starts waiting for a person's yes, whether an agent, an event or a schedule made it."""
    shown: set = set()
    while True:
        try:
            waiting = await _waiting(host)
        except GraftError:
            waiting = []
        for a in waiting:
            if a["id"] not in shown:
                _say(f"\n{_shown_call(a)}\napprove {a['id']}, or deny {a['id']}")
        shown = {a["id"] for a in waiting}
        await asyncio.sleep(0.5)


async def serve_command(rest: list[str], host_file: str | None) -> int:
    def option(flag, example):
        if flag not in rest:
            return None
        at = rest.index(flag)
        value = rest[at + 1] if at + 1 < len(rest) else None
        del rest[at:at + 2]
        if not value or value.startswith("--"):
            raise GraftError(f"{flag} needs a value, like {flag} {example}")
        return value

    port, listen, dev = option("--port", "8484"), option("--listen", "127.0.0.1"), option("--dev", DEV_FILE)
    if port is not None and not (re.fullmatch(r"[0-9]{1,5}", port) and int(port) <= 65535):
        raise GraftError(f"--port needs a number up to 65535, not {port}")
    if rest:
        raise GraftError(f"graft serve takes --port, --listen, --dev and --host; remove {rest[0]}")
    path = Path(host_file).resolve() if host_file else find_up(SERVE_FILE)
    if path is None:
        raise GraftError(f"No {SERVE_FILE} here or in a folder above. Make one with the real app's surface, with "
                         "authenticate (surface = graft.surface(..., authenticate=...)), or pass --host <its path>. An "
                         f'app with a web server of its own can call graft.endpoint(surface, dev="{DEV_FILE}") instead')
    dev_file = Path(dev).resolve() if dev else find_up(DEV_FILE, path.parent)
    if dev_file is None:
        raise GraftError(f"No {DEV_FILE} next to {path} or above, so agents would have no sample data to try features "
                         "on. Pass --dev <path to it>")
    host = load_surface(path, "authenticate")
    if host.authenticate is not None:
        for r in await host.restore():
            if not r["ok"]:
                _say(f"{plain(r['name'] or r['id'])} ({r['id']}) was kept but isn't running: {plain(r['error'])}")
    served = await serve(host, dev=dev_file, on_request=lambda r: _say(f"\n{_shown(r)}"),
                         **({} if port is None else {"port": int(port)}), **({} if listen is None else {"listen": listen}))
    _say(f"Serving {host.name} to its users' agents at {served.url}\n{SERVE_HELP}")
    if not re.match(r"127\.|::1$|localhost$", listen or "127.0.0.1"):
        _say("\nCareful: other machines can reach this, and sign-in headers go over the network as they are. Put TLS in "
             "front of it.")
    loop = asyncio.get_running_loop()
    lines: asyncio.Queue = asyncio.Queue()

    def typed():
        with open(0, "rb", buffering=0, closefd=False) as keys:  # sys.stdin's lock would hang a thread's exit
            for line in keys:
                loop.call_soon_threadsafe(lines.put_nowait, line.decode("utf-8", "replace"))

    async def answering():
        while True:
            try:
                text = await answer_typed(host, await lines.get())
            except Exception as error:
                text = plain(error)
            if text:
                _say(text)

    threading.Thread(target=typed, daemon=True).start()
    answers = asyncio.create_task(answering())
    calls = asyncio.create_task(_announce_calls(host))
    stop = asyncio.Event()
    for s in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(s, stop.set)
    await stop.wait()
    answers.cancel()
    calls.cancel()
    await served.close()
    await host.flush()
    return 0


async def main(argv: list[str]) -> int:
    command, rest = (argv[0], argv[1:]) if argv else (None, [])
    host_file = None
    if "--host" in rest:
        at = rest.index("--host")
        host_file = rest[at + 1] if at + 1 < len(rest) else None
        del rest[at:at + 2]
    extensions = "--extensions" in rest
    if extensions:
        rest.remove("--extensions")

    def host_at(file):
        host, path = find_host(file)
        if extensions:
            if host.extensions is None:
                raise GraftError(f"{host.name} has no extensions, so there's no Graft surface to work on. "
                                 'Add extensions={"user": ...} to surface(...)')
            host = host.extensions
        return host, path

    if command in (None, "help", "--help") or "--help" in rest:
        print(USAGE)
        return 0
    if command == "guide":
        if rest:
            raise GraftError(f"graft guide takes --extensions and --host; remove {rest[0]}")
        sys.stdout.write(host_at(host_file)[0].describe())
        return 0
    if command == "contract":
        if rest:
            raise GraftError(f"graft contract takes --extensions and --host; remove {rest[0]}")
        sys.stdout.write(json.dumps(host_at(host_file)[0].contract, indent=2, ensure_ascii=False) + "\n")
        return 0
    if command == "migrate":
        asked = None
        if "--from" in rest:
            at = rest.index("--from")
            asked = rest[at + 1] if at + 1 < len(rest) else None
            del rest[at:at + 2]
            if not asked:
                raise GraftError("--from needs the version the feature was written for, like --from 1.0.0")
        if len(rest) != 1 or rest[0].startswith("--"):
            raise GraftError("graft migrate takes the feature's file, and --from and --host: graft migrate "
                             "my-feature.js --from 1.0.0" + (f"; remove {rest[1]}" if len(rest) > 1 else ""))
        try:
            source = Path(rest[0]).read_text("utf-8")
        except OSError:
            raise GraftError(f"Can't read {rest[0]}. Pass the feature's file first: graft migrate my-feature.js") from None
        host, host_path = host_at(host_file)
        brief = await migration_brief(host, source, asked=asked, file=rest[0], contracts=read_all(host_path, CONTRACTS),
                                      requests=read_all(host_path, REQUESTS))
        sys.stdout.write(brief["markdown"])
        return 0
    if command == "new":
        file = rest[0] if rest else ""
        if not file.endswith(".js"):
            raise GraftError("graft new needs the feature's file name, ending in .js: graft new my-feature.js")
        made = new_feature(host_at(host_file)[0], file)
        try:
            with open(file, "x", encoding="utf-8") as out:
                out.write(made["source"])
        except FileExistsError:
            raise GraftError(f"{file} already exists. Pick another name, or remove it first") from None
        except OSError as error:
            raise GraftError(f"Can't write {file}: {error}") from None
        print(f'Wrote {file}: the template from GRAFT.md, named "{made["name"]}". It runs as it is:\n  {made["next"]}')
        return 0
    if command == "mcp":
        if rest:
            raise GraftError(f"graft mcp takes no arguments but --host and --extensions; remove {rest[0]}")
        protocol, sys.stdout = sys.stdout, sys.stderr
        host, host_path = host_at(host_file)
        if not callable(host.dev_mode):
            raise GraftError(f"{host.name} has no developer mode, so graft mcp has nothing to serve. Add dev_mode "
                             "to surface(...)")
        folder = host_path.parent / REQUESTS

        def save(made: dict) -> str:
            folder.mkdir(parents=True, exist_ok=True)
            (folder / f"{made['slug']}.js").write_text(made["source"], "utf-8")
            (folder / f"{made['slug']}.json").write_text(
                json.dumps(made["request"], indent=2, ensure_ascii=False) + "\n", "utf-8")
            (folder / f"{made['slug']}.md").write_text(made["markdown"], "utf-8")
            return f"{folder / (made['slug'] + '.md')}, with the code next to it in {made['slug']}.js"

        await serve_stdio(host, save, contracts=lambda: read_all(host_path, CONTRACTS),
                          requests=lambda: read_all(host_path, REQUESTS), output=protocol)
        return 0
    if command == "serve":
        if extensions:
            raise GraftError("graft serve serves the app, not its extensions; remove --extensions")
        return await serve_command(rest, host_file)
    if command != "try":
        raise GraftError(f'Unknown command "{command}". Use graft try, graft new, graft guide, graft contract, '
                         'graft migrate, graft mcp or graft serve')
    host, _ = host_at(host_file)
    file = rest.pop(0) if rest and not rest[0].startswith("--") else None
    try:
        source = None if file is None else Path(file).read_text("utf-8")
    except OSError:
        raise GraftError(f"Can't read {file}. Pass the feature's file first: graft try my-feature.js") from None
    report = await try_feature(host, source, rest)
    sys.stdout.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n" if "--json" in rest
                     else render_report(report))
    return 0 if report["ok"] else 1


def run() -> None:
    try:
        code = asyncio.run(main(sys.argv[1:]))
    except Exception as error:
        print(f"\n## Error\n{error}", file=sys.stderr)
        code = 1
    sys.stdout.flush()
    sys.exit(code)


if __name__ == "__main__":
    run()
