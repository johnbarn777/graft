"""Built-in capabilities and events every Graft-compatible host provides
(Graft Protocol 0.3): time, per-feature storage, granted network access with
host-held secrets, and scheduled events. Hosts don't write these; they only
switch on network, secrets and scheduling."""

from __future__ import annotations

import asyncio
import errno
import time
import inspect
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import MutableMapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, available_timezones
from pathlib import Path

RESERVED_CAPABILITY_PREFIXES = ("net.", "storage.", "time.", "graft.")
RESERVED_EVENT_PREFIX = "every."
BEFORE_PREFIX = "before."

STORAGE_MAX_BYTES = 256 * 1024
NET_PER_FEATURE = 4
NET_PER_SURFACE = 32
FETCH_MAX_BYTES = 1024 * 1024
_KEY = re.compile(r"^[\w.:-]{1,200}$", re.ASCII)
_NO_KEYS = frozenset({"__proto__", "constructor", "prototype"})

BUILTIN_CAPABILITIES = {
    "time.now": {
        "does": 'The current time: { at, day: "YYYY-MM-DD", month: "YYYY-MM", hour: "HH", timeZone }. day, month and hour '
        "are in the user's time zone; at is UTC (ISO 8601). "
        "Use this instead of new Date(), which may be UTC.",
        "input": {},
    },
    "storage.get": {"does": "Read a value this feature saved, or null.", "input": {"key": "string"}},
    "storage.set": {
        "does": f"Save a JSON value under a key, replacing any old value. Private to this feature and user; "
        f"{STORAGE_MAX_BYTES // 1024} KB in total (a set that would exceed it fails and changes nothing). "
        "Calls run one at a time, so each one is atomic. Kept across updates of the feature.",
        "input": {"key": "string", "value": "any"},
    },
    "storage.delete": {"does": "Delete a saved key.", "input": {"key": "string"}},
    "storage.keys": {"does": "List the keys this feature saved.", "input": {}},
    "net.fetch": {
        "does": "Make an HTTPS request to a domain this feature declared in `network` and the user granted. "
        "Returns { status, ok, headers, body } with body as text (parse JSON yourself). Redirects are not followed: "
        "a 3xx comes back with headers.location. Pass `secret` to have the app add the user's stored key for that "
        "secret's domain (see Secrets); you never see the key.",
        "input": {"url": "string", "method": "string?", "headers": "object?", "body": "string?", "secret": "string?"},
    },
}

_PAYLOAD = (
    "Payload: `{ at, day, month, hour, timeZone, previous }`, in the user's time zone except `at` (UTC): "
    "`day`/`month` are the period "
    "that just started, "
    "`hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null)."
)
TIME_EVENTS = {
    "every.hour": f"Fires once per hour, soon after it starts (the app checks about every minute). {_PAYLOAD}",
    "every.day": f"Fires once per day, soon after it starts. {_PAYLOAD}",
    "every.month": f"Fires once per month, soon after it starts. {_PAYLOAD}",
}


class Refusal(Exception):
    """A refusal or plain failure whose message is safe to show the feature."""


async def maybe_await(value):
    return await value if inspect.isawaitable(value) else value


# ── time ────────────────────────────────────────────────────────────────────


def _local(dt: datetime) -> datetime:
    """A naive datetime is the host's local time; an aware one keeps its own zone."""
    return dt.astimezone() if dt.tzinfo is None else dt


def iso_utc(dt: datetime) -> str:
    """Like JavaScript's Date.prototype.toISOString."""
    u = _local(dt).astimezone(timezone.utc)
    return u.strftime("%Y-%m-%dT%H:%M:%S.") + f"{u.microsecond // 1000:03d}Z"


_ZONES: frozenset | None = None
_ZONE = re.compile(r"[A-Za-z][\w+-]*(/[\w+-]+){0,2}", re.ASCII)


def zone_problem(zone) -> str | None:
    """Why `zone` isn't an IANA time zone name, naming the fix, or None."""
    fix = 'use an IANA name like "America/New_York"'
    if not isinstance(zone, str) or not _ZONE.fullmatch(zone):
        return f"{json.dumps(zone, default=str, ensure_ascii=False)[:80]} isn't a time zone name; {fix}"
    global _ZONES
    if _ZONES is None:
        _ZONES = frozenset(available_timezones() - {"Factory"})
    return None if zone in _ZONES else f'"{zone}" isn\'t a known time zone; {fix}'


