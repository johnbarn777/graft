"""graft: developer mode for any app with a Graft surface.

    python -m graft try <feature.js> [steps] [options]   try a feature on the app's sample data
    python -m graft try                                  list the app's own steps and its sample data
    python -m graft new <feature.js>                     write GRAFT.md's feature template to a new file
    python -m graft guide                                print the app's GRAFT.md
    python -m graft contract                             print the app's contract as JSON, to save for each version
    python -m graft migrate <feature.js> [--from 1.0.0]  print what an agent needs to move a feature to the version now
    python -m graft mcp                                  serve guide, try, migrate and request_install to an agent over MCP (stdio)

Add --extensions to any of them to work on Graft's own surface on the app instead, for extensions.

The app is found through graft.dev.py, in this folder or one above (or --host <file>): a module with the
app's surface, made with dev_mode, at module level.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import sys
from pathlib import Path

from ._devmode import USAGE, new_feature, render_report, try_feature
from ._mcp import serve_stdio
from ._surface import GraftError, Surface
from ._versions import migration_brief

DEV_FILE = "graft.dev.py"
REQUESTS = "graft-requests"
CONTRACTS = "contracts"


def read_all(host_path: Path, folder: str) -> list:
    """Every JSON file in a folder next to the app's graft.dev.py; none if the folder isn't there."""
    found = []
    for path in sorted((host_path.parent / folder).glob("*.json")):
        try:
            found.append(json.loads(path.read_text("utf-8")))
        except (OSError, ValueError) as error:
            fix = "Save it again with graft contract" if folder == CONTRACTS else "Delete it, and request the install again"
            raise GraftError(f"{path} can't be read as JSON: {error}. {fix}") from None
    return found


def find_host(explicit: str | None) -> tuple[Surface, Path]:
    path = Path(explicit).resolve() if explicit else None
    if path is None:
        for folder in [Path.cwd(), *Path.cwd().parents]:
            if (folder / DEV_FILE).is_file():
                path = folder / DEV_FILE
                break
    if path is None:
        raise GraftError(f"No {DEV_FILE} here or in a folder above. Run graft in the app's folder, or pass "
                         f"--host <path to its {DEV_FILE}>")
    sys.path.insert(0, str(path.parent))
    try:
        spec = importlib.util.spec_from_file_location("graft_dev", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    except Exception as error:
        raise GraftError(f"{path} didn't load: {error}") from None
    found = [v for v in vars(module).values() if isinstance(v, Surface)]
    if len(found) != 1:
        raise GraftError(f"{path} should have the app's surface, made with dev_mode, at module level, and only that "
                         "one: surface = graft.surface(..., dev_mode=...)")
    return found[0], path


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
    if command != "try":
        raise GraftError(f'Unknown command "{command}". Use graft try, graft new, graft guide, graft contract, '
                         'graft migrate or graft mcp')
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
