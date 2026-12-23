"""Where features' instances run: on a few threads, so no feature holds up the app's event loop.

wasmtime lets go of Python's lock while WebAssembly runs. Each job (Cell.enter) has a thread to itself until it's done,
and an instance has one job at a time, so no instance is ever entered twice at once.
"""

from __future__ import annotations

import asyncio
import os
import threading
from concurrent.futures import Future, ThreadPoolExecutor

from ._quickjs import ticking

MOST_LANES = min(max(os.cpu_count() or 1, 8), 16)
# How many of one owner's features may be busy at once, so that one person's can't take every thread.
PER_OWNER = 2


def _reset():
    global _lock, _waiting, _busy, _running, _pool
    _lock = threading.Lock()
    _waiting = []  # jobs waiting for a thread, oldest first: (owner, work, future)
    _busy = {}  # how many jobs each owner has running
    _running = 0
    _pool = None


_reset()
if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset)  # a forked process has none of its parent's threads


def enter(owner, work) -> asyncio.Future:
    """Run `work()` on a lane, and await what it returns. `owner`'s jobs share PER_OWNER of them."""
    future = Future()
    with _lock:
        _waiting.append((owner, work, future))
        _next()
    return asyncio.wrap_future(future)


def _next():
    """Start what can start. Called with the lock held."""
    global _pool, _running
    i = 0
    while i < len(_waiting) and _running < MOST_LANES:
        owner, work, future = _waiting[i]
        if _busy.get(owner, 0) >= PER_OWNER:
            i += 1
            continue
        del _waiting[i]
        if _pool is None:
            _pool = ThreadPoolExecutor(MOST_LANES, thread_name_prefix="graft")
        _busy[owner] = _busy.get(owner, 0) + 1
        _running += 1
        _pool.submit(_lane, owner, work, future)


def _lane(owner, work, future):
    global _running
    result = error = None
    if future.set_running_or_notify_cancel():
        try:
            with ticking():
                result = work()
        except BaseException as failed:
            error = failed
    with _lock:
        _running -= 1
        _busy[owner] -= 1
        if not _busy[owner]:
            del _busy[owner]
        _next()
    if not future.cancelled():
        try:
            future.set_exception(error) if error else future.set_result(result)
        except RuntimeError:
            pass  # its event loop is closed, so nobody waits for it