def clock_of(dt: datetime, zone: str | None = None):
    """The scheduled-event payload and periods for `dt` in `zone` (an IANA name, already checked
    with zone_problem), or in the host's own zone if zone is None."""
    local = _local(dt).astimezone(ZoneInfo(zone)) if zone else _local(dt)
    day = local.strftime("%Y-%m-%d")
    hour = local.strftime("%H")
    return (
        {"at": iso_utc(dt), "day": day, "month": day[:7], "hour": hour, "timeZone": zone or zone_name(dt)},
        {"every.hour": f"{day}T{hour}", "every.day": day, "every.month": day[:7]},
    )


def zone_name(dt: datetime) -> str:
    tz = dt.tzinfo
    key = getattr(tz, "key", None)
    if key:
        return key
    if os.environ.get("TZ"):
        return os.environ["TZ"].lstrip(":")
    try:
        target = str(Path("/etc/localtime").resolve())
        if "zoneinfo/" in target:
            return target.split("zoneinfo/", 1)[1]
    except OSError:
        pass
    return _local(dt).tzname() or "UTC"


def time_now(dt: datetime, zone: str | None = None):
    payload, _ = clock_of(dt, zone)
    return {"at": payload["at"], "day": payload["day"], "month": payload["month"], "hour": payload["hour"],
            "timeZone": payload["timeZone"]}


# ── storage ─────────────────────────────────────────────────────────────────


class StoreAdapter:
    """A host store: a dict (or any MutableMapping), or an object with
    get(key) and set(key, text), and optionally delete(key), sync or async."""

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


def to_json(value) -> str:
    """JSON text as JavaScript's JSON.stringify writes it (no spaces, non-ASCII kept)."""
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


class _StoreFailed(Exception):
    """The host's store failed: what it said (a path, a database error) is the host's to read, not the feature's."""


async def _hosts(call):
    try:
        return await call
    except Exception as error:
        raise _StoreFailed(str(error)) from error


class Storage:
    """Per-feature key-value storage. One operation at a time per feature, so each is atomic."""

    def __init__(self, store: StoreAdapter):
        self.store = store
        self._locks: dict[str, list] = {}

    async def __call__(self, namespace, op, value):
        entry = self._locks.setdefault(namespace, [asyncio.Lock(), 0])
        entry[1] += 1
        try:
            async with entry[0]:
                return await self._run(namespace, op, value)
        finally:
            entry[1] -= 1
            if entry[1] == 0 and self._locks.get(namespace) is entry:
                del self._locks[namespace]

    async def _run(self, namespace, op, value):
        if "key" in value and (not _KEY.fullmatch(value["key"]) or value["key"] in _NO_KEYS):
            raise Refusal(f"{op}: keys are 1–200 letters, digits, or . _ : -")
        raw = await _hosts(self.store.get(namespace))
        try:
            data = json.loads(raw) if raw else {}
            if not isinstance(data, dict):
                raise ValueError
        except ValueError:
            raise Refusal(f"{op}: this feature's saved data can't be read; ask the app's admin to reset it") from None
        if op == "storage.get":
            return data.get(value["key"])
        if op == "storage.keys":
            return list(data)
        if op == "storage.delete":
            data.pop(value["key"], None)
        if op == "storage.set":
            data[value["key"]] = value["value"]
        text = to_json(data)
        if len(text.encode("utf-8")) > STORAGE_MAX_BYTES:
            raise Refusal(f"storage.set: this feature's storage would exceed {STORAGE_MAX_BYTES // 1024} KB")
        await _hosts(self.store.set(namespace, text))
        return {"ok": True}


# ── network ─────────────────────────────────────────────────────────────────

_HOST_PATTERN = re.compile(r"^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$")
_HOST = re.compile(r"^[a-z0-9.-]+$")
METHODS = ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")
BLOCKED_HEADERS = frozenset({"cookie", "host", "proxy-authorization", "connection", "content-length", "transfer-encoding"})
_TOKEN = re.compile(r"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")


def is_host_pattern(pattern) -> bool:
    """A host pattern is "example.com" or "*.example.com": lowercase, no scheme, port or path."""
    return isinstance(pattern, str) and bool(_HOST_PATTERN.fullmatch(pattern))


def host_matches(host: str, pattern: str) -> bool:
    return host.endswith(pattern[1:]) if pattern.startswith("*.") else host == pattern


def is_covered(pattern: str, allowed) -> bool:
    """Is everything `pattern` can match also matched by one of `allowed`?"""
    base = pattern[1:] if pattern.startswith("*.") else pattern
    return any(a == pattern or (a.startswith("*.") and base.endswith(a[1:]) and base != a[1:]) for a in allowed)


@dataclass
class FetchRequest:
    """What a host's `fetch` receives. Graft never follows redirects or sends cookies."""

    url: str
    method: str = "GET"
    headers: dict = field(default_factory=dict)
    body: str | None = None
    timeout: float = 5.0
    follow_redirects: bool = False
    send_cookies: bool = False


