"""The notes demo with a Python host: the same JavaScript features, the same refusals as demo.js.

    python examples/notes/demo.py

It doesn't rewrite GRAFT.md or graft.json (demo.js owns them); it checks that
the Python host renders them identically.
"""

import asyncio
import json
from pathlib import Path

from app import notes  # also puts python/ on the path

import graft

HERE = Path(__file__).resolve().parent


def read(name):
    return (HERE / name).read_text("utf-8")


async def main():
    same_md = notes.describe() == read("GRAFT.md")
    same_json = json.dumps(notes.contract, indent=2, ensure_ascii=False) + "\n" == read("graft.json")
    print(f"GRAFT.md from the Python host {'matches' if same_md else 'DIFFERS FROM'} the Node host's.")
    print(f"graft.json from the Python host {'matches' if same_json else 'DIFFERS FROM'} the Node host's.\n")

    print("— Ana installs TODO tagger, granting notes:read, notes:write and ai")
    tagger = await notes.install(read("features/todo-tagger.js"), user="ana", grant=["notes:read", "notes:write", "ai"])
    print("  commands in Ana's palette:", [c["command"] for c in notes.commands("ana")])
    print("  Show my TODOs →", await tagger.run("Show my TODOs"))

    launch = {"id": "n1", "title": "Launch plan", "body": "TODO book venue. Ship the beta on Friday. TODO email press."}
    [delivery] = await notes.emit("note.saved", launch, user="ana")
    print("  note.saved →", delivery["result"]["title"])
    print("  feature log:", [entry["text"] for entry in tagger.logs])

    print("\n— Ana installs Nosy, granting only notes:read")
    nosy = await notes.install(read("features/nosy.js"), user="ana", grant=["notes:read"])
    for command in nosy.commands:
        try:
            result = await nosy.run(command)
            print(f"  ✗ {command}: succeeded?!", result)
        except graft.GraftError as error:
            print(f"  ✓ {command}: blocked — {error}")

    print("\n— Installs that should be refused")
    for label, source, user, grant in [
        ("Tagger without notes:write", read("features/todo-tagger.js"), "ana", ["notes:read", "ai"]),
        ("Bo granting everything (ai is Pro-only)", read("features/todo-tagger.js"), "bo", ["*"]),
    ]:
        try:
            await notes.install(source, user=user, grant=grant)
            print(f"  ✗ {label}: installed?!")
        except graft.GraftError as error:
            print(f"  ✓ {label}: refused — {error}")

    print("\n— Audit log")
    for e in notes.audit_log[-6:]:
        print(f"  {'ok  ' if e['ok'] else 'FAIL'} {e['user']} · {e['feature']} · {e['capability']}"
              + (f" — {e['error']}" if e.get("error") else ""))

    tagger.uninstall()
    nosy.uninstall()
    return 0 if same_md and same_json else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
