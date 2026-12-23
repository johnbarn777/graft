"""Reading and changing what's in the host's store, safely when several processes share it."""

from __future__ import annotations

import asyncio
import inspect
import random
from collections.abc import MutableMapping
from contextlib import asynccontextmanager

from ._errors import HostError

TRIES = 100  # how many times in a row a change may lose to another process before it gives up


async def maybe_await(value):
    return await value if inspect.isawaitable(value) else value


class StoreAdapter:
    """A host store: a dict (or any MutableMapping), or an object with
    get(key) and set(key, text), and optionally delete(key) and swap(key, old, new), sync or async."""

    def __init__(self, store):
        self.raw = store
        self._mapping = isinstance(store, MutableMapping)

    async def get(self, key):
        return self.raw.get(key) if self._mapping else await maybe_await(self.raw.get(key))

    async def set(self, key, text):
        if self._mapping:
            self.raw[key] = text
        else:
            await maybe_await(self.raw.set(key, text))

    @property
    def can_delete(self):
        return self._mapping or callable(getattr(self.raw, "delete", None))

    async def delete(self, key):
        if self._mapping:
            self.raw.pop(key, None)
        else:
            await maybe_await(self.raw.delete(key))

    @property
    def can_swap(self):
        return callable(getattr(self.raw, "swap", None))

    async def swap(self, key, old, new):
        return await maybe_await(self.raw.swap(key, old, new))


class OneAtATime:
    """`async with in_order(key)`: those with the same key take turns."""

    def __init__(self):
        self._locks: dict = {}

    @asynccontextmanager
    async def __call__(self, key):
        # A lock belongs to the event loop that waits on it, and a host may run several, one after another.
        key = (asyncio.get_running_loop(), key)
        entry = self._locks.setdefault(key, [asyncio.Lock(), 0])
        entry[1] += 1
        try:
            async with entry[0]:
                yield
        finally:
            entry[1] -= 1
            if entry[1] == 0 and self._locks.get(key) is entry:
                del self._locks[key]


class Saved:
    """The host's store, with `update` for every read-then-write. With `swap(key, old, new)` a change that another
    process beat is made again on what's saved now; without it, only one process may use the store."""

    def __init__(self, store: StoreAdapter):
        self._store = store
        self._in_order = OneAtATime()

    async def _ask(self, op, *args):
        """What goes wrong in the store (a path, a database error) is for the host to read, not a feature or agent."""
        try:
            return await getattr(self._store, op)(*args)
        except Exception as error:
            raise HostError(str(error)) from error

    async def get(self, key):
        return await self._ask("get", key)

    async def remove(self, key):
        if self._store.can_delete:
            await self._ask("delete", key)
        elif await self.get(key):
            await self._ask("set", key, "")  # read as nothing everywhere

    async def update(self, key, change):
        """Give `change` the saved text (None: nothing is saved) and save what it returns; None changes nothing.
        It may be called again if another process saved first, so it must not keep anything from an earlier call."""
        async with self._in_order(key):
            for tries in range(1, TRIES + 1):
                old = await self.get(key)
                new = change(old)
                if new is None or new == old:
                    return
                if not self._store.can_swap:
                    await self._ask("set", key, new)
                    return
                swapped = await self._ask("swap", key, old, new)
                if swapped is True:
                    return
                if swapped is not False:
                    raise HostError('store.swap(key, old, new) should return True if it saved, or False if the saved '
                                    f'text wasn\'t "old" any more; it returned {swapped!r}')
                await asyncio.sleep(random.random() * min(tries, 20) / 1000)
            raise HostError(f"store.swap refused to save {key} {TRIES} times in a row. Check that it compares the "
                            'saved text with "old" exactly, and takes None as "nothing is saved"')
