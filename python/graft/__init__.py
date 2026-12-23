"""Graft: let people grow their own features on your app. Keep your roots.

    import graft

    notes = graft.surface(
        name="Notes",
        capabilities={
            "notes.list": {"does": "List the user's notes.", "scope": "notes:read",
                           "run": lambda input, who: db.notes_for(who.user)},
        },
    )
    feature = await notes.install(source, user="ana", grant=["notes:read"])
    await feature.run("Count my notes")

Features are JavaScript, sandboxed in QuickJS WebAssembly. The full protocol is
docs/SPEC.md; the agent-facing contract is whatever `surface.describe()` returns.
"""

from ._builtins import FetchRequest, FetchResponse
from ._panel import panel
from ._serve import Response, Served, endpoint, serve
from ._surface import SPEC, CapabilityError, Feature, GraftError, Surface, Who, surface

__all__ = [
    "SPEC", "surface", "Surface", "Feature", "Who", "GraftError", "CapabilityError", "FetchRequest", "FetchResponse",
    "serve", "endpoint", "panel", "Served", "Response",
]
