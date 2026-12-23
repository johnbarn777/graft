"""Surface (install, emit, tick, call checks, audit) and Feature (run, give_back, uninstall)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time
import traceback
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta
from inspect import isawaitable

from ._builtins import (
    BEFORE_PREFIX, BUILTIN_CAPABILITIES, TIME_LABELS, NET_PER_FEATURE, NET_PER_SURFACE, RESERVED_CAPABILITY_PREFIXES, RESERVED_EVENT_PREFIX,
    TIME_EVENTS, Refusal, Storage, clock_of, default_fetch, host_matches, is_covered, iso_utc,
    is_host_pattern, prepare_fetch, redact, run_fetch, secret_spec, secret_value_problem, time_now, to_json,
    zone_problem,
)
from ._cause import NOTHING, Cause, both, cause_now, caused_by, watch
from ._describe import render_guide
from ._errors import GraftError, HostError
from ._extensions import AUDIT_BATCH, EXTENSION_OPTIONS, graft_definition, install_payload, spec_entry
from ._request import plain, render_live_request
from ._sandbox import Sandbox
from ._saved import OneAtATime, Saved, StoreAdapter, maybe_await
from ._shape import (
    check_shape, command_input_problem, command_problem, forbidden_key, parse_input, render_shape, validate_shape,
)
from ._schema import open_input
from ._versions import breaking_part, unfit, uses_of, version_problem

SPEC = "graft/0.3"
DEFAULT_LIMITS = {"ms": 5000, "memory_mb": 32, "calls": 1000}
AUDIT_KEEP = 1000
LOGS_KEEP = 100
POLICY_SECONDS = 2.0
EFFECTS = ("read", "write", "destructive")
APPROVAL_HOURS = 24
APPROVALS_WAITING = 20
RUN_KEEP = 10_000  # the longest command and input kept with an approval, to offer running it again
EXPLAINED = 300  # the most characters of a capability's explain that an approval shows
REQUESTS_KEEP = 20
REQUESTS_SIZE = 2 * 1024 * 1024
_NAME = re.compile(r"^[a-zA-Z]\w*(\.[a-zA-Z]\w*)*$", re.ASCII)


class CapabilityError(Exception):
    """Raise this from a capability to send its message to the feature. A bare
    `Exception("...")` works too. Any other exception reaches the feature only
    as an internal error; its detail goes to the audit log."""


@dataclass(frozen=True)
class Who:
    """Who is calling a capability: the installing user and the feature acting for them."""

    user: str
    feature: str
    feature_id: str


def surface(**spec) -> "Surface":
    """Open a surface on your app: the capabilities features may call and the events they may react to.

    surface(
        name="Notes",                      # your app's name
        about="...",                       # a sentence or two for feature authors
        version="1.0.0",                   # semver. Change the first number when you remove or narrow something:
                                           # restore() then runs only the features that still fit, keeps the rest
        capabilities={"notes.list": {"does": "...", "scope": "notes:read", "input": {...}, "run": fn,
                                     "effect": "read"}},   # read, write (the default) or destructive
                                             # "label": a short sentence for people, shown where they grant or
                                             # approve it instead of "does"; "explain": fn(input, who) saying
                                             # what an approval's input stands for, like the title behind an id
                                             # "deprecated": "Use ... instead" on a capability, event or hook:
                                             # it still works, and GRAFT.md and the audit log say so
        events={"note.saved": "A note was saved. Payload: { id }"},
        before={"note.delete": {"means": "...", "scope": "notes:write", "changes": {...}}},
                                             # actions features may stop or change first: call before() and
                                             # act only if not vetoed, with the payload it returns
        can_grant=lambda user, scope: True,  # company policy, checked at install and on every call; only True allows
        audit=lambda entry: ...,             # called for every capability call, install and uninstall
        limits={"ms": 5000, "memory_mb": 32, "calls": 1000},  # per run of a command or event handler
        network=["api.example.com"],         # domains features may be granted; default none
        schedule=False,                      # run every.hour / every.day / every.month
        store=None,                          # where feature storage, installs and approvals live; a dict
                                             # works; default in memory. Call restore() at startup. If several
                                             # processes use one store, give it swap(key, old, new): save new
                                             # only if the saved text is still old (None: nothing is saved), in
                                             # one atomic step, and return whether it did
        approve=["destructive"],             # effects that need the user's yes for each call: the call fails
                                             # "waiting for approval"; answer with approvals(), approve(), deny()
        fetch=None,                          # async (FetchRequest) -> FetchResponse; default: the standard library
        now=None,                            # () -> datetime; replace it to simulate time
        time_zone=lambda user: "Europe/Paris",
                                             # each user's IANA zone for time.now and scheduled events, or
                                             # one zone for all; default (or on failure): where the app runs
        secrets={"github": {"domain": "api.github.com", "does": "A GitHub token."}},
                                             # keys users store with you, added to features' requests for one
                                             # domain; Authorization: Bearer unless you set header (and prefix)
        secret_store=None,                   # where users' secret values live, apart from storage; default in memory
        dev_mode=None,                       # developer mode, for graft try: a function (sync or async) that opens a
                                             # fresh copy of your app on sample data and returns {"surface": a new
                                             # surface over it, "user": the sample user}, optionally with "actions"
                                             # ({"sync": {"does": ..., "run": fn(input)}}), "show" (the sample data
                                             # after a run) and "close". Steps and show return titled sections;
                                             # "ok": False among them marks a problem
        extensions={"user": "admin"},        # open Graft's own surface on your app, as app.extensions, and say who
                                             # installs extensions there: features that check every install
                                             # (before.feature.install) and receive the audit log (audit.written).
                                             # It takes surface()'s options that aren't Graft's own: can_grant,
                                             # audit, limits, network, secrets, secret_store, store, fetch, now,
                                             # time_zone, approve and schedule; fetch and now default to yours
        authenticate=None,                   # who is calling, for serve(): a function (sync or async) given a request's
                                             # headers (names in lowercase) that returns the signed-in user's id, or
                                             # None to refuse. Return {"user": id, "scopes": ["notes:read"]} for a
                                             # limited key: what its agent runs may use only those scopes. Asked on
                                             # every request; without it, nothing is served
    )

    A capability's `run(input, who)` may be sync or async and must return JSON-safe data.
    """
    return Surface(**spec)


def _alive(task) -> bool:
    """Whether a background task still runs. One that its event loop's end cancelled may never have started, so it can't
    say so itself."""
    return task is not None and not task.done() and not task.get_loop().is_closed()


class Surface:
    def __init__(self, *, name, about="", version="0.1.0", capabilities=None, events=None, can_grant=None,
                 audit=None, limits=None, network=None, schedule=False, store=None, fetch=None, now=None,
                 secrets=None, secret_store=None, before=None, time_zone=None, approve=("destructive",), dev_mode=None,
                 extensions=None, authenticate=None):
        if dev_mode is not None and not callable(dev_mode):
            raise GraftError('dev_mode should be a function that returns {"surface": ..., "user": ...}: a new surface '
                             "over sample data, and the sample user")
        self.dev_mode = dev_mode
        if watch.get() is not None:
            watch.get()["made"].append(self)
        if authenticate is not None and not callable(authenticate):
            raise GraftError("authenticate should be a function that takes a request's headers and returns the "
                             "signed-in user's id, or None to refuse")
        self.authenticate = authenticate
        if isinstance(time_zone, str):
            problem = zone_problem(time_zone)
            if problem:
                raise GraftError(f"time_zone: {problem}")
        elif time_zone is not None and not callable(time_zone):
            raise GraftError('time_zone should be a zone name like "America/New_York", or a function (user) -> zone')
        self.time_zone = time_zone
        if not name:
            raise GraftError("A surface needs a name: surface(name=\"My app\", ...)")
        unversioned = version_problem(version)
        if unversioned:
            raise GraftError(f"{name}'s {unversioned}")
        capabilities = dict(capabilities or {})
        self._inputs = {}
        events = dict(events or {})
        network = list(network or [])
        for key, cap in capabilities.items():
            if not isinstance(key, str) or not _NAME.fullmatch(key):
                raise GraftError(f'Capability name "{key}" should look like "notes.list"')
            if key == "call" or key.startswith("call."):
                raise GraftError(f'"call" is reserved; rename capability "{key}"')
            reserved = next((p for p in RESERVED_CAPABILITY_PREFIXES if key.startswith(p)), None)
            if reserved:
                raise GraftError(f'"{reserved}" names are built in; rename capability "{key}"')
            if not callable(cap.get("run")):
                raise GraftError(f'Capability "{key}" needs a run(input, who) function')
            if not cap.get("does"):
                raise GraftError(f'Capability "{key}" needs a one-sentence "does" description')
            _check_label(f'Capability "{key}"', cap)
            if cap.get("explain") is not None and not callable(cap["explain"]):
                raise GraftError(f'Capability "{key}" explain should be a function from the input to a short text for '
                                 "the person asked to approve a call, like lambda input, who: title_of(who.user, input[\"id\"])")
            if cap.get("effect") is not None and cap["effect"] not in EFFECTS:
                raise GraftError(f'Capability "{key}" effect should be "read", "write" or "destructive"')
            _check_deprecated(f'Capability "{key}"', cap)
            try:
                # Its JSON for the contract, and its check.
                self._inputs[key] = open_input({} if cap.get("input") is None else cap["input"], f'Capability "{key}"')
            except ValueError as error:
                raise GraftError(str(error)) from None
        if isinstance(approve, str) or not all(isinstance(e, str) and e in EFFECTS for e in approve):
            raise GraftError('approve should list the effects that need the user\'s approval, from "read", "write" '
                             'and "destructive", like ["destructive"]')
        self.approval_effects = list(dict.fromkeys(approve))
        self._kept: dict[str, dict] = {}
        self._event_notes = {}
        self._event_labels = dict(TIME_LABELS)
        for event, means in list(events.items()):
            if event.startswith(RESERVED_EVENT_PREFIX):
                raise GraftError(f'"{RESERVED_EVENT_PREFIX}" events are built in; rename event "{event}"')
            if event.startswith(BEFORE_PREFIX):
                raise GraftError(f'"{BEFORE_PREFIX}" names are for hooks; declare "{event[len(BEFORE_PREFIX):]}" in before, not events')
            if isinstance(means, dict):
                if not isinstance(means.get("means"), str) or not means["means"]:
                    raise GraftError(f'Event "{event}" needs a "means" sentence: what happened, and its payload')
                _check_deprecated(f'Event "{event}"', means)
                _check_label(f'Event "{event}"', means)
                self._event_labels[event] = means.get("label")
                events[event] = means["means"]
                self._event_notes[event] = means.get("deprecated")
        self.hooks = {}
        for key, hook in dict(before or {}).items():
            if not isinstance(key, str) or not _NAME.fullmatch(key):
                raise GraftError(f'Before hook name "{key}" should look like "transactions.import"')
            if not isinstance(hook, dict) or not isinstance(hook.get("means"), str) or not hook["means"]:
                raise GraftError(f'Before hook "{key}" needs a "means" sentence: what is about to happen, and its payload')
            if hook.get("scope") is not None and (not isinstance(hook["scope"], str) or not hook["scope"]):
                raise GraftError(f'Before hook "{key}" scope should be a string, like "transactions:write"')
            _check_deprecated(f'Before hook "{key}"', hook)
            _check_label(f'Before hook "{key}"', hook)
            if hook.get("changes") is not None:
                try:
                    validate_shape(hook["changes"], f'Before hook "{key}" changes')
                except ValueError as error:
                    raise GraftError(str(error)) from None
            self.hooks[key] = {"means": hook["means"], "scope": hook.get("scope") or f"{BEFORE_PREFIX}{key}",
                               "changes": dict(hook["changes"]) if hook.get("changes") else None,
                               **_label(hook), **_deprecation(hook)}
        for pattern in network:
            if not is_host_pattern(pattern):
                raise GraftError(f'network entry "{pattern}" should be a domain like "api.example.com" or "*.example.com"')
        unknown = set(limits or {}) - set(DEFAULT_LIMITS)
        if unknown:
            raise GraftError(f"Unknown limit {sorted(unknown)[0]!r}; use ms, memory_mb, calls")
        try:
            self.secret_specs = {k: secret_spec(k, v, network) for k, v in dict(secrets or {}).items()}
        except ValueError as error:
            raise GraftError(str(error)) from None

        self.name = name
        self.about = about
        self.version = version
        self.capabilities = capabilities
        self.events = events
        self.can_grant = can_grant or (lambda user, scope: True)
        self.on_audit = audit
        self.limits = {**DEFAULT_LIMITS, **(limits or {})}
        self.network = network
        self.schedule = schedule
        self.fetch_impl = fetch or default_fetch
        self.now = now or datetime.now
        self.audit_log: list[dict] = []
        self._saved = Saved(StoreAdapter({} if store is None else store))
        self._secret_store = StoreAdapter({} if secret_store is None else secret_store)
        self._storage = Storage(self._saved)
        self._features: list[Feature] = []
        self._in_order = OneAtATime()  # one look at a user's saved installs at a time
        self._seen: dict = {}  # user -> the text of their saved installs, as last read here
        self._mine: set[str] = set()  # ids being installed or already uninstalled here: never started from the store
        self._unfinished: list[Feature] = []  # features whose uninstall failed, which uninstall() on them finishes
        self._joined = False  # whether restore() was called, so installs from other processes run here too
        self._net_slots = asyncio.Semaphore(NET_PER_SURFACE)
        self._added: set = set()  # users a feature was added for since the last look at them began
        self._last_fired: dict[str, str] = {}
        self._clock: asyncio.Task | None = None
        self._audit_queue: list[dict] = []
        self._audit_dropped = 0
        self._exporting: asyncio.Task | None = None
        # Graft's own surface on this app, where extensions are installed, or None.
        self.extensions = None
        self._auditing: set[asyncio.Task] = set()  # what an async audit callback still does
        if extensions is not None:
            if not isinstance(extensions, dict):
                raise GraftError('extensions should be a dict naming who installs them, like extensions={"user": "admin"}')
            options = dict(extensions)
            user = options.pop("user", None)
            if not isinstance(user, str) or not user:
                raise GraftError('extensions needs the user who installs them, like extensions={"user": "admin"}: that '
                                 "user's extensions are asked about every install and sent the audit log")
            unknown = next((k for k in options if k not in EXTENSION_OPTIONS), None)
            if unknown is not None:
                raise GraftError(f"extensions.{unknown} can't be set: Graft's own surface has Graft's name, "
                                 "capabilities, events and before hooks. It takes user, " + ", ".join(EXTENSION_OPTIONS))
            self.extensions_user = user
            self.extensions = Surface(**{**graft_definition(self), "fetch": self.fetch_impl, "now": self.now, **options})
            self.extensions._extending = self

    # ── the contract ────────────────────────────────────────────────────────

    @property
    def builtins(self) -> dict:
        """Built-in capabilities this surface offers, by name."""
        return {k: v for k, v in BUILTIN_CAPABILITIES.items() if k != "net.fetch" or self.network}

    @property
    def all_events(self) -> dict:
        """Every event features may listen for, including scheduled ones."""
        return {**self.events, **(TIME_EVENTS if self.schedule else {})}

    @property
    def contract(self) -> dict:
        """The contract as JSON, for tools."""
        return {
            "spec": SPEC,
            "name": self.name,
            "about": self.about,
            "version": self.version,
            "capabilities": [
                {"name": k, "does": c["does"], **_label(c), "scope": _scope_of(k, c), "input": self._inputs[k][0],
                 "effect": _effect_of(c), "approval": _effect_of(c) in self.approval_effects,
                 **_deprecation(c)}
                for k, c in self.capabilities.items()
            ],
            "events": [{"name": k, "means": v, **_label({"label": self._event_labels.get(k)}), **_deprecation({"deprecated": self._event_notes.get(k)})}
                       for k, v in self.all_events.items()],
            "before": [{"name": k, "means": h["means"], **_label(h), "scope": h["scope"], "changes": h["changes"], **_deprecation(h)}
                       for k, h in self.hooks.items()],
            "builtins": [{"name": k, "does": b["does"], "input": b["input"]} for k, b in self.builtins.items()],
            "network": list(self.network),
            "secrets": [{"name": k, "does": s["does"], "domain": s["domain"], "header": s["header"]}
                        for k, s in self.secret_specs.items()],
            "limits": {"ms": self.limits["ms"], "memoryMB": self.limits["memory_mb"], "calls": self.limits["calls"]},
            "devMode": callable(self.dev_mode),
        }

    @property
    def scopes(self) -> list[str]:
        """Every scope this surface uses."""
        return list(dict.fromkeys([*(_scope_of(k, c) for k, c in self.capabilities.items()),
                                   *(h["scope"] for h in self.hooks.values())]))

    def describe(self) -> str:
        """The contract as Markdown (GRAFT.md), for people and coding agents."""
        return self._describe(self.contract)

    def _describe(self, contract: dict) -> str:
        return render_guide(contract, {"name": self._extending.name, **{k: self._extending.contract[k] for k in ("capabilities", "network", "secrets")}}
                            if getattr(self, "_extending", None) else None)

    # ── install ─────────────────────────────────────────────────────────────

    # ── secrets ─────────────────────────────────────────────────────────────

    # ── approvals ───────────────────────────────────────────────────────────

    async def approvals(self, user: str | None = None) -> list[dict]:
        """Calls waiting for a person's answer, and answers not yet used, oldest first. Show the user
        each one: `label` says what it will do, `input` is exactly what with, and `explanation` (from the capability's
        `explain`, or None) what that stands for. Then call approve(id) or deny(id). An approval lasts 24 hours. Pass a user for only theirs."""
        live = []

        def look(all):
            live[:] = all["approvals"]

        await self._update_approvals(look)
        return [_shown(a) for a in live if user is None or a["user"] == user]

    async def approve(self, id: str, *, user: str | None = None) -> dict:
        """Let one waiting call go ahead: the next identical call from that feature runs, once. Pass `user`,
        the person answering, when the id comes from a request of theirs: only their own calls can be answered."""
        return await self._answer(id, "approved", user)

    async def deny(self, id: str, *, user: str | None = None) -> dict:
        """Refuse one waiting call: the feature's identical calls fail with "said no" until it expires.
        Takes `user` as approve does."""
        return await self._answer(id, "denied", user)

    async def _answer(self, id, status, user):
        answered = {}

        def answer(all):
            found = next((a for a in all["approvals"] if a["id"] == id and (user is None or a["user"] == user)), None)
            if found is None:
                raise GraftError(f'No approval "{_clip(id, 100)}" is waiting. It may have expired (approvals last 24 '
                                 "hours) or been used. List them with approvals(user)")
            answered.update({**found, "status": status})
            return {**all, "approvals": [answered if a is found else a for a in all["approvals"]]}

        await self._update_approvals(answer)
        return _shown(answered)

    async def _update_approvals(self, change):
        """Change the saved approvals; expired ones are left out."""
        def live(all):
            now = self.now().timestamp()
            return change({**all, "approvals": [a for a in all["approvals"] if a["_expires"] > now]})

        await self._update_list(APPROVALS_KEY, "approvals", "approvals", live)

    async def _approval(self, feature, capability, cap, value, checked, entry, command):
        """Use an approval for this exact call, or ask for one. Returns once there is a yes, used up; raises while
        there is none."""
        key = to_json([feature.id, capability, json.dumps(value, sort_keys=True, ensure_ascii=False,
                                                          separators=(",", ":"))])
        run = command if command and len(to_json(command)) <= RUN_KEEP else None
        found = None
        made = False
        explanation = not_asked = object()

        def use_or_ask(all):
            nonlocal found, made
            made = False
            found = next((a for a in all["approvals"] if a["_key"] == key), None)
            if found and found["status"] == "approved":
                return {**all, "approvals": [a for a in all["approvals"] if a is not found]}
            if found:
                if found["status"] != "waiting" or not command or found["run"] == run:
                    return None
                # Another run asks the same: after a yes, the one tried last is the one to offer again.
                asked, was = {**found, "run": run}, found
                found = asked
                return {**all, "approvals": [asked if a is was else a for a in all["approvals"]]}
            waiting = sum(1 for a in all["approvals"] if a["user"] == feature.user and a["status"] == "waiting")
            if waiting >= APPROVALS_WAITING:
                raise Refusal(f'"{capability}" needs the user\'s approval, and {APPROVALS_WAITING} calls are already '
                              "waiting for it. Ask them to approve or deny those first")
            if explanation is not_asked:
                return None
            now = self.now()
            found = {
                "id": f"a{all['next']}", "user": feature.user, "feature": feature.name, "feature_id": feature.id,
                "feature_hash": feature.hash, "capability": capability, "does": cap["does"],
                "label": cap.get("label") or cap["does"], "input": value, "explanation": explanation,
                "run": run,
                "status": "waiting", "at": iso_utc(now), "expires_at": iso_utc(now + timedelta(hours=APPROVAL_HOURS)),
                "_key": key, "_expires": (now + timedelta(hours=APPROVAL_HOURS)).timestamp(),
            }
            made = True
            return {"next": all["next"] + 1, "approvals": [*all["approvals"], found]}

        await self._update_approvals(use_or_ask)
        if found is None:
            who = Who(user=feature.user, feature=feature.name, feature_id=feature.id)
            explanation = await _explained(cap, checked, who)
            await self._update_approvals(use_or_ask)
        if made and await self._too_late(feature):
            raise Refusal(f'{feature.name} was uninstalled, so "{capability}" didn\'t run')
        entry["approval"] = found["id"]
        if found["status"] == "approved":
            return
        if found["status"] == "denied":
            raise Refusal(f'The user said no to "{capability}" with this input (approval {found["id"]}), so it '
                          "didn't run. Don't try it again; tell the user, and ask what they want instead")
        entry["waiting"] = True
        raise Refusal(f'"{capability}" is waiting for approval ({found["id"]}): it needs the user\'s yes '
                      f"each time, so it didn't run. {self.name} has asked them. Stop here; once they approve, run the "
                      "same command with the same input again")

    # ── install requests ────────────────────────────────────────────────────

    async def install_requests(self, user: str | None = None) -> list[dict]:
        """Installs that agents asked for through `serve`, oldest first, waiting or denied. Show the user each
        one's `markdown`: why, every scope and what it allows, and what it `replaces`. Then call
        approve_install(id) or deny_install(id). Pass a user for only theirs."""
        saved = []

        def look(all):
            saved[:] = [r for r in all["requests"] if user is None or r["user"] == user]

        await self._update_requests(look)
        records = await self._installs_of(dict.fromkeys(r["user"] for r in saved))
        shown = []
        for r in saved:
            replaces = [{"id": i["id"], "hash": i["hash"], "grant": i["grant"]} for i in records
                        if i["user"] == r["user"] and i["name"] == r["name"]]
            shown.append({**r, "replaces": replaces, "markdown": render_live_request(self.contract, r, replaces)})
        return shown

    async def approve_install(self, id: str, *, user: str | None = None) -> "Feature":
        """Say yes to one install request: install exactly the code and scopes it showed, for the user it's for. As
        with any install, it replaces their feature of the same name and keeps its data. If it can't install, it
        stays waiting. Pass `user`, the person answering, when the id comes from a request of theirs: only their
        own can be answered."""
        request = await self._take_request(id, user)
        try:
            return await self._install(request["source"], user=request["user"], grant=request["grant"],
                                       name=request["name"], origin=f"install request {id}", tried=request["tried"])
        except BaseException as error:
            await self._update_requests(lambda all: {**all, "requests": [*all["requests"], request]})
            if isinstance(error, Exception):
                error.args = (plain(str(error)),)
            raise

    async def deny_install(self, id: str, *, user: str | None = None) -> None:
        """Say no to one install request. The agent that asked can see that. Takes `user` as approve_install does."""
        def deny(all):
            request = _waiting_request(all["requests"], id, user)
            return {**all, "requests": [{**r, "status": "denied"} if r is request else r for r in all["requests"]]}

        await self._update_requests(deny)

    async def _take_request(self, id, user) -> dict:
        """Take one waiting request out of the store, so that it's answered once."""
        taken = []

        def take(all):
            taken[:] = [_waiting_request(all["requests"], id, user)]
            return {**all, "requests": [r for r in all["requests"] if r is not taken[0]]}

        await self._update_requests(take)
        return taken[0]

    async def _request_install(self, user: str, made: dict) -> dict:
        """For serve: keep a request for the user to answer. An id is never used for anything but what it first
        showed."""
        request = made["request"]
        for scope in request["grant"]:
            if not await self._allowed(user, scope):
                raise GraftError(f'This user isn\'t allowed to grant "{scope}" on {self.name}, so nothing was requested. '
                                 f'Write it without what needs "{scope}"')
        asked = []
        same_if = ("name", "hash", "why", "grant", "tried")

        def keep(all):
            theirs = [r for r in all["requests"] if r["user"] == user]
            same = next((r for r in theirs if r["status"] == "waiting"
                         and [r[k] for k in same_if] == [request[k] for k in same_if]), None)
            if same:
                asked[:] = [same["id"]]
                return None
            others = [r for r in theirs if r["name"] != request["name"]]
            if sum(1 for r in others if r["status"] == "waiting") >= REQUESTS_KEEP:
                raise GraftError(f"The user already has {REQUESTS_KEEP} install requests waiting. Ask them to answer "
                                 "those first")
            dropped = {r["id"] for r in theirs if r["name"] == request["name"]}
            asked[:] = [f"r{all['next']}"]
            kept = {"id": asked[0], "user": user, "status": "waiting", "at": iso_utc(self.now()), **request,
                    "source": made["source"]}
            denied = [r for r in others if r["status"] == "denied"]
            total = sum(len(to_json(r)) for r in [kept, *others])
            while denied and (len(denied) >= REQUESTS_KEEP or total > REQUESTS_SIZE):
                oldest = denied.pop(0)
                dropped.add(oldest["id"])
                total -= len(to_json(oldest))
            if total > REQUESTS_SIZE:
                raise GraftError(f"The user's waiting install requests would hold too much code. Send a smaller feature, "
                                 "or ask them to answer those waiting first")
            return {"next": all["next"] + 1,
                    "requests": [*(r for r in all["requests"] if r["id"] not in dropped), kept]}

        await self._update_requests(keep)
        return next(r for r in await self.install_requests(user) if r["id"] == asked[0])

    async def _history(self, user: str) -> list[dict]:
        """For serve: what graft migrate reads about a user's features: each one's hash, version and the steps it
        was tried with."""
        records = await self._installs_of([user])
        return [{"hash": r.get("hash"), "surfaceVersion": r.get("surfaceVersion"), "tried": r.get("tried")}
                for r in [*records, *await self.install_requests(user)]]

    async def kept(self, user: str) -> list[dict]:
        """A user's installed features that aren't running, and why: ones restore() couldn't start, as
        [{"id", "name", "error"}]. Show them next to features(user), which has the running ones; uninstall(id)
        removes one."""
        if not user:
            raise GraftError("kept() needs the user whose features to look up: kept(user)")
        await self._look(user)
        return [{k: r[k] for k in ("id", "name", "error")} for r in self._kept.values() if r["user"] == user]

    async def set_secret(self, user: str, name: str, value: str | None):
        """Store, replace or (with None) remove a user's value for one of this surface's secrets.
        Features that user installs, granted "secret:<name>", can then have it added to their
        requests to the secret's domain. They never see it."""
        if not user:
            raise GraftError("set_secret() needs the user whose secret it is: set_secret(user, name, value)")
        if not isinstance(name, str) or name not in self.secret_specs:
            raise GraftError(f'{self.name} has no secret "{_clip(name, 100)}". Declare it in surface(secrets=...). '
                             f'Declared: {", ".join(self.secret_specs) or "none"}')
        key = to_json([user, name])
        if value is None:
            if self._secret_store.can_delete:
                await self._in_secret_store("delete", key)
            else:
                await self._in_secret_store("set", key, "")
            return
        problem = secret_value_problem(value)
        if problem:
            raise GraftError(f'The "{name}" secret wasn\'t stored: {problem}')
        await self._in_secret_store("set", key, value)

    async def secrets(self, user: str) -> list[dict]:
        """This surface's secrets and whether a user has stored each one, for your settings screen. Never the values."""
        return [{"name": k, "does": s["does"], "domain": s["domain"], "stored": bool(await self._secret_value(user, k))}
                for k, s in self.secret_specs.items()]

    async def _secret_value(self, user: str, name: str) -> str | None:
        value = await self._in_secret_store("get", to_json([user, name]))
        return value if isinstance(value, str) and value else None

    async def _in_secret_store(self, op, *args):
        """What goes wrong in the secret store is for the host to read, not for a feature or a user."""
        try:
            return await getattr(self._secret_store, op)(*args)
        except Exception as error:
            raise HostError(f"the secret store failed: {error}") from error

    # ── install ─────────────────────────────────────────────────────────────

    async def restore(self) -> list[dict]:
        """Run again every feature installed before the host restarted, with the same id, code and
        grants. Call it once at startup, after creating the surface. Each one goes through install's
        checks again, the policy included: one that fails is kept and tried again at the next
        restore, until you uninstall(id) it. After a breaking surface version, so is one that no
        longer fits: its error says what changed and to run `graft migrate`. One that still fits
        moves to the new version.

        Returns [{"id", "name", "user", "ok", "error"?}]."""
        self._joined = True
        if watch.get() is not None:
            watch.get()["used"].append(self)
        self._start_clock()  # features to tick may come from another process
        results = []
        for user in (await self._index())["users"]:
            results.extend(await self._look(user, again=True))
            try:
                await self._finish_all(user)  # uninstalls cut short, by a crash say; until then only listed as gone
            except GraftError:
                pass
        return sorted(results, key=lambda r: _id_number(r["id"]))

    async def sync(self, user: str) -> None:
        """Bring one user's features up to date with the store: stop those uninstalled in another process and, once
        restore() was called, run those installed there. Events, before hooks, the schedule and runs do it
        themselves. If several processes share the store, call it before commands(user) and features(user), which
        only list."""
        if not user:
            raise GraftError("sync() needs the user whose features to look up: sync(user)")
        await self._look(user)

    async def _look(self, user, again=False) -> list[dict]:
        """What sync does. With `again`, also try the ones kept earlier. Returns what became of each it started."""
        async with self._in_order(user):
            # Listed before reading: each was saved before it was listed, so one that isn't saved now is gone.
            running = self.features(user)
            self._added.discard(user)
            raw = await self._saved.get(_installs_key(user))
            if not again and user in self._seen and self._seen[user] == raw:
                return []
            records = [r for r in _read_installs(raw, user) if not r.get("gone")]
            saved = {r.get("id") for r in records}
            for f in running:
                if f.id not in saved:
                    self._unload(f)
            for k in list(self._kept.values()):
                if k["user"] == user and k["id"] not in saved:
                    self._kept.pop(k["id"], None)
            results = []
            for record in records if self._joined else []:
                id = record.get("id")
                if id in self._mine or (id in self._kept and not again) or any(f.id == id for f in self._features):
                    continue
                results.append(await self._start(record))
            # A feature added meanwhile may be missing from what was read, so the next look compares again.
            if user not in self._added:
                self._seen[user] = raw
            return results

    async def _start(self, record) -> dict:
        """Run one saved install, or keep it with the reason it can't run."""
        id, user = record.get("id"), record.get("user")
        try:
            source = record.get("source")
            digest = hashlib.sha256(source.encode("utf-8")).hexdigest() if isinstance(source, str) else None
            if f"sha256:{digest}" != record.get("hash"):
                raise GraftError("Its saved code doesn't match its hash, so it wasn't run. Install it again from its origin")
            f = await self._install(source, user=user, grant=record.get("grant") or [], name=record.get("name"),
                                    origin=record.get("origin"), limits=record.get("limits"), record=record)
            self._kept.pop(id, None)
            return {"id": id, "name": f.name, "user": user, "ok": True}
        except Exception as error:
            self._kept[id] = {
                "id": id, "name": record.get("name"), "user": user,
                "error": f"{self.name} couldn't save it, so it isn't running. It's tried again when {self.name} "
                         "restarts" if isinstance(error, HostError) else str(error)}
            return {"id": id, "name": record.get("name"), "user": user, "ok": False, "error": str(error)}

    async def _still_installed(self, feature: "Feature"):
        """For Feature: raise unless it's still installed, here and in the store. No answer from the store is a no."""
        try:
            if feature in self._features:
                await self._look(feature.user)
        except Exception as error:
            raise HostError(f"{self.name} couldn't check that {feature.name} is still installed, so it didn't run: "
                            f"{error}") from error
        if feature not in self._features:
            raise GraftError(f"{feature.name} was uninstalled, so it can't run. Install it again to use it")

    async def uninstall(self, id: str, *, user: str | None = None) -> None:
        """Uninstall a feature by id, whether it's running or was kept by restore(). What it saved is deleted with it,
        unless another install shares it: to update a feature and keep its data, install the new version under the
        same name instead. Returns once it's gone from the store, so it won't come back after a restart. If it fails, call it
        again. Pass `user`, the person asking, when the id comes from a request of theirs: only their own features can be uninstalled."""
        started = time.perf_counter()
        feature = next((f for f in self._features if f.id == id and user in (None, f.user)), None)
        if feature:
            self._unload(feature)
            return await self._remove(feature, started)
        users = (await self._index())["users"] if user is None else [user]
        r = next((r for r in await self._installs_of(users, gone=True) if r.get("id") == id), None)
        if r is None and user is not None:
            raise GraftError(f'This user has no feature "{_clip(id, 100)}". It may be uninstalled already. List theirs with '
                             "features(user) and kept(user)")
        if r is None or not await self._drop(r["user"], id, _storage_key(r)):
            return
        self._audit_gone(r, started)

    async def forget(self, user: str) -> None:
        """Delete everything Graft keeps for a user, for when they leave or ask you to: their features, running or
        not, and what those saved, their install requests and approvals, and their secrets. End their sessions and
        keys first, so that nothing new is made. Runs still going can't save anything afterwards. Call it again if it
        fails, or to be sure. It leaves one audit entry, graft.forget. What it can't reach is yours to delete: the
        audit entries your `audit` callback saved, what extensions kept from the audit log, and secrets this surface
        no longer declares."""
        if not isinstance(user, str) or not user:
            raise GraftError("forget() needs the id of the user to forget: forget(user)")
        started = time.perf_counter()
        for f in self.features(user):
            self._unload(f)
        more = True
        while more:
            await self._update_installs(user, lambda records: [{**r, "gone": True} for r in records] or None)
            await self._finish_all(user)
            if not await self._installs_of([user], gone=True):
                await self._saved.remove(_installs_key(user))

            def unlist(raw):
                index = _read_index(raw)
                return to_json({**index, "users": [u for u in index["users"] if u != user]}) if user in index["users"] else None

            await self._saved.update(INSTALLS_KEY, unlist)
            more = bool(await self._installs_of([user], gone=True))
        if await self._saved.get(APPROVALS_KEY):
            await self._update_approvals(lambda all: {**all, "approvals": [a for a in all["approvals"] if a["user"] != user]})
        if await self._saved.get(REQUESTS_KEY):
            await self._update_requests(lambda all: {**all, "requests": [r for r in all["requests"] if r["user"] != user]})
        for name in self.secret_specs:
            await self.set_secret(user, name, None)
        for f in self.features(user):
            self._unload(f)
        self._kept = {id: k for id, k in self._kept.items() if k["user"] != user}
        self._seen.pop(user, None)
        self.audit_log[:] = [e for e in self.audit_log if e["user"] != user]
        self._audit_install("forget", started, user=user, name=None, id=None, hash=None, version=self.version,
                            origin=None, grant=[], outcome="forgotten")

    def _audit_gone(self, r: dict, started):
        """The audit entry for a saved install that's gone."""
        self._audit_install("uninstall", started, user=r.get("user"), name=r.get("name"), id=r.get("id"),
                            hash=r.get("hash"), version=r.get("surfaceVersion"), origin=r.get("origin"),
                            grant=sorted(r.get("grant") or []), outcome="uninstalled")

    async def _remove(self, feature: "Feature", started):
        """Take a feature that was just stopped here out of the store."""
        if feature not in self._unfinished:
            self._unfinished.append(feature)
        there = await self._drop(feature.user, feature.id, feature.storage_key)
        self._unfinished = [f for f in self._unfinished if f is not feature]
        if there:
            self._audit_install("uninstall", started, user=feature.user, name=feature.name, id=feature.id,
                                hash=feature.hash, version=feature.surface_version, origin=feature.origin,
                                grant=sorted(feature.grant), outcome="uninstalled")

    async def _drop(self, user, id, storage_key) -> bool:
        """Take an install and what was kept for it out of the store. Returns whether it was there. It's first marked as
        gone: from then on no process runs it or lets it save anything, but the list still says where its data is. So
        whichever step fails, doing this again, forget() or restore() finishes it."""
        self._mine.add(id)
        await self._update_installs(user, lambda records: [{**r, "gone": True} if r.get("id") == id else r for r in records]
                                    if any(r.get("id") == id for r in records) else None)
        return await self._finish(user, id, storage_key)

    async def _finish(self, user, id, storage_key) -> bool:
        """Delete what's left of an install marked as gone, and take it off the list last. Returns whether it was on it."""
        self._mine.add(id)
        await self._drop_rest(id)
        if not any(_storage_key(r) == storage_key for r in await self._installs_of([user])):
            await self._drop_data(storage_key)
        there = False

        def drop(records):
            nonlocal there
            there = any(r.get("id") == id for r in records)
            return [r for r in records if r.get("id") != id] if there else None

        await self._update_installs(user, drop)
        return there

    async def _finish_all(self, user, storage_key=None):
        """Finish a user's uninstalls that were cut short: all, or those that saved under a storage key."""
        for r in await self._installs_of([user], gone=True):
            if r.get("gone") and storage_key in (None, _storage_key(r)):
                if await self._finish(user, r.get("id"), _storage_key(r)):
                    self._audit_gone(r, time.perf_counter())

    async def _drop_data(self, storage_key):
        """Delete what was saved under a storage key (none if None), and when its scheduled events last fired."""
        if storage_key is None:
            return
        await self._saved.remove(storage_key)
        for event in TIME_EVENTS:
            await self._saved.remove(_schedule_key(storage_key, event))

    async def _too_late(self, feature: "Feature") -> bool:
        """After saving something for a feature: if it was uninstalled meanwhile, here or in another process, delete
        that again, and say so. Whoever uninstalled it marked it as gone first and deleted what was there then."""
        try:
            records = await self._installs_of([feature.user])
        except GraftError:
            return False
        if any(r.get("id") == feature.id for r in records):
            return False
        await self._drop_rest(feature.id)
        if any(_storage_key(r) == feature.storage_key for r in records):
            return False  # a newer version of it goes on with the same data
        await self._drop_data(feature.storage_key)
        return True

    async def _drop_rest(self, id):
        """Take what else was kept for an install that's gone out of the store."""
        self._kept.pop(id, None)
        await self._update_approvals(
            lambda all: {**all, "approvals": [a for a in all["approvals"] if a["feature_id"] != id]}
            if any(a["feature_id"] == id for a in all["approvals"]) else None)
        for event in TIME_EVENTS:
            await self._saved.remove(_fired_key(id, event))

    async def install(self, source: str, *, user: str, grant=(), name: str | None = None, origin: str | None = None,
                      limits=None) -> "Feature":
        """Install a feature for one user. `grant=["*"]` means every scope this surface has,
        each still subject to `can_grant`; other entries next to it are kept, so
        `["*", "net:api.example.com"]` adds that domain. Network access and secrets are never included in "*":
        grant each domain as "net:<domain>" and each secret as "secret:<name>". Pass a stable `name` so the feature can be
        updated: installing under a name the user already has replaces that feature, and keeps its storage. Without a
        name, storage is tied to this exact source code. Pass `origin` to record where the code
        came from (a URL, a Git commit); the feature's `hash` ("sha256:<hex>" of the source) is
        recorded either way, and in every audit entry."""
        return await self._install(source, user=user, grant=grant, name=name, origin=origin, limits=limits)

    async def inspect(self, source: str) -> dict:
        """What a feature is and asks for, for the screen on which a person decides whether to install it:
        {"name", "hash", "commands", "events", "asks": [{"scope", "means", "effect"?, "approval"?}]}. Nothing is
        installed or saved, and it can't call anything. Raises as install() does if the code doesn't fit this surface.
        To install it with all it asks for: install(source, user=..., name=..., grant=[a["scope"] for a in asks])."""
        sandbox = await self._load(source, "feature", self.limits, [])
        try:
            shape = self._fitting(sandbox, None)
        except Exception as error:
            raise GraftError(f"Feature {error}") from None
        finally:
            sandbox.dispose()
        return {
            "name": _name_of(shape),
            "hash": f"sha256:{hashlib.sha256(source.encode('utf-8')).hexdigest()}",
            "commands": [{"name": _clip(c["name"], 100), "does": None if c.get("does") is None else _clip(c["does"], 500),
                          "input": c.get("input")} for c in shape["commands"]],
            "events": [e for e in dict.fromkeys(shape["on"]) if not e.startswith(BEFORE_PREFIX)],
            "asks": self._asks(shape["needs"], shape["on"], shape["network"], shape["secrets"]),
        }

    def _asks(self, needs, on, network, secrets) -> list[dict]:
        """Every scope that what a feature declares needs, and what each lets it do."""
        has = self.contract
        hooks = {e[len(BEFORE_PREFIX):] for e in on if e.startswith(BEFORE_PREFIX)}
        return [
            *({"scope": c["scope"], "means": c.get("label") or c["does"], "effect": c["effect"], "approval": c["approval"]}
              for c in has["capabilities"] if c["name"] in needs),
            *({"scope": h["scope"], "means": h.get("label") or h["means"]} for h in has["before"] if h["name"] in hooks),
            *({"scope": f"net:{d}", "means": f"Send anything it can read to {d}"} for d in dict.fromkeys(network)),
            *({"scope": f"secret:{s['name']}", "means": f"Use your {s['name']} key with {s['domain']}. It never sees the key"}
              for s in has["secrets"] if s["name"] in secrets),
        ]

    async def _load(self, source, name, limits, holder: list["Feature"], owner=None) -> Sandbox:
        """Load a feature's code in a sandbox of its own. It can call nothing until `holder` has its Feature."""
        if not isinstance(source, str):
            raise GraftError("Pass the feature's source code as a string")

        async def on_call(capability, raw, refusal, cause, command):
            if not holder:
                raise Refusal("Call capabilities from commands or event handlers, not while the feature loads")
            # Everything the call does in the host, its audit entry included, is this feature's doing.
            with caused_by(both(Cause(((self, holder[0].id),)), cause)):
                return await self._call(holder[0], capability, raw, refusal, command)

        def on_log(level, text, at):
            if not holder:
                return
            logs = holder[0].logs
            logs.append({"at": _now_iso(at), "level": level, "text": _clip(text, 1000)})
            if len(logs) > LOGS_KEEP:
                del logs[0]

        try:
            return await Sandbox.create(source=source, filename=f"{name}.js", limits=limits, owner=owner,
                                        capability_names=[*self.capabilities, *self.builtins],
                                        on_call=on_call, on_log=on_log)
        except Exception as error:
            raise GraftError(str(error)) from None

    def _fitting(self, sandbox: Sandbox, granted, fits=None) -> dict:
        """What a loaded feature declares, once it fits this surface and (unless None) the scopes `granted`.
        `fits(shape)` may check more, first."""
        shape = sandbox.describe()
        if fits:
            fits(shape)
        for need in shape["needs"]:
            cap = self.capabilities.get(need)
            if cap is None:
                raise GraftError(f'needs "{_clip(need, 100)}", but {self.name} has no such capability. '
                                 f'Available: {", ".join(self.capabilities)}')
            scope = _scope_of(need, cap)
            if granted is not None and scope not in granted:
                raise GraftError(f'needs "{need}", which requires the "{scope}" scope. '
                                 f'Grant it, or remove "{need}" from needs.')
        for event in shape["on"]:
            if event.startswith(BEFORE_PREFIX):
                hook = self.hooks.get(event[len(BEFORE_PREFIX):])
                if hook is None:
                    available = ", ".join(BEFORE_PREFIX + h for h in self.hooks) or "none"
                    raise GraftError(f'listens for "{_clip(event, 100)}", but {self.name} has no such before hook. '
                                     f"Available: {available}")
                if granted is not None and hook["scope"] not in granted:
                    raise GraftError(f'listens for "{event}", which requires the "{hook["scope"]}" scope. '
                                     "Grant it, or remove the handler.")
                continue
            if event not in self.all_events:
                hint = (f" {self.name} doesn't run scheduled events."
                        if event.startswith(RESERVED_EVENT_PREFIX) and not self.schedule else "")
                raise GraftError(f'listens for "{_clip(event, 100)}", but {self.name} has no such event.{hint} '
                                 f'Available: {", ".join(self.all_events) or "none"}')
        for pattern in shape["network"]:
            if not is_host_pattern(pattern):
                raise GraftError(f'network entry "{_clip(pattern, 100)}" should be a domain like "api.example.com"')
            if not is_covered(pattern, self.network):
                raise GraftError(f'wants network access to "{pattern}", which {self.name} doesn\'t allow. '
                                 f'Allowed: {", ".join(self.network) or "none"}')
            if granted is not None and f"net:{pattern}" not in granted:
                raise GraftError(f'wants network access to "{pattern}". Grant "net:{pattern}", or remove it from network.')
        for secret in shape["secrets"]:
            spec = self.secret_specs.get(secret) if isinstance(secret, str) else None
            if spec is None:
                raise GraftError(f'uses the secret "{_clip(secret, 100)}", but {self.name} has no such secret. '
                                 f'Available: {", ".join(self.secret_specs) or "none"}')
            if granted is not None and f"secret:{secret}" not in granted:
                raise GraftError(f'uses the "{secret}" secret. Grant "secret:{secret}", or remove it from secrets.')
            if not any(host_matches(spec["domain"], p) for p in shape["network"]):
                raise GraftError(f'uses the "{secret}" secret, which only goes to {spec["domain"]}. '
                                 f'Add "{spec["domain"]}" to network.')
        for command in shape["commands"]:
            problem = command_problem(command)
            if problem:
                raise GraftError(problem)
        return shape

    async def _install(self, source, *, user, grant=(), name=None, origin=None, limits=None, record=None,
                       tried=None):
        started = time.perf_counter()
        if not user:
            raise GraftError('install() needs the user the feature acts for: install(source, user="ana")')
        if origin is not None and (not isinstance(origin, str) or not origin):
            raise GraftError("origin should say where the code came from, as a string, like "
                             '"https://github.com/ana/budget-tools/blob/3f2c1e0/alerts.js"')
        grant = list(grant or [])
        granted = dict.fromkeys([*self.scopes, *(g for g in grant if g != "*")] if "*" in grant else grant)
        for scope in granted:
            if not await self._allowed(user, scope):
                raise GraftError(f'This user isn\'t allowed to grant "{scope}" on {self.name}')
        self._start_clock()

        holder: list[Feature] = []
        sandbox = await self._load(source, name or "feature", {**self.limits, **(limits or {})}, holder, user)
        shape = None
        installed_for = (record or {}).get("surfaceVersion")
        moved = record is not None and (not installed_for or breaking_part(installed_for) != breaking_part(self.version))

        def fits(declared):
            nonlocal shape
            shape = declared
            if not moved or not installed_for:
                return
            gone = unfit(declared, record.get("uses") or {}, self.contract, granted)
            if gone:
                raise GraftError(f"was installed for {self.name} {installed_for}, and {self.version} changed what "
                                 f"it uses: {'; '.join(gone)}. It's kept, but not running. Run graft migrate on "
                                 "its code for what an agent needs to update it, and install the new version"
                                 + (" under the same name: it replaces this one and keeps what it saved" if record.get("name")
                                    else f', then remove this one with uninstall("{record["id"]}")'))

        try:
            self._fitting(sandbox, granted, fits)
        except Exception as error:
            sandbox.dispose()
            label = name or (shape or {}).get("name") or "Feature"
            raise GraftError(f"{label} {error}") from None

        digest = hashlib.sha256(source.encode("utf-8")).hexdigest()
        storage_key = _storage_key({"user": user, "name": name, "source": source})
        hash = f"sha256:{digest}"
        kept = _clip(origin, 500) if origin else None
        checks = None
        if record is None and self.extensions is not None:
            label = _name_of(shape, name)
            payload = install_payload(self, user=user, name=label, hash=hash, origin=kept, shape=shape,
                                      granted=granted, everything="*" in grant, source=source)
            with caused_by(NOTHING):
                checked = await self.extensions.before("feature.install", payload, user=self.extensions_user)
            listener = getattr(self, "_on_extensions", None)
            if listener:
                listener("feature.install", checked)
            vetoed = checked["vetoed"]
            checks = checked["deliveries"]
            if vetoed:
                sandbox.dispose()
                error = f'{label} wasn\'t installed: the "{vetoed["feature"]}" extension refused it: {vetoed["reason"]}'
                self._audit_install("install", started, user=user, name=label, id=None, hash=hash,
                                    version=self.version, origin=kept, grant=payload["grant"], outcome="refused", checks=checks, error=error)
                raise GraftError(error)
        installed_at = (record or {}).get("at") or _now_iso()
        made = {"surfaceVersion": self.version, "uses": uses_of(self.contract, shape)}
        replaced = []
        if record is None:
            late = True

            def save(records):
                nonlocal late
                replaced[:] = [r for r in records if name and r.get("name") == name and not r.get("gone")]
                late = (any(_id_number(r["id"]) > _id_number(id) for r in replaced)
                        or any(r.get("gone") and _storage_key(r) == storage_key for r in records))
                if late:
                    return None
                return [*({**r, "gone": True} if r in replaced else r for r in records),
                        {"id": id, "user": user, "name": name, "origin": kept, "hash": hash,
                         "grant": list(granted), "limits": limits, "source": source, "at": installed_at, **made,
                         **({"tried": tried} if tried else {})}]

            id = None
            try:
                # The newest id of a name stays, whichever process saves it: a later one that's saved first means
                # trying again with a new id.
                while late:
                    self._mine.discard(id)
                    id = await self._new_id(user)
                    self._mine.add(id)
                    await self._finish_all(user, storage_key)  # or it would read what an uninstall cut short left
                    await self._update_installs(user, save)
                await self._new_id(user, take=False)  # forget() may have taken the user off the list since
            except Exception as error:
                sandbox.dispose()
                label = name or shape.get("name") or "Feature"
                raise HostError(f"{label} couldn't be saved, so it wasn't installed: {error}") from None
        else:
            id = record["id"]
            if moved:
                try:
                    await self._update_installs(user, lambda records: [{**r, **made} if r.get("id") == id else r
                                                                 for r in records])
                except Exception as error:
                    sandbox.dispose()
                    label = name or shape.get("name") or "Feature"
                    raise HostError(f"{label} fits {self.name} {self.version}, but that couldn't be saved, so it "
                                     f"isn't running: {error}") from None
        surface_version = self.version if moved or record is None else installed_for
        feature = Feature(surface=self, sandbox=sandbox, user=user, grant=granted, shape=shape, name=name,
                          source=source, storage_key=storage_key, id=id, hash=hash, origin=kept,
                          installed_at=installed_at, surface_version=surface_version)
        holder.append(feature)
        self._features.append(feature)
        for r in replaced:
            self._mine.add(r["id"])
            for f in [f for f in self._features if f.id == r["id"]]:
                self._unload(f)
        # It may have been uninstalled elsewhere already, so the next look compares it with the store.
        self._seen.pop(user, None)
        self._added.add(user)
        self._mine.discard(id)
        if record is None:
            self._audit_install("install", started, user=user, name=feature.name, id=id, hash=hash,
                                version=surface_version, origin=kept, grant=sorted([*(["*"] if "*" in grant else []), *granted]), outcome="installed",
                                checks=checks or [])
        for r in replaced:
            try:
                await self._finish(user, r["id"], storage_key)
            except GraftError:
                pass  # marked as gone already: the next restore, install or uninstall under this name finishes it
            self._audit_gone(r, started)
        scheduled = any(event in TIME_EVENTS for event in feature.on)
        _, periods = clock_of(self.now(), await self._zone_of(user)) if scheduled else (None, None)
        for event in feature.on:
            if event not in TIME_EVENTS:
                continue
            await self._saved.update(_schedule_key(storage_key, event), lambda saved: saved or periods[event])
            last = await self._saved.get(_schedule_key(storage_key, event))
            # From here on its own: another install that shares its storage fires too.
            await self._saved.update(_fired_key(id, event), lambda saved: saved or last)
            self._last_fired[f"{feature.id}|{event}"] = await self._saved.get(_fired_key(id, event))
        if scheduled:
            await self._too_late(feature)
        return feature

    # ── events ──────────────────────────────────────────────────────────────

    def cause(self) -> dict | None:
        """What led to the work being done now, as plain JSON, or None if a person or the app itself did. Save it with
        each job you queue, and do the job in `with surface.caused_by(job["cause"]):`: then features aren't told of
        what they caused through a queue either, and an agent's limited key stays limited."""
        cause = cause_now()
        features = [id for surface, id in cause.chain if surface is self]
        if not features and cause.scopes is None:
            return None
        return {"features": features, "scopes": None if cause.scopes is None else sorted(cause.scopes)}

    @contextmanager
    def caused_by(self, cause: dict | None):
        """Do a queued job as part of what led to it: `cause` is what `cause()` gave when it was queued."""
        if cause is None:
            yield
            return

        def texts(v):
            return isinstance(v, list) and all(isinstance(x, str) for x in v)

        if (not isinstance(cause, dict) or not texts(cause.get("features"))
                or not (cause.get("scopes", 0) is None or texts(cause.get("scopes")))):
            raise GraftError("caused_by(cause) takes what cause() returned when the job was queued, saved with it as "
                             "JSON, or None")
        scopes = None if cause["scopes"] is None else frozenset(cause["scopes"])
        with caused_by(both(Cause(tuple((self, id) for id in cause["features"]), scopes), cause_now())):
            yield

    async def _listeners(self, user, event, cause: Cause) -> list["Feature"]:
        """A user's features that listen for an event and didn't cause it, oldest first. If the store can't be read, each run then says so."""
        if watch.get() is not None and self not in watch.get()["made"]:
            watch.get()["used"].append(self)
        try:
            await self._look(user)
        except GraftError:
            pass
        return [f for f in self.features(user) if event in f.on and (self, f.id) not in cause.chain]

    async def emit(self, event: str, payload=None, *, user: str | None = None) -> list[dict]:
        """Tell one user's features that something happened. Delivered only to features that
        user installed, one at a time, in install order, so features never race each other. A feature
        isn't told of what it caused: while a capability it called runs, emit() in that same async
        work skips it, and every feature whose call led there. `before` does the same."""
        cause = cause_now()
        if event not in self.events:
            hint = (f'. For a before hook, call before("{event[len(BEFORE_PREFIX):]}", payload, user=...)'
                    if str(event).startswith(BEFORE_PREFIX) else "")
            raise GraftError(f'{self.name} has no event "{event}"{hint}')
        if not user:
            raise GraftError(f'emit("{event}") needs the user it concerns: emit(event, payload, user="ana")')
        deliveries = []
        for f in await self._listeners(user, event, cause):
            try:
                result = await f._invoke("event", event, {} if payload is None else payload, cause)
                deliveries.append({"feature": f.name, "id": f.id, "ok": True, "result": result})
            except Exception as error:
                deliveries.append({"feature": f.name, "id": f.id, "ok": False, "error": str(error)})
        return deliveries

    async def before(self, action: str, payload=None, *, user: str | None = None) -> dict:
        """Ask one user's features before you do something they may stop or change. Handlers run
        one at a time, in install order, each seeing earlier changes. A veto stops the rest. A
        handler that fails, or whose scope was revoked, is skipped. Do the action only if
        `vetoed` is None, with the returned `payload`.

        Returns {"payload": dict, "vetoed": None | {"feature", "id", "reason"}, "deliveries": [...]}."""
        hook = self.hooks.get(action) if isinstance(action, str) else None
        if hook is None:
            raise GraftError(f'{self.name} has no before hook "{action}". Declare it in surface(before=...). '
                             f'Declared: {", ".join(self.hooks) or "none"}')
        if not user:
            raise GraftError(f'before("{action}") needs the user it concerns: before(action, payload, user="ana")')
        if not isinstance(payload, dict):
            raise GraftError(f'before("{action}") needs a payload dict')
        cause = cause_now()
        event = BEFORE_PREFIX + action
        current = payload
        deliveries = []
        for f in await self._listeners(user, event, cause):
            delivery = {"feature": f.name, "id": f.id, "ok": False}
            deliveries.append(delivery)
            try:
                if not await self._allowed(f.user, hook["scope"]):
                    raise GraftError(f'The user is no longer allowed to use "{hook["scope"]}"')
                beyond = _beyond_key(cause, hook["scope"])
                if beyond:
                    raise GraftError(f"{event} {beyond}")
                answer = _hook_answer(await f._invoke("event", event, current, cause), hook, event)
                delivery["ok"] = True
                if "veto" in answer:
                    delivery["veto"] = answer["veto"]
                    return {"payload": current, "vetoed": {"feature": f.name, "id": f.id, "reason": answer["veto"]},
                            "deliveries": deliveries}
                if "change" in answer:
                    current = {**current, **answer["change"]}
                    delivery["changed"] = True
            except Exception as error:
                delivery["error"] = str(error)
        return {"payload": current, "vetoed": None, "deliveries": deliveries}

    def commands(self, user: str) -> list[dict]:
        """Every command available to a user, for your command palette or menu. Each has
        `does` (a sentence, or None) and `input` (a shape like a capability's, or None if
        the command didn't declare one), so you can render a form."""
        return [
            {"feature": f.name, "id": f.id, "command": c, "does": f._command_specs[c]["does"],
             "input": None if f._command_specs[c]["input"] is None else dict(f._command_specs[c]["input"]),
             "run": (lambda input=None, f=f, c=c: f.run(c, input))}
            for f in self.features(user) for c in f.commands
        ]

    def features(self, user: str) -> list["Feature"]:
        """Features installed for a user, oldest first. Like commands(user), it lists what this process knows: see
        sync(user)."""
        return sorted((f for f in self._features if f.user == user), key=lambda f: _id_number(f.id))

    async def tick(self, now: datetime | None = None) -> list[dict]:
        """Fire any scheduled events that are due. Runs every minute on its own when
        `schedule=True` (inside a running event loop); call it yourself to drive time from your
        own scheduler or tests. Missed periods fire once, including periods missed while the
        host was down (the last period fired is kept in the store). If several processes share the
        store, each may tick: one of them fires it."""
        now = now or self.now()
        deliveries = []
        zones = {}
        users = [f.user for f in self._features]
        try:
            users = (await self._index())["users"] if self._joined else users
        except GraftError:
            pass
        for user in dict.fromkeys(users):
            try:
                await self._look(user)
            except GraftError:
                pass
        for f in sorted(self._features, key=lambda f: _id_number(f.id)):
            if not any(event in TIME_EVENTS for event in f.on):
                continue
            if f.user not in zones:
                zones[f.user] = await self._zone_of(f.user)
            payload, periods = clock_of(now, zones[f.user])
            for event in f.on:
                if event not in TIME_EVENTS:
                    continue
                key = f"{f.id}|{event}"
                last = self._last_fired.get(key)
                if f not in self._features or last is None or periods[event] <= last:
                    continue
                try:
                    previous = await self._claim(f, event, periods[event], last)
                    self._last_fired[key] = periods[event]
                    if previous is None:
                        continue
                    result = await f._invoke("event", event, {**payload, "previous": previous}, NOTHING)
                    deliveries.append({"feature": f.name, "id": f.id, "event": event, "ok": True, "result": result})
                except Exception as error:
                    deliveries.append({"feature": f.name, "id": f.id, "event": event, "ok": False, "error": str(error)})
        return deliveries

    async def _claim(self, feature: "Feature", event, period, last) -> str | None:
        """Take a period for this process to fire, before firing it. Returns the last one fired, or None if another
        process has this one."""
        previous = None

        def take(saved):
            nonlocal previous
            previous = None if saved and saved >= period else saved or last
            return None if previous is None else period

        await self._saved.update(_fired_key(feature.id, event), take)
        if previous is not None:  # for the next version, which carries on from here
            await self._saved.update(_schedule_key(feature.storage_key, event),
                                     lambda saved: None if saved and saved >= period else period)
            await self._too_late(feature)
        return previous

    def close(self):
        """Stop the scheduler, and Graft's own surface's."""
        if self._clock:
            self._clock.cancel()
        self._clock = None
        if self.extensions is not None:
            self.extensions.close()

    async def flush(self):
        """Wait until extensions listening for audit.written have been sent every audit entry so far.
        Entries go to them in the background, so call this before the host stops."""
        while self._audit_queue or _alive(self._exporting):
            self._send_queued()
            await asyncio.shield(self._exporting)

    def _export_audit(self, entry: dict):
        """Queue an audit entry for extensions, if there may be any; one delivery at a time, never blocking the call."""
        if self.extensions is None:
            return
        self._audit_queue.append(spec_entry(entry))
        if len(self._audit_queue) > AUDIT_KEEP:
            del self._audit_queue[0]
            self._audit_dropped += 1
        self._send_queued()

    def _send_queued(self):
        if not _alive(self._exporting):
            with caused_by(NOTHING):
                self._exporting = asyncio.get_running_loop().create_task(self._send_audit())

    async def _send_audit(self):
        try:
            while self._audit_queue:
                entries = self._audit_queue[:AUDIT_BATCH]
                del self._audit_queue[:AUDIT_BATCH]
                dropped, self._audit_dropped = self._audit_dropped, 0
                try:
                    deliveries = await self.extensions.emit("audit.written", {"entries": entries, "dropped": dropped},
                                                            user=self.extensions_user)
                except Exception:
                    deliveries = []
                listener = getattr(self, "_on_extensions", None)
                if listener:
                    listener("audit.written", [{**d, "entries": len(entries)} for d in deliveries])
        finally:
            self._exporting = None

    def _start_clock(self):
        if self.schedule and not _alive(self._clock):
            async def every_minute():
                while True:
                    await asyncio.sleep(60)
                    try:
                        await self.tick()
                    except Exception:
                        pass
            with caused_by(NOTHING):
                self._clock = asyncio.get_running_loop().create_task(every_minute())

    def _uninstall(self, feature: "Feature"):
        """Stop a feature at once and take it out of the store. Returns the task doing that, or None."""
        if feature not in self._features and feature not in self._unfinished:
            return None
        self._unload(feature)

        async def remove():
            await self._remove(feature, time.perf_counter())

        try:
            task = asyncio.get_running_loop().create_task(remove())
            task.add_done_callback(lambda t: t.cancelled() or t.exception())
            return task
        except RuntimeError:
            pass

        async def remove_and_flush():
            await remove()
            await self.flush()

        try:
            asyncio.run(remove_and_flush())
        except GraftError:
            pass
        return None

    async def _index(self) -> dict:
        """The next install's number, and every user who has had a feature."""
        return _read_index(await self._saved.get(INSTALLS_KEY))

    async def _new_id(self, user, take=True) -> str:
        """An id no install has had, for one of this user's. With take=False, only see to it that the user is listed."""
        id = None

        def change(raw):
            nonlocal id
            index = _read_index(raw)
            if not take and user in index["users"]:
                return None
            id = f"f{index['next']}"
            users = index["users"]
            return to_json({"next": index["next"] + 1, "users": users if user in users else [*users, user]})

        await self._saved.update(INSTALLS_KEY, change)
        return id

    async def _installs_of(self, users, gone=False) -> list[dict]:
        """The saved installs of some users. With `gone`, also those whose uninstall isn't finished."""
        return [r for user in users for r in _read_installs(await self._saved.get(_installs_key(user)), user)
                if gone or not r.get("gone")]

    async def _update_installs(self, user, change):
        """Read a user's saved installs, let `change` return the new list (or None to keep it), and save it."""
        def text(raw):
            changed = change(_read_installs(raw, user))
            return None if changed is None else to_json(changed)

        await self._saved.update(_installs_key(user), text)

    async def _update_requests(self, change):
        """Read the saved install requests, let `change` return the new ones (or None to keep them), and save them."""
        await self._update_list(REQUESTS_KEY, "requests", "install requests", change)

    async def _update_list(self, key, name, what, change):
        """Change a saved {"next": n, name: [...]}, where `next` numbers the next entry."""
        def text(raw):
            changed = change(_read(raw, {"next": 1, name: []}, lambda v: isinstance(v[name], list)
                                   and isinstance(v["next"], int), what, key))
            return None if changed is None else to_json(changed)

        await self._saved.update(key, text)

    def _unload(self, feature: "Feature"):
        """Stop a feature here, and leave the store alone."""
        feature.sandbox.dispose()
        if feature in self._features:
            self._features.remove(feature)
        for event in TIME_EVENTS:
            self._last_fired.pop(f"{feature.id}|{event}", None)

    # ── the call path ───────────────────────────────────────────────────────

    async def _call_as(self, user: str, capability: str, value):
        """For developer mode: call one of the host's capabilities as the user would in the app itself, with no
        feature, grant or approval. Its input is checked, and errors read as a feature would see them."""
        cap = self.capabilities.get(capability) if _NAME.fullmatch(capability) else None
        if cap is None:
            names = ", ".join(self.capabilities) or "none"
            raise GraftError(f'{self.name} has no capability "{_clip(capability, 100)}". Its capabilities: {names}')
        value = _parse(capability, to_json({} if value is None else value))
        try:
            value = self._checked(capability, value)
            who = Who(user=user, feature=None, feature_id=None)
            return json.loads(_result_json(await maybe_await(cap["run"](value, who))))
        except Exception as error:
            if _for_features(error):
                raise GraftError(_clip(str(error), 500)) from None
            raise GraftError(f'{self.name} had an internal error in "{capability}"') from None

    async def _zone_of(self, user: str) -> str | None:
        """The user's checked time zone, or None for the host's own. Never raises."""
        if not callable(self.time_zone):
            return self.time_zone
        zone = await _answered(self.time_zone, user)
        return zone if zone is not None and not zone_problem(zone) else None

    async def _allowed(self, user: str, scope: str) -> bool:
        """Policy fails closed: only a literal True allows, and it must answer within 2 s."""
        return await _answered(self.can_grant, user, scope) is True

    def _checked(self, capability: str, value):
        """The input as `run` gets it, or a refusal that says what's wrong with it."""
        problem, checked = self._inputs[capability][1](value)
        if problem:
            raise Refusal(f"{capability}: {problem}")
        return checked

    async def _call(self, feature: "Feature", capability: str, raw: str, refusal: str | None, command=None) -> str:
        started = time.perf_counter()
        entry = {"at": iso_utc(self.now()), "user": feature.user, "feature": feature.name, "feature_id": feature.id,
                 "feature_hash": feature.hash, "surface_version": feature.surface_version,
                 "capability": _clip(capability, 100), "ok": False, "ms": 0}
        try:
            if refusal:
                raise Refusal(refusal)
            if _NAME.fullmatch(capability) and capability in self.builtins:
                text = _result_json(await self._builtin(feature, capability, _parse(capability, raw), entry))
                entry["ok"] = True
                return text
            cap = self.capabilities.get(capability) if _NAME.fullmatch(capability) else None
            if cap is None:
                raise Refusal(f'{self.name} has no capability "{_clip(capability, 100)}"')
            if capability not in feature.needs:
                raise Refusal(f'Add "{capability}" to this feature\'s needs to use it')
            if cap.get("deprecated"):
                entry["deprecated"] = True
            scope = _scope_of(capability, cap)
            if scope not in feature.grant:
                raise Refusal(f'"{capability}" requires the "{scope}" scope, which wasn\'t granted')
            beyond = _beyond_key(cause_now(), scope)
            if beyond:
                raise Refusal(f'"{capability}" {beyond}')
            if not await self._allowed(feature.user, scope):
                raise Refusal(f'The user is no longer allowed to use "{scope}"')
            value = _parse(capability, raw)
            checked = self._checked(capability, value)
            if _effect_of(cap) in self.approval_effects:
                await self._approval(feature, capability, cap, value, checked, entry, command)
            who = Who(user=feature.user, feature=feature.name, feature_id=feature.id)
            text = _result_json(await maybe_await(cap["run"](checked, who)))
            entry["ok"] = True
            return text
        except asyncio.CancelledError:
            entry["error"] = "cancelled: the feature stopped"
            raise
        except Exception as error:
            shareable = _for_features(error)
            if not shareable:
                entry["internal"] = True
            detail = str(error) if shareable else "".join(traceback.format_exception(error)).strip()
            entry["error"] = _clip(detail, 2000)
            if shareable:
                raise Refusal(_clip(str(error), 500)) from None
            raise Refusal(f'{self.name} had an internal error in "{_clip(capability, 100)}"') from None
        finally:
            entry["ms"] = round((time.perf_counter() - started) * 1000)
            self._record(entry)

    def _record(self, entry: dict):
        """Keep an audit entry, hand it to the host's audit callback, and queue it for extensions."""
        self.audit_log.append(entry)
        if len(self.audit_log) > AUDIT_KEEP:
            del self.audit_log[0]
        if self.on_audit:
            async def rest(answer):
                try:
                    await answer
                except Exception:
                    pass

            try:
                answer = self.on_audit(entry)
                if isawaitable(answer):
                    task = asyncio.get_running_loop().create_task(rest(answer))
                    self._auditing.add(task)
                    task.add_done_callback(self._auditing.discard)
            except Exception:
                pass
        self._export_audit(entry)

    def _audit_install(self, action, started, *, user, name, id, hash, version, origin, grant, outcome, checks=None,
                       error=None):
        """Installs, installs an extension refused, uninstalls and forget() are audit entries too: graft.install,
        graft.uninstall and graft.forget."""
        entry = {"at": iso_utc(self.now()), "user": user, "feature": name, "feature_id": id, "feature_hash": hash,
                 "surface_version": version, "capability": f"graft.{action}", "ok": outcome != "refused",
                 "ms": round((time.perf_counter() - started) * 1000), "outcome": outcome, "origin": origin,
                 "grant": grant}
        if checks is not None:
            entry["checks"] = [{"feature": d["feature"], "ok": d["ok"], **({"veto": d["veto"]} if "veto" in d else {}),
                                **({"error": d["error"]} if "error" in d else {})} for d in checks]
        if error:
            entry["error"] = error
        self._record(entry)

    async def _builtin(self, feature: "Feature", name: str, value, entry: dict):
        problem = check_shape(value, BUILTIN_CAPABILITIES[name]["input"])
        if problem:
            raise Refusal(f"{name}: {problem}")
        if name == "time.now":
            return time_now(self.now(), await self._zone_of(feature.user))
        if name.startswith("storage."):
            result = await self._storage(feature.storage_key, name, value)
            if name in ("storage.set", "storage.delete") and await self._too_late(feature):
                raise Refusal(f"{name}: this feature was uninstalled, and what it saved is deleted")
            return result
        prepared = prepare_fetch(value, self.limits["ms"] / 1000)
        host = prepared.host
        entry["detail"] = f"{prepared.request.method} {host}"
        pattern = next((p for p in feature.network if host_matches(host, p) and f"net:{p}" in feature.grant), None)
        if pattern is None or not any(host_matches(host, p) for p in self.network):
            allows = f" ({self.name} allows: {', '.join(self.network)})" if self.network else ""
            raise Refusal(f'net.fetch: {host} isn\'t allowed for this feature. Add it to network and grant "net:{host}"{allows}')
        beyond = _beyond_key(cause_now(), f"net:{pattern}")
        if beyond:
            raise Refusal(f"net.fetch: {host} {beyond}")
        if not await self._allowed(feature.user, f"net:{pattern}"):
            raise Refusal(f'The user is no longer allowed to use "net:{pattern}"')
        secret = None if value.get("secret") is None else await self._attach_secret(feature, value["secret"], prepared, entry)
        async with feature.net_slots, self._net_slots:
            response = await run_fetch(self.fetch_impl, prepared)
        return redact(response, secret) if secret else response

    async def _attach_secret(self, feature: "Feature", name: str, prepared, entry: dict) -> str:
        """Add a user's secret to a request, after every check; returns the value so the response can be scrubbed of it."""
        entry["detail"] += f" with secret {_clip(name, 100)}"
        spec = self.secret_specs.get(name) if _NAME.fullmatch(name) else None
        if spec is None or name not in feature.secrets or f"secret:{name}" not in feature.grant:
            raise Refusal(f'net.fetch: this feature can\'t use the secret "{_clip(name, 100)}". '
                          f'Add it to secrets and grant "secret:{_clip(name, 100)}"')
        if prepared.host != spec["domain"]:
            raise Refusal(f'net.fetch: the "{name}" secret only goes to {spec["domain"]}, not {prepared.host}')
        beyond = _beyond_key(cause_now(), f"secret:{name}")
        if beyond:
            raise Refusal(f'net.fetch: the "{name}" secret {beyond}')
        if not await self._allowed(feature.user, f"secret:{name}"):
            raise Refusal(f'The user is no longer allowed to use "secret:{name}"')
        headers = prepared.request.headers
        theirs = next((h for h in headers if h.lower() == spec["header"].lower()), None)
        if theirs:
            raise Refusal(f'net.fetch: don\'t set the "{theirs}" header yourself; the "{name}" secret sets it')
        value = await self._secret_value(feature.user, name)
        if not value:
            raise Refusal(f'net.fetch: the user hasn\'t stored the "{name}" secret. Ask them to add it in {self.name}')
        headers[spec["header"]] = spec["prefix"] + value
        return value


