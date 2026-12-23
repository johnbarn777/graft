"""One feature's sealed world: its own QuickJS WebAssembly instance.

Only JSON strings cross the boundary. The instance (_cell.py) runs on a thread that _lanes.py gives it. Here, on the
event loop, is everything the feature must not decide: whether a call is allowed now, what caused it, and when a run
is over.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from contextvars import Context, copy_context
from dataclasses import dataclass

from . import _lanes
from ._cause import Cause, both
from ._cell import Cell, Out

# Work under way, kept here so it finishes even after its feature is stopped and collected (asyncio holds tasks only
# weakly).
_IN_FLIGHT: set[asyncio.Task] = set()
# Held while a feature passes from one event loop to another, which may be in another thread.
_PASSING = threading.Lock()

# How many calls past the limit the host still hears of. A feature that makes more is refused where it runs.
REFUSED = 1000
# How much of what a feature sends is started on before the app gets a turn: calls, and characters of input.
AT_ONCE = 50
AT_ONCE_SIZE = 256 * 1024
# The most answers handed to a feature in one go.
ANSWERS = 100

NOT_RUNNING = "Call capabilities only while a command or event handler is running"
CRASHED = "This feature was stopped because its sandbox ran out of memory or stack"
OVERRAN = "Stopped: the feature used too much CPU time"
UNINSTALLED = "This feature was uninstalled"
CLOSING = "Stopped: the app stopped waiting for it"

# How many times in a row a feature may be stopped for running over its limits before it stays stopped.
STOPS = 3
AGAIN = "Its next run starts it afresh: what it saved is kept, what it held in memory is gone"
STAYS_STOPPED = (f"Stopped {STOPS} times in a row for running over its limits, so it stays stopped until the app "
                 "restarts. Install a version that does less in each run, or uninstall it")


class SandboxError(Exception):
    """A feature failed: it threw, timed out, or was stopped."""


@dataclass(eq=False)
class Run:
    cause: Cause | None
    done: asyncio.Future
    context: Context  # the caller's, which what the run calls in the host sees too
    command: dict | None = None
    promise: int = 0


@dataclass(eq=False)
class Job:
    """Something for the instance to do: a `job` for Cell.enter, which may begin a run, or the `answer` to a call."""

    job: dict | None = None
    asked: asyncio.Future | None = None
    begin: Run | None = None
    answer: tuple | None = None
    cause: Cause | None = None
    context: Context | None = None


class Sandbox:
    """A run that goes over its limits is stopped, instance and all, and the next run gets a fresh one.
    `on_call(name, raw, refusal, cause, command)` answers a capability call, `cause` being what led to it (_cause.py)
    and `command` the one running, {"command", "input"}, or None.
    `owner`'s sandboxes share what one person's may use at once."""

    def __init__(self, *, source, filename, capability_names, limits, on_call, on_log, owner=None):
        self._code = {"source": source, "filename": filename, "names": capability_names}
        self._limits = limits
        self._on_call = on_call
        self._on_log = on_log
        self._owner = owner
        self._closed = False
        self._cell: Cell | None = None  # what comes from another one is nobody's
        self._driver: asyncio.Task | None = None  # does the jobs, while there are any
        self._jobs: list[Job] = []
        self._asked: asyncio.Future | None = None
        self._run: Run | None = None
        self._calls = 0
        self._deadline = 0.0
        self._timer: asyncio.TimerHandle | None = None
        self._loop: asyncio.AbstractEventLoop | None = None  # the one all of this happens on: the last run's
        self._lock = asyncio.Lock()
        self._shape: Out | None = None
        self.stops = 0  # times in a row it was stopped, with no run that worked in between

    @classmethod
    async def create(cls, **options) -> "Sandbox":
        box = cls(**options)
        box._loop = asyncio.get_running_loop()
        await box._open()
        box._arm()
        box._shape = await box._ask({"op": "describe"})
        return box

    async def _open(self):
        """Start a fresh instance and load the feature in it."""
        self._cell = Cell()
        self._arm()
        out = await self._ask({"op": "boot", "memory_mb": self._limits["memory_mb"], **self._code})
        if out.error is not None:
            self._shut(out.error)
            raise SandboxError(f"{self._code['filename']} failed to load: {out.error}")

    def describe(self) -> dict:
        if self._shape.error is not None:
            raise SandboxError(self._shape.error)
        return json.loads(self._shape.text)

    # ── the instance's jobs, one at a time ──────────────────────────────────

    async def _ask(self, job) -> Out:
        """Have the instance do something that isn't a run."""
        self._asked = asyncio.get_running_loop().create_future()
        self._enter(Job(job, asked=self._asked))
        try:
            return await self._asked
        except asyncio.CancelledError:
            self._shut(CLOSING)  # half loaded is no use
            raise

    def _enter(self, job: Job):
        if self._timer:
            self._timer.cancel()
            self._timer = None
        self._jobs.append(job)
        if not self._driving():
            self._driver = _start(self._drive(self._cell))

    def _driving(self):
        # Asked of the task itself: one that's cancelled before its first step, as asyncio.run does when it ends, never
        # runs a line that could say so. The jobs it leaves are the next one's.
        return self._driver is not None and not self._driver.done()

    async def _drive(self, cell):
        try:
            while cell is self._cell and self._jobs:
                await self._next(cell)
        except BaseException as error:
            # The app's loop is closing, or Graft is broken: either way it isn't known what state the instance is in.
            if cell is self._cell:
                self._shut(str(error) or CLOSING)
            raise

    async def _next(self, cell):
        # Answers that are here together go in together.
        first, n = self._jobs[0], 1
        if first.answer:
            while n < min(ANSWERS, len(self._jobs)) and self._jobs[n].answer:
                n += 1
        jobs = self._jobs[:n]
        del self._jobs[:n]
        if first.begin:
            self._run = first.begin
            self._calls = 0
            self._arm()
        # What the feature does in there is this run's, whatever has started by the time it's looked at here.
        run = self._run
        calls, asked, until = self._limits["calls"], time.monotonic(), self._deadline
        job = dict(first.job or {"op": "settle", "answers": [j.answer for j in jobs], "promise": run.promise if run else 0},
                   left=calls - self._calls if run else 0, told=calls + REFUSED - self._calls if run else REFUSED,
                   refusal=self._too_many() if run else NOT_RUNNING)

        def work():
            # Waiting for others isn't its own time.
            return cell.enter({**job, "until": until + time.monotonic() - asked})

        out: Out = await _lanes.enter(self._owner, work)
        if cell is not self._cell:
            return
        self._deadline = out.until
        await self._serve(cell, out, run, jobs)
        if cell is not self._cell:
            return
        if first.answer:
            self._jobs[:0] = jobs[out.applied:]
        self._finish(first, out, run)

    def _finish(self, first: Job, out: Out, run: Run | None):
        """What a job came to: an answer, the end of the run, or of the instance."""
        if first.asked:
            if out.broken:
                out.error = OVERRAN if out.overran else CRASHED
            if not first.asked.done():
                first.asked.set_result(out)
            return
        if out.overran:
            return self._kill(OVERRAN)
        if out.broken or out.done == (False, "out of memory"):
            return self._kill(CRASHED)
        if not run or run is not self._run:
            return
        run.promise = out.promise
        if out.done:
            self._run = None
            ok, text = out.done
            if ok:
                self.stops = 0
                _settle(run.done, text)
            else:
                _settle(run.done, error=SandboxError(text))
        elif not self._jobs:
            # It waits for the host now.
            self._timer = asyncio.get_running_loop().call_later(
                max(self._deadline - time.monotonic(), 0), self._kill, f"Timed out after {self._limits['ms']}ms, so it was stopped")

    async def _serve(self, cell, out: Out, run: Run | None, jobs: list[Job]):
        """Do what the feature asked for while it ran, in order."""
        for level, text, at in out.logs:
            self._on_log(level, text, at)
        size = 0
        for i, (name, raw, resolve, reject, reading, problem) in enumerate(out.calls):
            size += len(raw)
            if i and (i % AT_ONCE == 0 or size > AT_ONCE_SIZE):
                size = len(raw)
                await asyncio.sleep(0)
                if cell is not self._cell:
                    return
            refusal = problem
            if not run:
                refusal = NOT_RUNNING
            else:
                self._calls += 1
                if self._calls > self._limits["calls"]:
                    refusal = self._too_many()
            # Work an earlier run left behind isn't this run's: what caused the call whose answer led here counts too.
            read = None if reading is None else jobs[reading]
            cause = run and run.cause and both(run.cause, read and read.cause)
            context = read.context if read else run.context if run else copy_context()
            _start(self._answer(cell, (resolve, reject), name, raw, refusal, cause, run and run.command, context), context.copy())

    async def _answer(self, cell, deferred, name, raw, refusal, cause, command, context):
        try:
            ok, text = True, await self._on_call(name, raw, refusal, cause, command)
        except Exception as error:
            ok, text = False, str(error)
        self._hand_in(cell, Job(answer=(*deferred, ok, text), cause=cause, context=context))

    def _hand_in(self, cell, job):
        if cell is not self._cell:
            return  # its instance was stopped meanwhile: the answer is nobody's
        if self._loop is not asyncio.get_running_loop():
            try:
                self._loop.call_soon_threadsafe(self._hand_in, cell, job)
                return
            except RuntimeError:
                pass  # that loop is closed
        self._enter(job)

    def _too_many(self):
        return f"Too many capability calls (limit {self._limits['calls']} per run)"

    def _arm(self):
        self._deadline = time.monotonic() + self._limits["ms"] / 1000

    # ── runs ────────────────────────────────────────────────────────────────

    async def invoke(self, kind, name, payload, cause=None, check=None):
        """Run a command or event handler. Runs are queued: one at a time per feature. `cause` is what led to it.
        `check` is awaited when this one's turn comes; if it raises, nothing runs."""
        while True:
            lock = await self._here()
            async with lock:
                with _PASSING:
                    if lock is not self._lock:
                        continue  # another loop took the feature over just now
                if check:
                    await check()
                return await self._invoke_now(kind, name, payload, cause)

    async def _here(self) -> asyncio.Lock:
        """Have the feature on this event loop, once the one it was on is done with it. Returns the lock for a turn."""
        loop = asyncio.get_running_loop()
        while True:
            with _PASSING:
                if self._loop is loop:
                    return self._lock
                busy = self._lock.locked() or self._driving()
                if not (busy and self._loop.is_running()):
                    if busy:
                        self._shut(CLOSING)  # that loop ended in the middle of something
                    self._loop, self._lock = loop, asyncio.Lock()
                    return self._lock
            await asyncio.sleep(0.005)

    async def _invoke_now(self, kind, name, payload, cause):
        text = json.dumps(payload, ensure_ascii=False)
        command = {"command": name, "input": payload} if kind == "command" else None
        while True:
            if self._closed:
                raise SandboxError(UNINSTALLED)
            if self._loop is not asyncio.get_running_loop():
                raise SandboxError(CLOSING)  # this loop had stopped, and another has the feature now
            if self._cell is None:
                if self.stops >= STOPS:
                    raise SandboxError(STAYS_STOPPED)
                try:
                    await self._open()
                except Exception:
                    self.stops += 1
                    raise
            run = Run(cause, asyncio.get_running_loop().create_future(), copy_context(), command)
            job = Job({"op": "invoke", "kind": kind, "name": name, "json": text}, begin=run)
            self._enter(job)
            try:
                result = await run.done
            except asyncio.CancelledError:
                # Nobody waits for it any more. What it left behind is stopped like any other run's.
                if job in self._jobs:
                    self._jobs.remove(job)
                if self._run is run:
                    self._run = None
                    if self._timer:
                        self._timer.cancel()
                raise
            if result is not None:
                return json.loads(result)
            # The instance was stopped for what an earlier run left behind, before this one started. Once more.

    def _kill(self, reason):
        """Stop a run that went over its limits, and throw its instance away: the next run gets a fresh one."""
        self.stops += 1
        self._shut(f"{reason}. {AGAIN if self.stops < STOPS else STAYS_STOPPED}")

    def _shut(self, reason):
        """Let the instance go. It is dropped whole, never freed from inside, so pending promises can't crash the
        engine. Capability calls already in flight run to completion, as in Node: the host's own work must never be
        cut off halfway. Their results are dropped."""
        if self._timer:
            self._timer.cancel()
        if self._cell:
            self._cell.gone = True
        run, jobs = self._run, self._jobs
        self._cell = self._run = self._timer = None
        self._jobs, self._driver = [], None
        for future in (self._asked, run and run.done):
            if future:
                _settle(future, error=SandboxError(reason))
        for job in jobs:
            if job.begin:
                _settle(job.begin.done, None)  # it hasn't started

    def dispose(self):
        """Stop the feature for good."""
        if not self._closed:
            self._closed = True
            self._shut(UNINSTALLED)


def _settle(future, value=None, error=None):
    if future.done():
        return
    loop = future.get_loop()
    if loop is not asyncio._get_running_loop():
        try:
            loop.call_soon_threadsafe(_settle_here, future, value, error)
        except RuntimeError:
            pass  # that loop is closed, so nobody waits for it
        return
    _settle_here(future, value, error)


def _settle_here(future, value, error):
    if future.done():
        return
    if error:
        future.set_exception(error)
    else:
        future.set_result(value)


def _start(work, context=None):
    task = asyncio.get_running_loop().create_task(work, context=context)
    _IN_FLIGHT.add(task)
    task.add_done_callback(_IN_FLIGHT.discard)
    return task
