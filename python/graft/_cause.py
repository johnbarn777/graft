"""What caused the work being done now: the features whose capability calls led to it, and the scopes its caller is
limited to. It follows async work and asyncio.to_thread, so it reaches an emit() deep in the app, but not a queue or
another process: Surface's cause() and caused_by() carry it there. The same rules as src/cause.js."""

from __future__ import annotations

import time
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass

# How long after a call ended its cause still holds, for work it didn't wait for. Something the call started for good
# (a poller, a pool) is then nobody's doing.
LINGERS = 10.0


@dataclass
class Cause:
    chain: tuple = ()  # (surface, feature id) pairs
    scopes: frozenset | None = None
    ended_at: float | None = None


NOTHING = Cause()  # the cause of what a person, a timer or the app itself started
_current: ContextVar[Cause] = ContextVar("graft_cause", default=NOTHING)


# While a host's dev_mode() runs: the surfaces made in it, and those used in it. See open_dev_mode.
watch: ContextVar[dict | None] = ContextVar("graft_dev_mode", default=None)


def cause_now() -> Cause:
    """The cause of what's being done now."""
    cause = _current.get()
    return NOTHING if cause.ended_at is not None and time.monotonic() > cause.ended_at + LINGERS else cause


@contextmanager
def caused_by(cause: Cause):
    """Do host work that `cause` led to. With NOTHING, work that nothing going on now is the cause of."""
    own = Cause(cause.chain, cause.scopes)
    token = _current.set(own)
    try:
        yield
    finally:
        own.ended_at = time.monotonic()
        _current.reset(token)


def both(a: Cause, b: Cause | None) -> Cause:
    """Two causes of one thing: both chains, and only the scopes that both allow."""
    if b is None or a is b:
        return a
    scopes = a.scopes & b.scopes if a.scopes is not None and b.scopes is not None else a.scopes if b.scopes is None else b.scopes
    return Cause((*a.chain, *(f for f in b.chain if f not in a.chain)), scopes)