class Feature:
    def __init__(self, *, surface, sandbox, user, grant, shape, name, source, storage_key, id, hash, origin,
                 installed_at=None, surface_version=None):
        self._source = source
        self.hash = hash  # "sha256:<hex>" of the source: which code this is
        self.origin = origin  # where the code came from, as the host recorded it at install, or None
        # The surface version it was installed for, or moved to by restore() because it still fits.
        self.surface_version = surface_version
        self.surface = surface
        self.sandbox = sandbox
        self.storage_key = storage_key
        self.net_slots = asyncio.Semaphore(NET_PER_FEATURE)
        self.id = id
        self.user = user
        self.grant = grant
        self.name = _name_of(shape, name)
        self.needs = shape["needs"]
        self.commands = [c["name"] for c in shape["commands"]]
        self._command_specs = {
            c["name"]: {"does": None if c.get("does") is None else _clip(c["does"], 500), "input": c.get("input")}
            for c in shape["commands"]
        }
        self.on = shape["on"]
        self.network = shape["network"]
        self.secrets = shape["secrets"]
        self.logs: list[dict] = []
        self.stats = {"installed_at": installed_at or _now_iso(), "runs": 0, "failures": 0, "last_run_at": None,
                      "by_entry": {}}

    async def run(self, command: str, input=None):
        """Run one of this feature's commands. If the command declared an input shape,
        `input` must fit it, or the run is refused before the feature sees it."""
        if command not in self.commands:
            raise GraftError(f'{self.name} has no command "{command}". It has: {", ".join(self.commands) or "none"}')
        value = {} if input is None else input
        shape = self._command_specs[command]["input"]
        problem = shape is not None and command_input_problem(command, value, shape)
        if problem:
            raise GraftError(problem)
        return await self._invoke("command", command, value)

    async def _invoke(self, kind, name, payload, cause: Cause | None = None):
        cause = cause or cause_now()
        key = f"{kind}:{name}"
        self.stats["runs"] += 1
        self.stats["last_run_at"] = _now_iso()
        self.stats["by_entry"][key] = self.stats["by_entry"].get(key, 0) + 1
        try:
            return await self.sandbox.invoke(kind, name, payload, cause, lambda: self.surface._still_installed(self))
        except Exception as error:
            self.stats["failures"] += 1
            if isinstance(error, HostError):
                raise
            raise GraftError(str(error)) from None

    def give_back(self, *, why: str | None = None, request: str | None = None) -> str:
        """Package this feature as a proposal for the app's maintainers: what it does, what it
        touches, how it was actually used, and its code."""
        s = self.surface
        calls: dict[str, list[int]] = {}
        for e in s.audit_log:
            if e["feature_id"] != self.id:
                continue
            secret = re.search(r" with secret (\S+)$", e.get("detail") or "")
            for key in (e["capability"], secret and f"secret {secret.group(1)}"):
                if not key:
                    continue
                row = calls.setdefault(key, [0, 0])
                row[0] += 1
                if not e["ok"]:
                    row[1] += 1

        def scope_of(n):
            return (s.capabilities.get(n) or {}).get("scope") or n

        def count(n, i):
            return calls.get(n, [0, 0])[i]

        touches = "\n".join(
            [f"| `{n}` | `{scope_of(n)}` | {count(n, 0)} | {count(n, 1)} |" for n in self.needs]
            + [f"| `net.fetch` → {d} | `net:{d}` | {count('net.fetch', 0)} | {count('net.fetch', 1)} |" for d in self.network]
            + [f"| `net.fetch` with secret `{n}` | `secret:{n}` | {count(f'secret {n}', 0)} | {count(f'secret {n}', 1)} |"
               for n in self.secrets]
        )
        entries = ", ".join(f"{k.replace(':', ' ', 1)} ×{n}" for k, n in self.stats["by_entry"].items()) or "none yet"
        st = self.stats

        def takes(shape):
            return f" {render_shape(shape)}" if shape else ""

        commands = ", ".join(f'"{c}"{takes(self._command_specs[c]["input"])}' for c in self.commands) or "none"
        reacts = ", ".join(f"`{e}`" for e in self.on) or "nothing"
        why_text = f"\n**Why:** {why}\n" if why else ""
        request_text = f"\n**Original request:** {request}\n" if request else ""
        return f"""# Feature proposal: {self.name}

> Built on {s.name} (surface {s.version}, {SPEC}) and given back by its author.
> Maintainers: integrate it, take inspiration from it, or close it. It runs sandboxed today and needs nothing from you.
{why_text}{request_text}
## What it does

- **Commands:** {commands}
- **Reacts to:** {reacts}

## What it touches

| Capability | Scope | Calls | Failures |
| --- | --- | --- | --- |
{touches or "| — | — | — | — |"}

## Real use

- Code `{self.hash}`{f", from {self.origin}" if self.origin else ""}
- Installed {st["installed_at"]}, last run {st["last_run_at"] or "never"}
- {st["runs"]} run{"" if st["runs"] == 1 else "s"}, {st["failures"]} failed: {entries}

## Code

```js
{self._source.strip()}
```
"""

    def uninstall(self):
        """Stop this feature and forget it, here and in the store. Inside an event loop, returns
        the task updating the store: await it to be sure it's gone before a restart."""
        return self.surface._uninstall(self)


