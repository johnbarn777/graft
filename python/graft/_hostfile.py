"""Find and load the module that holds an app's surface: graft.dev.py (its developer mode, for graft try and the rest)
or graft.serve.py (the real app, for graft serve), in this folder or one above."""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from pathlib import Path

from ._devmode import where_of
from ._surface import GraftError, Surface

DEV_FILE = "graft.dev.py"
SERVE_FILE = "graft.serve.py"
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


def find_up(file: str, start: Path | None = None) -> Path | None:
    """The path of `file` in `start` or the closest folder above it, or None."""
    start = start or Path.cwd()
    return next((folder / file for folder in [start, *start.parents] if (folder / file).is_file()), None)


def load_dev(path: Path) -> Surface:
    """The surface of graft.dev.py. The app's own code can refuse to open its real data while GRAFT_DEV is set, whatever
    order its modules load in."""
    os.environ["GRAFT_DEV"] = "1"
    return load_surface(path)


def load_surface(path: Path, like: str = "dev_mode") -> Surface:
    """The one surface at a module's level. `like` is the option it should be made with, for the error."""
    sys.path.insert(0, str(path.parent))
    try:
        spec = importlib.util.spec_from_file_location("graft_" + path.stem.replace(".", "_"), path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    except Exception as error:
        raise GraftError(f"{path} didn't load: {error}{where_of(error)}") from None
    found = [v for v in vars(module).values() if isinstance(v, Surface)]
    if len(found) != 1:
        raise GraftError(f"{path} should have the app's surface, made with {like}, at module level, and only that "
                         f"one: surface = graft.surface(..., {like}=...)")
    return found[0]
