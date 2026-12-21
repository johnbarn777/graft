"""One developer-mode call in a process of its own, for _serve.py: it loads the app's graft.dev.py, so sample data and
code nobody has approved yet stay out of the process that holds the real app, and can be stopped with it.
The parent writes {"op", "args"} as JSON to stdin and reads {"value"} or {"error"} from stdout, cut down here so the
parent never holds what a feature made big. When the parent goes, so does this."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import threading
import time
from pathlib import Path

from ._hostfile import CONTRACTS, load_surface, read_all
from ._builtins import maybe_await
from ._mcp import LocalDev, clip_report
from ._surface import HostError


def _hosts(fn):
    """Something of the host's: what goes wrong there names its files and data, so the agent isn't shown it."""
    async def run(*args):
        try:
            return await maybe_await(fn(*args))
        except Exception as error:
            raise HostError(str(error)) from error
    return run


async def _answer(file: Path, op: str, args: list) -> dict:
    try:
        host = await _hosts(load_surface)(file)
        if host.dev_mode:
            host.dev_mode = _hosts(host.dev_mode)
        dev = LocalDev(host, contracts=_hosts(lambda: read_all(file, CONTRACTS)))
        value = await getattr(dev, op)(*args)
        return {"value": clip_report(value) if op == "try_feature" else value}
    except Exception as error:
        return {"error": str(error), "hostOnly": isinstance(error, HostError)}


def _stop_with_parent() -> None:
    parent = os.getppid()
    while os.getppid() == parent:
        time.sleep(1)
    os._exit(1)


def main(file: str) -> None:
    threading.Thread(target=_stop_with_parent, daemon=True).start()
    answers = os.fdopen(os.dup(1), "w", encoding="utf-8")  # what the app prints goes to stderr, not in the answer
    os.dup2(2, 1)
    asked = json.load(sys.stdin)
    json.dump(asyncio.run(_answer(Path(file), asked["op"], asked["args"])), answers)
    answers.flush()
    os._exit(0)