# ── helpers ─────────────────────────────────────────────────────────────────

# Where the host's own lists are kept in the store: the index of installs, each user's installs, requests, approvals.
# Feature storage keys are longer arrays.
INSTALLS_KEY = to_json(["installs"])
REQUESTS_KEY = to_json(["requests"])
APPROVALS_KEY = to_json(["approvals"])


def _installs_key(user) -> str:
    return to_json(["installs", user])


def _storage_key(record: dict) -> str | None:
    """Where a saved install's own data is, or None if its record doesn't say."""
    user, name, source = record.get("user"), record.get("name"), record.get("source")
    if name:
        return to_json([user, "name", name])
    return to_json([user, "source", hashlib.sha256(source.encode("utf-8")).hexdigest()]) if isinstance(source, str) else None


def _read(raw, empty, valid, what, key):
    """Read one of the host's own lists."""
    try:
        value = json.loads(raw) if raw else empty
        if valid(value):
            return value
    except (ValueError, KeyError, TypeError):
        pass
    raise HostError(f"the saved {what} (store key {key}) can't be read; fix or remove them")


def _read_index(raw) -> dict:
    return _read(raw, {"next": 1, "users": []}, lambda v: isinstance(v["next"], int) and isinstance(v["users"], list),
                 "installs' index", INSTALLS_KEY)