@dataclass
class FetchResponse:
    """What a host's `fetch` returns. `headers` is a dict or a list of (name, value)
    pairs; `body` is bytes, str, or an async iterator of bytes chunks."""

    status: int
    headers: object = field(default_factory=dict)
    body: object = b""


@dataclass
class Prepared:
    request: FetchRequest
    host: str


_SECRET_NAME = re.compile(r"[a-zA-Z]\w{0,63}", re.ASCII)
_SECRET_VALUE = re.compile(r"[\x20-\x7e]{8,4096}")
_PLAIN = re.compile(r"[\x20-\x7e]*")
REDACTED = "[secret]"


def secret_spec(name, spec, network) -> dict:
    """Check one secret a surface declares and fill in its defaults, or raise ValueError
    naming the fix. A secret goes to one exact host the surface allows, in one header."""
    if not isinstance(name, str) or not _SECRET_NAME.fullmatch(name):
        raise ValueError(f'Secret name "{name}" should be a plain name like "github"')
    if not isinstance(spec, dict):
        raise ValueError(f'Secret "{name}" should be {{ domain, does }}')
    domain, does, header = spec.get("domain"), spec.get("does"), spec.get("header", "Authorization")
    prefix = spec.get("prefix")
    if prefix is None:
        prefix = "Bearer " if str(header).lower() == "authorization" else ""
    if not does or not isinstance(does, str):
        raise ValueError(f'Secret "{name}" needs a one-sentence "does" description, for the user storing it')
    if not is_host_pattern(domain) or domain.startswith("*."):
        raise ValueError(f'Secret "{name}" needs a domain: one exact host like "api.example.com", no wildcard')
    if not any(host_matches(domain, p) for p in network):
        raise ValueError(f'Secret "{name}" goes to {domain}, which isn\'t in network. Add "{domain}" to network')
    if not isinstance(header, str) or not _TOKEN.fullmatch(header) or header.lower() in BLOCKED_HEADERS:
        raise ValueError(f'Secret "{name}" has header {json.dumps(header)}; use a header name like "Authorization" or "X-Api-Key"')
    if not isinstance(prefix, str) or not _PLAIN.fullmatch(prefix):
        raise ValueError(f'Secret "{name}" needs a prefix of plain text, like "Bearer "')
    return {"domain": domain, "does": does, "header": header, "prefix": prefix}


def secret_value_problem(value) -> str | None:
    """Why a secret value can't be stored, or None. Values go into a header, so they're plain ASCII."""
    if not isinstance(value, str) or not _SECRET_VALUE.fullmatch(value):
        return "a secret is 8 to 4096 plain ASCII characters, with no line breaks"
    return None


def redact(response: dict, value: str) -> dict:
    """A response with every copy of the secret's value replaced, so the feature never reads it."""
    return {**response, "headers": {k: v.replace(value, REDACTED) for k, v in response["headers"].items()},
            "body": response["body"].replace(value, REDACTED)}


def prepare_fetch(value: dict, timeout: float) -> Prepared:
    """Validate a net.fetch request, or raise Refusal."""
    url = value["url"]
    if any(c in url for c in "\\\t\r\n ") or any(ord(c) < 0x20 or ord(c) == 0x7F for c in url):
        raise Refusal("net.fetch: url is not a valid URL")
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        raise Refusal("net.fetch: url is not a valid URL") from None
    scheme = parts.scheme.lower()
    if not scheme or not parts.netloc:
        if scheme in ("http", "https", ""):
            raise Refusal("net.fetch: url is not a valid URL")
    if scheme != "https":
        raise Refusal("net.fetch: only https:// URLs are allowed")
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        raise Refusal("net.fetch: URLs can't contain credentials")
    if port is not None and port != 443:
        raise Refusal("net.fetch: only the default HTTPS port is allowed")
    raw_host = (parts.hostname or "").lower()
    if not raw_host or not _HOST.fullmatch(raw_host):
        raise Refusal("net.fetch: url is not a valid URL")
    host = raw_host.rstrip(".")
    method = (value.get("method") or "GET").upper()
    if method not in METHODS:
        raise Refusal(f"net.fetch: method must be one of {', '.join(METHODS)}")
    if value.get("body") is not None and method in ("GET", "HEAD"):
        raise Refusal(f"net.fetch: a {method} request can't have a body")
    headers = {}
    for name, v in (value.get("headers") or {}).items():
        if not isinstance(v, str):
            raise Refusal(f'net.fetch: header "{name}" must be a string')
        if not _TOKEN.fullmatch(name) or any(c in v for c in "\r\n\0"):
            raise Refusal(f'net.fetch: header "{name}" is not a valid header')
        if name.lower() in BLOCKED_HEADERS:
            raise Refusal(f'net.fetch: the "{name}" header isn\'t allowed')
        headers[name] = v
    path = urllib.parse.quote(parts.path or "/", safe="/%:@!$&'()*+,;=-._~")
    query = "?" + urllib.parse.quote(parts.query, safe="/?%:@!$&'()*+,;=-._~") if parts.query else ""
    href = f"https://{raw_host}{path}{query}"
    return Prepared(FetchRequest(url=href, method=method, headers=headers, body=value.get("body"), timeout=timeout), host)


