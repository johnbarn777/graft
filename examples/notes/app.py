"""The notes app from app.js, as a Python host. Same surface, same features, same refusals.

A stand-in for a company's product: a notes app with private data and a
"proprietary" summarizer. Everything above the surface stays private.
"""

import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

import graft  # noqa: E402

def sample_notes():
    return {
        "ana": [
            {"id": "n1", "title": "Launch plan", "body": "TODO book venue. Ship the beta on Friday. TODO email press."},
            {"id": "n2", "title": "Groceries", "body": "Eggs, rice, coffee."},
        ],
        "bo": [{"id": "n3", "title": "Bo's secret", "body": "Only Bo should ever see this."}],
    }


pro_users = {"ana"}


def proprietary_summarize(text):
    first = re.split(r"(?<=\.)\s", text)[0]
    return first[:77] + "..." if len(first) > 80 else first


def notes_surface(db):
    def find(user, note_id):
        note = next((n for n in db.get(user, []) if n["id"] == note_id), None)
        if note is None:
            raise graft.CapabilityError(f'No note "{note_id}"')
        return note

    def update(change, who):
        note = find(who.user, change.pop("id"))
        note.update(change)
        return note

    def dev_mode():
        """Developer mode (graft try): a fresh copy of the app on its own sample notes, as Ana."""
        sample = sample_notes()
        return {"surface": notes_surface(sample), "user": "ana", "show": lambda: {"Ana's notes": sample["ana"]}}

    return graft.surface(
        name="Notes",
        about="A simple notes app. Each user has their own notes, each with an id, a title and a body.",
        version="1.0.0",
        capabilities={
            "notes.list": {
                "does": "List the user's notes.",
                "scope": "notes:read",
                "effect": "read",
                "run": lambda _, who: db.get(who.user, []),
            },
            "notes.get": {
                "does": "Get one note by id.",
                "scope": "notes:read",
                "effect": "read",
                "input": {"id": "string"},
                "run": lambda value, who: find(who.user, value["id"]),
            },
            "notes.update": {
                "does": "Change a note's title and/or body. Returns the updated note.",
                "scope": "notes:write",
                "input": {"id": "string", "title": "string?", "body": "string?"},
                "run": update,
            },
            "notes.delete": {
                "does": "Delete a note for good.",
                "scope": "notes:write",
                "effect": "destructive",
                "input": {"id": "string"},
                "run": lambda value, who: db[who.user].remove(find(who.user, value["id"])),
            },
            "ai.summarize": {
                "does": "Summarize text in one line using Notes' own model.",
                "scope": "ai",
                "effect": "read",
                "input": {"text": "string"},
                "run": lambda value, who: proprietary_summarize(value["text"]),
            },
        },
        events={
            "note.saved": "The user saved a note. Payload: `{ id, title, body }`.",
        },
        # Company policy: the proprietary AI model is a Pro feature.
        can_grant=lambda user, scope: scope != "ai" or user in pro_users,
        # Graft's own surface, for whoever runs Notes: extensions such as extensions/reviewed-writes.js.
        extensions={"user": "admin"},
        dev_mode=dev_mode,
    )


notes = notes_surface(sample_notes())