def _read_installs(raw, user) -> list[dict]:
    return _read(raw, [], lambda v: isinstance(v, list), f"installs of {user}", _installs_key(user))


def _waiting_request(requests: list[dict], id, user: str | None) -> dict:
    """The waiting request with this id, if it's this user's (or any user's, if none is given). Raises naming the fix."""
    for r in requests:
        if r["id"] == id and r["status"] == "waiting" and (user is None or r["user"] == user):
            return r
    raise GraftError(f'No install request "{_clip(str(id), 100)}" is waiting. It may have been answered, or replaced by '
                     "a newer one for the same feature. List them with install_requests(user)")


def _id_number(id) -> int:
    try:
        return int(str(id)[1:])
    except ValueError:
        return 0


_ANSWER = 'return nothing to go ahead, { change: { ... } } to change it, or { veto: "why" } to stop it'


def _hook_answer(answer, hook: dict, event: str) -> dict:
    """Read a before handler's answer: {}, {"change"}, or {"veto"}. Anything else raises an error naming the fix."""
    if answer is None:
        return {}
    keys = list(answer) if isinstance(answer, dict) else None
    if keys == ["veto"]:
        if not isinstance(answer["veto"], str) or not answer["veto"].strip():
            raise GraftError(f"{event}: a veto needs a reason, as a non-empty string")
        return {"veto": _clip(answer["veto"], 500)}
    if keys == ["change"]:
        if not hook["changes"]:
            raise GraftError(f'{event} can\'t change anything; return nothing, or {{ veto: "why" }}')
        bad = forbidden_key(answer["change"])
        if bad:
            raise GraftError(f'{event}: field name "{bad}" is not allowed')
        shape = {k: t if t.endswith("?") else f"{t}?" for k, t in hook["changes"].items()}
        problem = check_shape(answer["change"], shape)
        if problem:
            raise GraftError(f"{event}: {problem.replace('input must be', 'change must be')}")
        return {"change": answer["change"]}
    raise GraftError(f"{event} answered {_clip(to_json(answer), 100)}; {_ANSWER}")