def _error_code(error: BaseException) -> str:
    code = getattr(error, "code", None)
    if isinstance(code, str):
        return code
    reason = getattr(error, "reason", None)
    if isinstance(reason, BaseException):
        return _error_code(reason)
    if isinstance(error, ConnectionRefusedError):
        return "ECONNREFUSED"
    if error.__class__.__name__ == "gaierror":
        return "ENOTFOUND"
    no = getattr(error, "errno", None)
    return errno.errorcode.get(no, "failed") if isinstance(no, int) else "failed"


async def run_fetch(fetch_impl, prepared: Prepared) -> dict:
    """Run a prepared request with a timeout and a cap on the response size."""
    request, host = prepared.request, prepared.host
    try:
        response = await asyncio.wait_for(maybe_await(fetch_impl(request)), request.timeout)
        body = await asyncio.wait_for(_read_capped(response.body, host), request.timeout)
    except Refusal:
        raise
    except (TimeoutError, asyncio.TimeoutError):
        raise Refusal(f"net.fetch: request to {host} timed out") from None
    except Exception as error:
        raise Refusal(f"net.fetch: request to {host} {_error_code(error)}") from None
    items = response.headers.items() if isinstance(response.headers, dict) else response.headers
    headers: dict[str, str] = {}
    for name, value in items:
        name = name.lower()
        if name == "set-cookie":
            continue
        headers[name] = f"{headers[name]}, {value}" if name in headers else value
    status = int(response.status)
    return {"status": status, "ok": 200 <= status < 300, "headers": headers, "body": body}


async def _read_capped(body, host) -> str:
    too_big = Refusal(f"net.fetch: response from {host} is larger than {FETCH_MAX_BYTES // 1024 // 1024} MB")
    if body is None:
        return ""
    if isinstance(body, str):
        body = body.encode("utf-8")
    if isinstance(body, (bytes, bytearray)):
        if len(body) > FETCH_MAX_BYTES:
            raise too_big
        data = bytes(body)
    else:
        chunks, size = [], 0
        async for chunk in body:
            size += len(chunk)
            if size > FETCH_MAX_BYTES:
                raise too_big
            chunks.append(chunk)
        data = b"".join(chunks)
    text = data.decode("utf-8", "replace")
    return text[1:] if text.startswith("﻿") else text


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


# Its own small pool, so slow servers can never starve the app's default executor.
_FETCH_THREADS = ThreadPoolExecutor(max_workers=NET_PER_SURFACE, thread_name_prefix="graft-fetch")


async def default_fetch(request: FetchRequest) -> FetchResponse:
    """HTTPS with the standard library: no redirects, no cookies, read in a thread.
    The thread itself gives up at the deadline, even against a server that drips
    a byte at a time, so it never outlives the request."""
    deadline = time.monotonic() + request.timeout

    def remaining():
        left = deadline - time.monotonic()
        if left <= 0:
            raise TimeoutError("deadline passed")
        return left

    def run():
        opener = urllib.request.build_opener(_NoRedirect())
        data = request.body.encode("utf-8") if request.body is not None else None
        req = urllib.request.Request(request.url, data=data, method=request.method, headers=request.headers)
        try:
            resp = opener.open(req, timeout=remaining())
        except urllib.error.HTTPError as error:
            resp = error
        with resp:
            chunks, size = [], 0
            while size <= FETCH_MAX_BYTES:
                sock = getattr(getattr(getattr(resp, "fp", None), "raw", None), "_sock", None)
                if sock is not None:
                    sock.settimeout(remaining())
                chunk = resp.read1(65536) if hasattr(resp, "read1") else resp.read(65536)
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
                remaining()
            return FetchResponse(status=resp.status if hasattr(resp, "status") else resp.code,
                                 headers=list(resp.headers.items()), body=b"".join(chunks))

    return await asyncio.get_running_loop().run_in_executor(_FETCH_THREADS, run)
