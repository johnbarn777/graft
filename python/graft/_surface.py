"""Surface (install, emit, tick, call checks, audit) and Feature (run, give_back, uninstall)."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import time
import traceback
from dataclasses import dataclass
from datetime import datetime, timedelta

from ._builtins import (
    BEFORE_PREFIX, BUILTIN_CAPABILITIES, NET_PER_FEATURE, NET_PER_SURFACE, RESERVED_CAPABILITY_PREFIXES, RESERVED_EVENT_PREFIX,
    TIME_EVENTS, Refusal, Storage, StoreAdapter, clock_of, default_fetch, host_matches, is_covered, iso_utc,
    is_host_pattern, maybe_await, prepare_fetch, redact, run_fetch, secret_spec, secret_value_problem, time_now, to_json,
    zone_problem,
)
from ._describe import render_guide
from ._extensions import AUDIT_BATCH, EXTENSION_OPTIONS, graft_definition, install_payload, spec_entry
from ._request import plain, render_live_request
from ._sandbox import Sandbox
from ._shape import (
    check_shape, command_input_problem, command_problem, forbidden_key, parse_input, render_shape, validate_shape,
)
from ._versions import breaking_part, unfit, uses_of, version_problem

SPEC = "graft/0.3"
DEFAULT_LIMITS = {"ms": 5000, "memory_mb": 32, "calls": 1000}
AUDIT_KEEP = 1000
LOGS_KEEP = 100
POLICY_SECONDS = 2.0
EFFECTS = ("read", "write", "destructive")
APPROVAL_HOURS = 24
APPROVALS_WAITING = 20
REQUESTS_KEEP = 20
REQUESTS_SIZE = 2 * 1024 * 1024
_NAME = re.compile(r"^[a-zA-Z]\w*(\.[a-zA-Z]\w*)*$", re.ASCII)


class GraftError(Exception):
    """Something a host should show or log: a refused install, a failed run, a misconfigured surface.
    The message says what to do next."""


class HostError(GraftError):
    """An error about the host's own store or files, which agents are never shown."""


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
                                             # "deprecated": "Use ... instead" on a capability, event or hook:
                                             # it still works, and GRAFT.md and the audit log say so
        events={"note.saved": "A note was saved. Payload: { id }"},
        before={"note.delete": {"means": "...", "scope": "notes:write", "changes": {...}}},
                                             # actions features may stop or change first: call before() and
                                             # act only if not vetoed, with the payload it returns
        can_grant=lambda user, scope: True,  # company policy, checked at install and on every call; only True allows
        audit=lambda entry: ...,             # called for every capability call
        limits={"ms": 5000, "memory_mb": 32, "calls": 1000},  # per run of a command or event handler
        network=["api.example.com"],         # domains features may be granted; default none
        schedule=False,                      # run every.hour / every.day / every.month
        store=None,                          # where feature storage and the list of installs live; a dict
                                             # works; default in memory. Call restore() at startup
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
                                             # None to refuse. Asked on every request; without it, nothing is served
    )

    A capability's `run(input, who)` may be sync or async and must return JSON-safe data.
    """
    return Surface(**spec)


class Surface:
    def __init__(self, *, name, about="", version="0.1.0", capabilities=None, events=None, can_grant=None,
                 audit=None, limits=None, network=None, schedule=False, store=None, fetch=None, now=None,
                 secrets=None, secret_store=None, before=None, time_zone=None, approve=("destructive",), dev_mode=None,
                 extensions=None, authenticate=None):
        if dev_mode is not None and not callable(dev_mode):
            raise GraftError('dev_mode should be a function that returns {"surface": ..., "user": ...}: a new surface '
                             "over sample data, and the sample user")
        self.dev_mode = dev_mode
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
            if cap.get("effect") is not None and cap["effect"] not in EFFECTS:
                raise GraftError(f'Capability "{key}" effect should be "read", "write" or "destructive"')
            _check_deprecated(f'Capability "{key}"', cap)
            try:
                validate_shape(cap.get("input") or {}, f'Capability "{key}"')
            except ValueError as error:
                raise GraftError(str(error)) from None
        if isinstance(approve, str) or not all(isinstance(e, str) and e in EFFECTS for e in approve):
            raise GraftError('approve should list the effects that need the user\'s approval, from "read", "write" '
                             'and "destructive", like ["destructive"]')
        self.approval_effects = list(dict.fromkeys(approve))
        self._approvals: dict[str, dict] = {}
        self._next_approval = 1
        self._kept: dict[str, dict] = {}
        self._event_notes = {}
        for event, means in list(events.items()):
            if event.startswith(RESERVED_EVENT_PREFIX):
                raise GraftError(f'"{RESERVED_EVENT_PREFIX}" events are built in; rename event "{event}"')
            if event.startswith(BEFORE_PREFIX):
                raise GraftError(f'"{BEFORE_PREFIX}" names are for hooks; declare "{event[len(BEFORE_PREFIX):]}" in before, not events')
            if isinstance(means, dict):
                if not isinstance(means.get("means"), str) or not means["means"]:
                    raise GraftError(f'Event "{event}" needs a "means" sentence: what happened, and its payload')
                _check_deprecated(f'Event "{event}"', means)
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
            if hook.get("changes") is not None:
                try:
                    validate_shape(hook["changes"], f'Before hook "{key}" changes')
                except ValueError as error:
                    raise GraftError(str(error)) from None
            self.hooks[key] = {"means": hook["means"], "scope": hook.get("scope") or f"{BEFORE_PREFIX}{key}",
                               "changes": dict(hook["changes"]) if hook.get("changes") else None,
                               **_deprecation(hook)}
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
        self._store = StoreAdapter({} if store is None else store)
        self._secret_store = StoreAdapter({} if secret_store is None else secret_store)
        self._storage = Storage(self._store)
        self._features: list[Feature] = []
        self._next_id = 1
        self._installs_lock = None
        self._installs_loop = None
        self._net_slots = asyncio.Semaphore(NET_PER_SURFACE)
        self._last_fired: dict[str, str] = {}
        self._clock: asyncio.Task | None = None
        self._audit_queue: list[dict] = []
        self._audit_dropped = 0
        self._exporting: asyncio.Task | None = None
        # Graft's own surface on this app, where extensions are installed, or None.
        self.extensions = None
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
                {"name": k, "does": c["does"], "scope": _scope_of(k, c), "input": c.get("input") or {},
                 "effect": _effect_of(c), "approval": _effect_of(c) in self.approval_effects,
                 **_deprecation(c)}
                for k, c in self.capabilities.items()
            ],
            "events": [{"name": k, "means": v, **_deprecation({"deprecated": self._event_notes.get(k)})}
                       for k, v in self.all_events.items()],
            "before": [{"name": k, "means": h["means"], "scope": h["scope"], "changes": h["changes"], **_deprecation(h)}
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

    def approvals(self, user: str | None = None) -> list[dict]:
        """Calls waiting for a person's answer, and answers not yet used, oldest first. Show the user
        each one (`does` and `input` say what it will do), then call approve(id) or deny(id). An
        approval lasts 24 hours. Pass a user for only theirs."""
        self._drop_expired_approvals()
        return [_shown(a) for a in self._approvals.values() if user is None or a["user"] == user]

    def approve(self, id: str, *, user: str | None = None) -> dict:
        """Let one waiting call go ahead: the next identical call from that feature runs, once. Pass `user`,
        the person answering, when the id comes from a request of theirs: only their own calls can be answered."""
        return self._answer(id, "approved", user)

    def deny(self, id: str, *, user: str | None = None) -> dict:
        """Refuse one waiting call: the feature's identical calls fail with "said no" until it expires.
        Takes `user` as approve does."""
        return self._answer(id, "denied", user)

    def _answer(self, id, status, user):
        self._drop_expired_approvals()
        approval = self._approvals.get(id)
        if approval is None or (user is not None and approval["user"] != user):
            raise GraftError(f'No approval "{_clip(id, 100)}" is waiting. It may have expired (approvals last 24 hours) '
                             "or been used. List them with approvals(user)")
        approval["status"] = status
        return _shown(approval)

    def _drop_expired_approvals(self):
        now = self.now().timestamp()
        for id in [id for id, a in self._approvals.items() if a["_expires"] <= now]:
            del self._approvals[id]

    def _approval(self, feature, capability, cap, value, entry):
        """Use an approval for this exact call, or ask for one. Raises while there is no yes."""
        self._drop_expired_approvals()
        key = to_json([feature.id, capability, json.dumps(value, sort_keys=True, ensure_ascii=False,
                                                          separators=(",", ":"))])
        found = next((a for a in self._approvals.values() if a["_key"] == key), None)
        if found:
            entry["approval"] = found["id"]
        if found and found["status"] == "approved":
            del self._approvals[found["id"]]
            return
        if found and found["status"] == "denied":
            raise Refusal(f'The user said no to "{capability}" with this input (approval {found["id"]}), so it '
                          "didn't run. Don't try it again; tell the user, and ask what they want instead")
        if not found:
            waiting = sum(1 for a in self._approvals.values() if a["user"] == feature.user and a["status"] == "waiting")
            if waiting >= APPROVALS_WAITING:
                raise Refusal(f'"{capability}" needs the user\'s approval, and {APPROVALS_WAITING} calls are already '
                              "waiting for it. Ask them to approve or deny those first")
            now = self.now()
            id = f"a{self._next_approval}"
            self._next_approval += 1
            self._approvals[id] = {
                "id": id, "user": feature.user, "feature": feature.name, "feature_id": feature.id,
                "feature_hash": feature.hash, "capability": capability, "does": cap["does"], "input": value,
                "status": "waiting", "at": iso_utc(now), "expires_at": iso_utc(now + timedelta(hours=APPROVAL_HOURS)),
                "_key": key, "_expires": (now + timedelta(hours=APPROVAL_HOURS)).timestamp(),
            }
            entry["approval"] = id
        raise Refusal(f'"{capability}" is waiting for approval ({entry["approval"]}): it needs the user\'s yes '
                      f"each time, so it didn't run. {self.name} has asked them. Stop here; once they approve, run the "
                      "same command with the same input again")

    # ── install requests ────────────────────────────────────────────────────

    async def install_requests(self, user: str | None = None) -> list[dict]:
        """Installs that agents asked for through `serve`, oldest first, waiting or denied. Show the user each
        one's `markdown`: why, every scope and what it allows, and what it `replaces`. Then call
        approve_install(id) or deny_install(id). Pass a user for only theirs."""
        saved, records = [], []
        await self._update_requests(lambda all: saved.extend(all["requests"]))
        await self._update_installs(lambda all: records.extend(all))
        shown = []
        for r in saved:
            if user is not None and r["user"] != user:
                continue
            replaces = [{"id": i["id"], "hash": i["hash"], "grant": i["grant"]} for i in records
                        if i["user"] == r["user"] and i["name"] == r["name"]]
            shown.append({**r, "replaces": replaces, "markdown": render_live_request(self.contract, r, replaces)})
        return shown

    async def approve_install(self, id: str, *, user: str | None = None) -> "Feature":
        """Say yes to one install request: install exactly the code and scopes it showed, for the user it's for,
        then uninstall their older version of the same name, whose saved data it keeps. If it can't install, it
        stays waiting. Pass `user`, the person answering, when the id comes from a request of theirs: only their
        own can be answered."""
        request = await self._take_request(id, user)
        try:
            feature = await self._install(request["source"], user=request["user"], grant=request["grant"],
                                          name=request["name"], origin=f"install request {id}", tried=request["tried"])
        except BaseException as error:
            await self._update_requests(lambda all: {**all, "requests": [*all["requests"], request]})
            if isinstance(error, Exception):
                error.args = (plain(str(error)),)
            raise
        older = []
        await self._update_installs(lambda records: older.extend(
            r["id"] for r in records
            if r["user"] == request["user"] and r["name"] == request["name"] and r["id"] != feature.id))
        for old in older:
            await self.uninstall(old)
        return feature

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
            taken.append(_waiting_request(all["requests"], id, user))
            return {**all, "requests": [r for r in all["requests"] if r is not taken[0]]}

        await self._update_requests(take)
        return taken[0]

    async def _request_install(self, user: str, made: dict) -> dict:
        """For serve: keep a request for the user to answer. An id is never used for anything but what it first
        showed."""
        request = made["request"]
        for scope in request["grant"]:
            if not await self._allowed(user, scope):
                raise GraftError(f'{user} isn\'t allowed to grant "{scope}" on {self.name}, so nothing was requested. '
                                 f'Write it without what needs "{scope}"')
        asked = []
        same_if = ("name", "hash", "why", "grant", "tried")

        def keep(all):
            theirs = [r for r in all["requests"] if r["user"] == user]
            same = next((r for r in theirs if r["status"] == "waiting"
                         and [r[k] for k in same_if] == [request[k] for k in same_if]), None)
            if same:
                asked.append(same["id"])
                return None
            others = [r for r in theirs if r["name"] != request["name"]]
            if sum(1 for r in others if r["status"] == "waiting") >= REQUESTS_KEEP:
                raise GraftError(f"{user} already has {REQUESTS_KEEP} install requests waiting. Ask them to answer "
                                 "those first")
            dropped = {r["id"] for r in theirs if r["name"] == request["name"]}
            asked.append(f"r{all['next']}")
            kept = {"id": asked[0], "user": user, "status": "waiting", "at": iso_utc(self.now()), **request,
                    "source": made["source"]}
            denied = [r for r in others if r["status"] == "denied"]
            total = sum(len(to_json(r)) for r in [kept, *others])
            while denied and (len(denied) >= REQUESTS_KEEP or total > REQUESTS_SIZE):
                oldest = denied.pop(0)
                dropped.add(oldest["id"])
                total -= len(to_json(oldest))
            if total > REQUESTS_SIZE:
                raise GraftError(f"{user}'s waiting install requests would hold too much code. Send a smaller feature, "
                                 "or ask them to answer those waiting first")
            return {"next": all["next"] + 1,
                    "requests": [*(r for r in all["requests"] if r["id"] not in dropped), kept]}

        await self._update_requests(keep)
        return next(r for r in await self.install_requests(user) if r["id"] == asked[0])

    async def _history(self, user: str) -> list[dict]:
        """For serve: what graft migrate reads about a user's features: each one's hash, version and the steps it
        was tried with."""
        records = []
        await self._update_installs(lambda all: records.extend(r for r in all if r["user"] == user))
        return [{"hash": r.get("hash"), "surfaceVersion": r.get("surfaceVersion"), "tried": r.get("tried")}
                for r in [*records, *await self.install_requests(user)]]

    def _kept_for(self, user: str) -> list[dict]:
        """For serve: a user's features that restore() kept without running, and why."""
        return [k for k in self._kept.values() if k["user"] == user]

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
                await self._secret_store.delete(key)
            else:
                await self._secret_store.set(key, "")
            return
        problem = secret_value_problem(value)
        if problem:
            raise GraftError(f'The "{name}" secret wasn\'t stored: {problem}')
        await self._secret_store.set(key, value)

    async def secrets(self, user: str) -> list[dict]:
        """This surface's secrets and whether a user has stored each one, for your settings screen. Never the values."""
        return [{"name": k, "does": s["does"], "domain": s["domain"], "stored": bool(await self._secret_value(user, k))}
                for k, s in self.secret_specs.items()]

    async def _secret_value(self, user: str, name: str) -> str | None:
        value = await self._secret_store.get(to_json([user, name]))
        return value if isinstance(value, str) and value else None

    # ── install ─────────────────────────────────────────────────────────────

    async def restore(self) -> list[dict]:
        """Run again every feature installed before the host restarted, with the same id, code and
        grants. Call it once at startup, after creating the surface. Each one goes through install's
        checks again, the policy included: one that fails is kept and tried again at the next
        restore, until you uninstall(id) it. After a breaking surface version, so is one that no
        longer fits: its error says what changed and to run `graft migrate`. One that still fits
        moves to the new version.

        Returns [{"id", "name", "user", "ok", "error"?}]."""
        records = []
        await self._update_installs(lambda saved: records.extend(saved))
        results = []
        for record in records:
            if any(f.id == record.get("id") for f in self._features):
                continue
            try:
                source = record.get("source")
                digest = hashlib.sha256(source.encode("utf-8")).hexdigest() if isinstance(source, str) else None
                if f"sha256:{digest}" != record.get("hash"):
                    raise GraftError("Its saved code doesn't match its hash, so it wasn't run. Install it again from its origin")
                f = await self._install(source, user=record["user"], grant=record.get("grant") or [],
                                        name=record.get("name"), origin=record.get("origin"),
                                        limits=record.get("limits"), record=record)
                self._kept.pop(record["id"], None)
                results.append({"id": record["id"], "name": f.name, "user": record["user"], "ok": True})
            except Exception as error:
                self._kept[record.get("id")] = {
                    "id": record.get("id"), "name": record.get("name"), "user": record.get("user"),
                    "error": f"{self.name} couldn't save it, so it isn't running. It's tried again when {self.name} "
                             "restarts" if isinstance(error, HostError) else str(error)}
                results.append({"id": record.get("id"), "name": record.get("name"), "user": record.get("user"),
                                "ok": False, "error": str(error)})
        return results

    async def uninstall(self, id: str) -> None:
        """Uninstall a feature by id, whether it's running or was kept by restore(). Returns once
        it's gone from the store, so it won't come back after a restart."""
        started = time.perf_counter()
        feature = next((f for f in self._features if f.id == id), None)
        if feature:
            feature.sandbox.dispose()
            self._unload(feature)
        gone = []

        def drop(records):
            gone.extend(r for r in records if r.get("id") == id)
            return [r for r in records if r.get("id") != id] if gone else None

        await self._update_installs(drop)
        self._kept.pop(id, None)
        if not feature and gone and not gone[0].get("name") and isinstance(gone[0].get("source"), str) \
                and self._store.can_delete:
            digest = hashlib.sha256(gone[0]["source"].encode("utf-8")).hexdigest()
            await self._store.delete(to_json([gone[0]["user"], "source", digest]))
        if feature:
            self._audit_uninstall(feature, started)
        elif gone:
            r = gone[0]
            self._audit_install("uninstall", started, user=r.get("user"), name=r.get("name"), id=id,
                                hash=r.get("hash"), version=r.get("surfaceVersion"), origin=r.get("origin"),
                                grant=sorted(r.get("grant") or []), outcome="uninstalled")

    async def install(self, source: str, *, user: str, grant=(), name: str | None = None, origin: str | None = None,
                      limits=None) -> "Feature":
        """Install a feature for one user. `grant=["*"]` means every scope this surface has,
        each still subject to `can_grant`; other entries next to it are kept, so
        `["*", "net:api.example.com"]` adds that domain. Network access and secrets are never included in "*":
        grant each domain as "net:<domain>" and each secret as "secret:<name>". Pass a stable `name` so the feature's storage survives updates;
        without one, storage is tied to this exact source code. Pass `origin` to record where the code
        came from (a URL, a Git commit); the feature's `hash` ("sha256:<hex>" of the source) is
        recorded either way, and in every audit entry."""
        return await self._install(source, user=user, grant=grant, name=name, origin=origin, limits=limits)

    async def _install(self, source, *, user, grant=(), name=None, origin=None, limits=None, record=None,
                       tried=None):
        started = time.perf_counter()
        if not user:
            raise GraftError('install() needs the user the feature acts for: install(source, user="ana")')
        if not isinstance(source, str):
            raise GraftError("install() needs the feature's source code as a string")
        if origin is not None and (not isinstance(origin, str) or not origin):
            raise GraftError("origin should say where the code came from, as a string, like "
                             '"https://github.com/ana/budget-tools/blob/3f2c1e0/alerts.js"')
        grant = list(grant or [])
        granted = dict.fromkeys([*self.scopes, *(g for g in grant if g != "*")] if "*" in grant else grant)
        for scope in granted:
            if not await self._allowed(user, scope):
                raise GraftError(f'{user} isn\'t allowed to grant "{scope}" on {self.name}')
        self._start_clock()

        holder: list[Feature] = []

        async def on_call(capability, raw, refusal):
            if not holder:
                raise Refusal("Call capabilities from commands or event handlers, not while the feature loads")
            return await self._call(holder[0], capability, raw, refusal)

        def on_log(level, text):
            if not holder:
                return
            logs = holder[0].logs
            logs.append({"at": _now_iso(), "level": level, "text": _clip(text, 1000)})
            if len(logs) > LOGS_KEEP:
                del logs[0]

        run_limits = {**self.limits, **(limits or {})}
        try:
            sandbox = Sandbox(
                source=source,
                filename=f"{name or 'feature'}.js",
                capability_names=[*self.capabilities, *self.builtins],
                limits=run_limits,
                on_call=on_call,
                on_log=on_log,
            )
        except Exception as error:
            raise GraftError(str(error)) from None

        shape = None
        installed_for = (record or {}).get("surfaceVersion")
        moved = record is not None and (not installed_for or breaking_part(installed_for) != breaking_part(self.version))
        try:
            shape = sandbox.describe()
            if moved and installed_for:
                gone = unfit(shape, record.get("uses") or {}, self.contract, granted)
                if gone:
                    raise GraftError(f"was installed for {self.name} {installed_for}, and {self.version} changed what "
                                     f"it uses: {'; '.join(gone)}. It's kept, but not running. Run graft migrate on "
                                     "its code for what an agent needs to update it, install the new version, and "
                                     f'remove this one with uninstall("{record["id"]}")')
            for need in shape["needs"]:
                cap = self.capabilities.get(need)
                if cap is None:
                    raise GraftError(f'needs "{_clip(need, 100)}", but {self.name} has no such capability. '
                                     f'Available: {", ".join(self.capabilities)}')
                scope = _scope_of(need, cap)
                if scope not in granted:
                    raise GraftError(f'needs "{need}", which requires the "{scope}" scope. '
                                     f'Grant it, or remove "{need}" from needs.')
            for event in shape["on"]:
                if event.startswith(BEFORE_PREFIX):
                    hook = self.hooks.get(event[len(BEFORE_PREFIX):])
                    if hook is None:
                        available = ", ".join(BEFORE_PREFIX + h for h in self.hooks) or "none"
                        raise GraftError(f'listens for "{_clip(event, 100)}", but {self.name} has no such before hook. '
                                         f"Available: {available}")
                    if hook["scope"] not in granted:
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
                if f"net:{pattern}" not in granted:
                    raise GraftError(f'wants network access to "{pattern}". Grant "net:{pattern}", or remove it from network.')
            for secret in shape["secrets"]:
                spec = self.secret_specs.get(secret) if isinstance(secret, str) else None
                if spec is None:
                    raise GraftError(f'uses the secret "{_clip(secret, 100)}", but {self.name} has no such secret. '
                                     f'Available: {", ".join(self.secret_specs) or "none"}')
                if f"secret:{secret}" not in granted:
                    raise GraftError(f'uses the "{secret}" secret. Grant "secret:{secret}", or remove it from secrets.')
                if not any(host_matches(spec["domain"], p) for p in shape["network"]):
                    raise GraftError(f'uses the "{secret}" secret, which only goes to {spec["domain"]}. '
                                     f'Add "{spec["domain"]}" to network.')
            for command in shape["commands"]:
                problem = command_problem(command)
                if problem:
                    raise GraftError(problem)
        except Exception as error:
            sandbox.dispose()
            label = name or (shape or {}).get("name") or "Feature"
            raise GraftError(f"{label} {error}") from None

        digest = hashlib.sha256(source.encode("utf-8")).hexdigest()
        storage_key = to_json([user, "name", name]) if name else to_json([user, "source", digest])
        hash = f"sha256:{digest}"
        kept = _clip(origin, 500) if origin else None
        checks = None
        if record is None and self.extensions is not None:
            label = _clip(name or shape.get("name") or "Untitled feature", 100)
            payload = install_payload(self, user=user, name=label, hash=hash, origin=kept, shape=shape,
                                      granted=granted, everything="*" in grant, source=source)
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
        if record is None:
            ids = []

            def add(records):
                highest = max([self._next_id - 1, *(_id_number(r.get("id")) for r in records)])
                ids.append(f"f{highest + 1}")
                self._next_id = highest + 2
                return [*records, {"id": ids[0], "user": user, "name": name, "origin": kept, "hash": hash,
                                   "grant": list(granted), "limits": limits, "source": source, "at": installed_at, **made,
                                   **({"tried": tried} if tried else {})}]

            try:
                await self._update_installs(add)
            except Exception as error:
                sandbox.dispose()
                label = name or shape.get("name") or "Feature"
                raise HostError(f"{label} couldn't be saved, so it wasn't installed: {error}") from None
            id = ids[0]
        else:
            id = record["id"]
            self._next_id = max(self._next_id, _id_number(id) + 1)
            if moved:
                try:
                    await self._update_installs(lambda records: [{**r, **made} if r.get("id") == id else r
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
        if record is None:
            self._audit_install("install", started, user=user, name=feature.name, id=id, hash=hash,
                                version=surface_version, origin=kept, grant=sorted([*(["*"] if "*" in grant else []), *granted]), outcome="installed",
                                checks=checks or [])
        scheduled = any(event in TIME_EVENTS for event in feature.on)
        _, periods = clock_of(self.now(), await self._zone_of(user)) if scheduled else (None, None)
        for event in feature.on:
            if event not in TIME_EVENTS:
                continue
            key = _schedule_key(storage_key, event)
            last = await self._store.get(key)
            if not last:
                await self._store.set(key, periods[event])
            self._last_fired[f"{feature.id}|{event}"] = last or periods[event]
        return feature

    # ── events ──────────────────────────────────────────────────────────────

    async def emit(self, event: str, payload=None, *, user: str | None = None) -> list[dict]:
        """Tell one user's features that something happened. Delivered only to features that
        user installed, one at a time, in install order, so features never race each other."""
        if event not in self.events:
            hint = (f'. For a before hook, call before("{event[len(BEFORE_PREFIX):]}", payload, user=...)'
                    if str(event).startswith(BEFORE_PREFIX) else "")
            raise GraftError(f'{self.name} has no event "{event}"{hint}')
        if not user:
            raise GraftError(f'emit("{event}") needs the user it concerns: emit(event, payload, user="ana")')
        deliveries = []
        for f in [f for f in self._features if f.user == user and event in f.on]:
            try:
                result = await f._invoke("event", event, {} if payload is None else payload)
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
        event = BEFORE_PREFIX + action
        current = payload
        deliveries = []
        for f in [f for f in self._features if f.user == user and event in f.on]:
            delivery = {"feature": f.name, "id": f.id, "ok": False}
            deliveries.append(delivery)
            try:
                if not await self._allowed(f.user, hook["scope"]):
                    raise GraftError(f'{f.user} is no longer allowed to use "{hook["scope"]}"')
                answer = _hook_answer(await f._invoke("event", event, current), hook, event)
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
            for f in self._features if f.user == user for c in f.commands
        ]

    def features(self, user: str) -> list["Feature"]:
        """Features installed for a user."""
        return [f for f in self._features if f.user == user]

    async def tick(self, now: datetime | None = None) -> list[dict]:
        """Fire any scheduled events that are due. Runs every minute on its own when
        `schedule=True` (inside a running event loop); call it yourself to drive time from your
        own scheduler or tests. Missed periods fire once, including periods missed while the
        host was down (the last period fired is kept in the store)."""
        now = now or self.now()
        deliveries = []
        zones = {}
        for f in list(self._features):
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
                self._last_fired[key] = periods[event]
                await self._store.set(_schedule_key(f.storage_key, event), periods[event])
                try:
                    result = await f._invoke("event", event, {**payload, "previous": last})
                    deliveries.append({"feature": f.name, "id": f.id, "event": event, "ok": True, "result": result})
                except Exception as error:
                    deliveries.append({"feature": f.name, "id": f.id, "event": event, "ok": False, "error": str(error)})
        return deliveries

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
        while self._exporting is not None:
            await asyncio.shield(self._exporting)

    def _export_audit(self, entry: dict):
        """Queue an audit entry for extensions, if any listen; one delivery at a time, never blocking the call."""
        ext = self.extensions
        if ext is None or not any("audit.written" in f.on for f in ext.features(self.extensions_user)):
            return
        self._audit_queue.append(spec_entry(entry))
        if len(self._audit_queue) > AUDIT_KEEP:
            del self._audit_queue[0]
            self._audit_dropped += 1
        if self._exporting is None:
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
        if self.schedule and self._clock is None:
            async def every_minute():
                while True:
                    await asyncio.sleep(60)
                    try:
                        await self.tick()
                    except Exception:
                        pass
            self._clock = asyncio.get_running_loop().create_task(every_minute())

    def _forget(self, feature: "Feature"):
        """Unload a feature and drop it from the saved installs. Returns the task doing that, or None."""
        if feature not in self._features:
            return None
        self._unload(feature)
        try:
            self._audit_uninstall(feature, time.perf_counter())
        except RuntimeError:
            pass
        drop = self._update_installs(lambda records: [r for r in records if r.get("id") != feature.id])
        try:
            task = asyncio.get_running_loop().create_task(drop)
            task.add_done_callback(lambda t: t.cancelled() or t.exception())
            return task
        except RuntimeError:
            try:
                asyncio.run(drop)
            except Exception:
                pass
            return None

    async def _update_installs(self, change):
        """Read the saved installs, let `change` return the new list (or None to keep it), and save it.
        One at a time."""
        async with self._saved_lock():
            raw = await self._stored("get", INSTALLS_KEY)
            try:
                records = json.loads(raw) if raw else []
                if not isinstance(records, list):
                    raise ValueError("not a list")
            except ValueError:
                raise HostError(f"the saved list of installed features (store key {INSTALLS_KEY}) can't be read; "
                                 "fix or remove it") from None
            changed = change(records)
            if changed is not None:
                await self._stored("set", INSTALLS_KEY, to_json(changed))

    async def _update_requests(self, change):
        """Read the saved install requests, let `change` return the new ones (or None to keep them), and save them.
        One at a time."""
        async with self._saved_lock():
            raw = await self._stored("get", REQUESTS_KEY)
            try:
                all = json.loads(raw) if raw else {"next": 1, "requests": []}
                if not isinstance(all["requests"], list) or not isinstance(all["next"], int):
                    raise ValueError("not requests")
            except (ValueError, KeyError, TypeError):
                raise HostError(f"the saved install requests (store key {REQUESTS_KEY}) can't be read; fix or remove "
                                 "them") from None
            changed = change(all)
            if changed is not None:
                await self._stored("set", REQUESTS_KEY, to_json(changed))

    async def _stored(self, op, *args):
        """Use the store for the host's own lists. What goes wrong there is for the host to see, not for an agent."""
        try:
            return await getattr(self._store, op)(*args)
        except Exception as error:
            raise HostError(str(error)) from error

    def _saved_lock(self) -> asyncio.Lock:
        """The lock around the saved installs and requests, for the loop now running."""
        loop = asyncio.get_running_loop()
        if self._installs_loop is not loop:
            self._installs_loop, self._installs_lock = loop, asyncio.Lock()
        return self._installs_lock

    def _unload(self, feature: "Feature"):
        if feature in self._features:
            self._features.remove(feature)
        for id in [id for id, a in self._approvals.items() if a["feature_id"] == feature.id]:
            del self._approvals[id]
        for event in TIME_EVENTS:
            self._last_fired.pop(f"{feature.id}|{event}", None)
        if json.loads(feature.storage_key)[1] == "source" and self._store.can_delete:
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
            if loop:
                task = loop.create_task(self._store.delete(feature.storage_key))
                task.add_done_callback(lambda t: t.cancelled() or t.exception())
            else:
                asyncio.run(self._store.delete(feature.storage_key))

    # ── the call path ───────────────────────────────────────────────────────

    async def _call_as(self, user: str, capability: str, value):
        """For developer mode: call one of the host's capabilities as the user would in the app itself, with no
        feature, grant or approval. Its input is checked, and errors read as a feature would see them."""
        cap = self.capabilities.get(capability) if _NAME.fullmatch(capability) else None
        if cap is None:
            names = ", ".join(self.capabilities) or "none"
            raise GraftError(f'{self.name} has no capability "{_clip(capability, 100)}". Its capabilities: {names}')
        value = _parse(capability, to_json({} if value is None else value))
        mistake = check_shape(value, cap.get("input") or {})
        if mistake:
            raise GraftError(f"{capability}: {mistake}")
        try:
            who = Who(user=user, feature=None, feature_id=None)
            return json.loads(_result_json(await maybe_await(cap["run"](value, who))))
        except Exception as error:
            if isinstance(error, (Refusal, CapabilityError)) or type(error) is Exception:
                raise GraftError(_clip(str(error), 500)) from None
            raise GraftError(f'{self.name} had an internal error in "{capability}"') from None

    async def _zone_of(self, user: str) -> str | None:
        """The user's checked time zone, or None for the host's own. Never raises."""
        if not callable(self.time_zone):
            return self.time_zone
        try:
            zone = await asyncio.wait_for(maybe_await(self.time_zone(user)), POLICY_SECONDS)
            return zone if zone is not None and not zone_problem(zone) else None
        except Exception:
            return None

    async def _allowed(self, user: str, scope: str) -> bool:
        """Policy fails closed: only a literal True allows, and it must answer within 2 s."""
        try:
            answer = await asyncio.wait_for(maybe_await(self.can_grant(user, scope)), POLICY_SECONDS)
            return answer is True
        except Exception:
            return False

    async def _call(self, feature: "Feature", capability: str, raw: str, refusal: str | None) -> str:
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
            if not await self._allowed(feature.user, scope):
                raise Refusal(f'{feature.user} is no longer allowed to use "{scope}"')
            value = _parse(capability, raw)
            problem = check_shape(value, cap.get("input") or {})
            if problem:
                raise Refusal(f"{capability}: {problem}")
            if _effect_of(cap) in self.approval_effects:
                self._approval(feature, capability, cap, value, entry)
            who = Who(user=feature.user, feature=feature.name, feature_id=feature.id)
            text = _result_json(await maybe_await(cap["run"](value, who)))
            entry["ok"] = True
            return text
        except asyncio.CancelledError:
            entry["error"] = "cancelled: the feature stopped"
            raise
        except Exception as error:
            shareable = isinstance(error, (Refusal, CapabilityError)) or type(error) is Exception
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
            try:
                self.on_audit(entry)
            except Exception:
                pass
        self._export_audit(entry)

    def _audit_install(self, action, started, *, user, name, id, hash, version, origin, grant, outcome, checks=None,
                       error=None):
        """With Graft's own surface, installs, refused installs and uninstalls are audit entries too, so they
        reach the host's audit log and the extensions that export it. `capability` is graft.install or
        graft.uninstall."""
        if self.extensions is None:
            return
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

    def _audit_uninstall(self, feature: "Feature", started):
        self._audit_install("uninstall", started, user=feature.user, name=feature.name, id=feature.id,
                            hash=feature.hash, version=feature.surface_version, origin=feature.origin, grant=sorted(feature.grant),
                            outcome="uninstalled")

    async def _builtin(self, feature: "Feature", name: str, value, entry: dict):
        problem = check_shape(value, BUILTIN_CAPABILITIES[name]["input"])
        if problem:
            raise Refusal(f"{name}: {problem}")
        if name == "time.now":
            return time_now(self.now(), await self._zone_of(feature.user))
        if name.startswith("storage."):
            return await self._storage(feature.storage_key, name, value)
        prepared = prepare_fetch(value, self.limits["ms"] / 1000)
        host = prepared.host
        entry["detail"] = f"{prepared.request.method} {host}"
        pattern = next((p for p in feature.network if host_matches(host, p) and f"net:{p}" in feature.grant), None)
        if pattern is None or not any(host_matches(host, p) for p in self.network):
            allows = f" ({self.name} allows: {', '.join(self.network)})" if self.network else ""
            raise Refusal(f'net.fetch: {host} isn\'t allowed for this feature. Add it to network and grant "net:{host}"{allows}')
        if not await self._allowed(feature.user, f"net:{pattern}"):
            raise Refusal(f'{feature.user} is no longer allowed to use "net:{pattern}"')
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
        if not await self._allowed(feature.user, f"secret:{name}"):
            raise Refusal(f'{feature.user} is no longer allowed to use "secret:{name}"')
        headers = prepared.request.headers
        theirs = next((h for h in headers if h.lower() == spec["header"].lower()), None)
        if theirs:
            raise Refusal(f'net.fetch: don\'t set the "{theirs}" header yourself; the "{name}" secret sets it')
        value = await self._secret_value(feature.user, name)
        if not value:
            raise Refusal(f'net.fetch: {feature.user} hasn\'t stored the "{name}" secret. Ask them to add it in {self.name}')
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
        self.name = _clip(name or shape.get("name") or "Untitled feature", 100)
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

    async def _invoke(self, kind, name, payload):
        key = f"{kind}:{name}"
        self.stats["runs"] += 1
        self.stats["last_run_at"] = _now_iso()
        self.stats["by_entry"][key] = self.stats["by_entry"].get(key, 0) + 1
        try:
            return await self.sandbox.invoke(kind, name, payload)
        except Exception as error:
            self.stats["failures"] += 1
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
        self.sandbox.dispose()
        return self.surface._forget(self)


# ── helpers ─────────────────────────────────────────────────────────────────

# Where the list of installed features is kept in the store. Feature storage keys are longer arrays.
INSTALLS_KEY = to_json(["installs"])
REQUESTS_KEY = to_json(["requests"])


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


def _schedule_key(storage_key: str, event: str) -> str:
    return to_json(["schedule", *json.loads(storage_key), event])


def _check_deprecated(label: str, item: dict):
    note = item.get("deprecated")
    if note is not None and (not isinstance(note, str) or not note.strip()):
        raise GraftError(f'{label} deprecated should say what to use instead and when it goes, like '
                         '"Use transactions.create; this goes in 2.0"')


def _deprecation(item: dict) -> dict:
    return {"deprecated": item["deprecated"]} if item.get("deprecated") else {}


def _scope_of(name: str, cap: dict) -> str:
    return cap.get("scope") or name


def _effect_of(cap: dict) -> str:
    return cap.get("effect") or "write"


def _shown(approval: dict) -> dict:
    """An approval as the host sees it: a copy, without the internal fields."""
    return json.loads(json.dumps({k: v for k, v in approval.items() if not k.startswith("_")}))


def _clip(text, limit: int) -> str:
    text = str(text)
    return text[:limit] + "…" if len(text) > limit else text


def _now_iso() -> str:
    from ._builtins import iso_utc
    return iso_utc(datetime.now())