def _parse(capability: str, raw: str):
    try:
        value, forbidden = parse_input(raw)
    except (ValueError, RecursionError):
        raise Refusal(f"{capability}: input must be JSON") from None
    if forbidden:
        raise Refusal(f'{capability}: field name "{forbidden}" is not allowed')
    return value


def _result_json(result) -> str:
    """A capability's result as JSON text. A result that isn't JSON (a set, an object,
    NaN) is the host's bug, so it's an internal error."""
    try:
        return to_json(result)
    except (TypeError, ValueError, RecursionError) as error:
        raise TypeError(f"result isn't JSON: {error}") from None


def _fired_key(id: str, event: str) -> str:
    """The last period one install fired an event for; _schedule_key's is the last for any install with that storage."""
    return to_json(["fired", id, event])


def _schedule_key(storage_key: str, event: str) -> str:
    return to_json(["schedule", *json.loads(storage_key), event])


def _check_deprecated(label: str, item: dict):
    note = item.get("deprecated")
    if note is not None and (not isinstance(note, str) or not note.strip()):
        raise GraftError(f'{label} deprecated should say what to use instead and when it goes, like '
                         '"Use transactions.create; this goes in 2.0"')


def _check_label(where: str, item: dict):
    label = item.get("label")
    if label is not None and (not isinstance(label, str) or not label.strip()):
        raise GraftError(f'{where} label should be a short sentence for the people who grant it, like "Add tags to '
                         'your bookmarks"')


def _label(item: dict) -> dict:
    return {"label": item["label"]} if item.get("label") else {}


async def _answered(fn, *args):
    """What a function of the host's returns, or None if it raises or takes over 2 seconds."""
    try:
        return await asyncio.wait_for(maybe_await(fn(*args)), POLICY_SECONDS)
    except Exception:
        return None


async def _explained(cap: dict, value, who: Who) -> str | None:
    """What an approval's input stands for, in the host's words, or None. It may hold names other people chose, so it's
    one plain line."""
    text = await _answered(cap["explain"], value, who) if cap.get("explain") else None
    return (_clip(plain(text[:10_000]), EXPLAINED) or None) if isinstance(text, str) else None


def _deprecation(item: dict) -> dict:
    return {"deprecated": item["deprecated"]} if item.get("deprecated") else {}


def _scope_of(name: str, cap: dict) -> str:
    return cap.get("scope") or name


def _effect_of(cap: dict) -> str:
    return cap.get("effect") or "write"


def _shown(approval: dict) -> dict:
    """An approval as the host sees it: a copy, without the internal fields."""
    public = {k: v for k, v in approval.items() if not k.startswith("_")}
    return json.loads(json.dumps({**public, "label": public.get("label") or public["does"],
                                  "explanation": public.get("explanation")}))


def _name_of(shape: dict, name=None) -> str:
    return _clip(name or shape.get("name") or "Untitled feature", 100)


def _for_features(error: Exception) -> bool:
    """Whether an error's message is meant for features: a refusal, a CapabilityError, or a bare Exception with a
    message of its own. One raised from another error isn't."""
    return isinstance(error, (Refusal, CapabilityError)) or (type(error) is Exception and error.__cause__ is None)


def _beyond_key(cause: Cause, scope: str) -> str | None:
    """Why a run may not use `scope`, if the agent that started it signed in with a key limited to other scopes."""
    if cause.scopes is None or scope in cause.scopes:
        return None
    return (f'requires the "{scope}" scope, which the key this agent signed in with doesn\'t have. The user can run it in '
            "the app, or give the agent a key with that scope")


def _clip(text, limit: int) -> str:
    text = str(text)
    return text[:limit] + "…" if len(text) > limit else text


def _now_iso(at: float | None = None) -> str:
    from ._builtins import iso_utc
    return iso_utc(datetime.now() if at is None else datetime.fromtimestamp(at))
