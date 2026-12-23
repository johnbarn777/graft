"""graft serve: the real app's surface over MCP's Streamable HTTP, for the users its authenticate() knows.
endpoint() is the whole protocol as a function from a request to a response, to mount in a server the app already
has; serve() puts it on a port of its own. The same rules and answers as src/serve.js.

Every request is signed in on its own: there are no sessions to steal. What an agent sends can read, try on sample
data, ask for an install and run what the user already installed. Installs and approvals are answered on the surface
(approve_install, approve), which nothing here calls."""

from __future__ import annotations

import asyncio
import atexit
import base64
import binascii
import errno
import json
import os
import re
import select
import socket
import sys
import threading
from collections.abc import Awaitable, Callable, Mapping
from contextvars import ContextVar
from concurrent.futures import CancelledError, ThreadPoolExecutor
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import TCPServer, ThreadingMixIn

from ._builtins import maybe_await
from ._cause import NOTHING, Cause, caused_by
from ._mcp import ABSENT, LocalDev, PROTOCOL_VERSIONS, STATELESS_VERSIONS, mcp_server, read_json, unsupported, version_in
from ._surface import GraftError, HostError, Surface

BODY_MAX = 1024 * 1024  # the most a request's body may hold, in bytes
PER_USER = 4
USERS_KEEP = 1000
DEV_AT_ONCE = 2
DEV_SECONDS = 60
SIGN_IN_SECONDS = 5
REQUEST_SECONDS = 30
CONNECTIONS = 256

_WORKER = "import sys; sys.path.append(sys.argv[1]); from {}._devworker import main; main(sys.argv[2])"


@dataclass(frozen=True)
class Response:
    """What endpoint() answers: write it as it is."""

    status: int
    headers: dict
    body: bytes = b""


ANSWER_MAX = 4 * 1024 * 1024  # the most a developer-mode process may answer with: it cuts its report down first
# What the developer-mode process gets from this one's environment: enough to run, and the variables named
# GRAFT_DEV_*, but none of the real app's secrets.
ENV_KEPT = ("PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "SYSTEMROOT", "PYTHONPATH")
_running: set = set()  # the developer-mode processes running now, stopped when this one exits


@atexit.register
def _stop_running() -> None:
    for child in list(_running):
        try:
            child.kill()
        except ProcessLookupError:
            pass


class _DevProcess:
    """The app's graft.dev.py in a process per call, stopped after `seconds`, when the caller hangs up (the call is
    cancelled), or when this process exits."""

    def __init__(self, file: Path, seconds: float):
        self.file = file
        self.seconds = seconds

    async def _ask(self, op, *args):
        here = Path(__file__).resolve().parent
        try:
            child = await asyncio.create_subprocess_exec(
                sys.executable, "-c", _WORKER.format(__package__), str(here.parent), str(self.file),
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                env={k: v for k, v in os.environ.items() if k in ENV_KEPT or k.startswith("GRAFT_DEV_")})
        except OSError as error:
            raise HostError(f"the developer mode didn't start: {error}") from None
        _running.add(child)

        async def talk():
            child.stdin.write(json.dumps({"op": op, "args": args}).encode())
            await child.stdin.drain()
            child.stdin.close()
            out = bytearray()
            while chunk := await child.stdout.read(65536):
                out += chunk
                if len(out) > ANSWER_MAX:
                    raise GraftError(f"The developer mode answered with over {ANSWER_MAX // 1024 // 1024} MiB, so it "
                                     "was stopped. Try fewer steps at a time")
            return bytes(out)

        try:
            out = await asyncio.wait_for(talk(), self.seconds)
        except (asyncio.TimeoutError, TimeoutError):
            raise GraftError(f"This took over {self.seconds:g} seconds on the sample data, so it was stopped. Try fewer "
                             "steps at a time, and look for a loop that doesn't end") from None
        except (BrokenPipeError, ConnectionResetError):
            out = b""
        finally:
            _running.discard(child)
            if child.returncode is None:
                child.kill()
                await child.wait()
        try:
            answer = json.loads(out)
        except ValueError:
            raise GraftError("The developer mode stopped before it answered. Try it again, with less at a time") from None
        if "error" in answer:
            raise (HostError if answer["hostOnly"] else GraftError)(answer["error"])
        return answer["value"]

    async def try_feature(self, code, args):
        return await self._ask("try_feature", code, args)

    async def request(self, code, grant, why, tried):
        return await self._ask("request", code, grant, why, tried)

    async def migrate(self, code, asked, requests):
        return await self._ask("migrate", code, asked, requests)


# One request to the endpoint: whether its caller hung up, and whether it's in the developer mode now.
_ASKED: ContextVar[dict | None] = ContextVar("graft_asked", default=None)
_WORKING: set = set()  # what the endpoint is answering, kept from being collected


class _Queued:
    """One user's turn at the developer mode: one call at a time for them, and DEV_AT_ONCE in all."""

    def __init__(self, dev, everyone: asyncio.Semaphore):
        self.dev = dev
        self.everyone = everyone
        self.one = asyncio.Lock()

    async def _wait(self, op, *args):
        asked = _ASKED.get() or {"gone": False}
        if asked["gone"]:
            raise asyncio.CancelledError
        asked["trying"] = True
        try:
            async with self.one, self.everyone:
                with caused_by(NOTHING):  # on sample data, not limited by the caller's scopes
                    return await getattr(self.dev, op)(*args)
        finally:
            asked["trying"] = False

    async def try_feature(self, *args):
        return await self._wait("try_feature", *args)

    async def request(self, *args):
        return await self._wait("request", *args)

    async def migrate(self, *args):
        return await self._wait("migrate", *args)


_ENCODED = re.compile(r"=\?base64\?([A-Za-z0-9+/]*={0,2})\?=")


def _decoded(value: str | None) -> str | None:
    found = _ENCODED.fullmatch(value or "")
    if not found:
        return value
    try:
        return base64.b64decode(found[1]).decode("utf-8")
    except (binascii.Error, ValueError):
        return value


def _mismatch(headers: dict, message) -> dict | None:
    """What's wrong between a request's headers and its body, for MCP versions that send both, or None."""
    message = message if isinstance(message, dict) else {}
    params = message.get("params") if isinstance(message.get("params"), dict) else {}
    in_body, in_header = version_in(params), headers.get("mcp-protocol-version")
    if (in_body is ABSENT or in_body in PROTOCOL_VERSIONS) and (in_header is None or in_header in PROTOCOL_VERSIONS):
        return None
    if in_body is ABSENT and in_header not in STATELESS_VERSIONS:
        return unsupported(message.get("id"), in_header)
    checks = [("MCP-Protocol-Version", in_header, in_body, "'s _meta"),
              ("Mcp-Method", headers.get("mcp-method"), message.get("method"), "'s method")]
    if message.get("method") == "tools/call":
        checks.append(("Mcp-Name", _decoded(headers.get("mcp-name")), params.get("name"), "'s params.name"))
    for name, header, body, where in checks:
        if header is None or header != body:
            return {"jsonrpc": "2.0", "id": message.get("id"), "error": {
                "code": -32020, "message": f"Header mismatch: send {name} with the same value as the body{where}"}}
    return None


def endpoint(surface: Surface, *, dev: str | os.PathLike | Surface, contracts=lambda: [], on_request=None,
             dev_seconds: float = DEV_SECONDS) -> Callable[..., Awaitable[Response]]:
    """A surface's MCP endpoint, to mount in your own web server: an async function
    `respond(method, headers, body)`, called by position, that returns a Response with status, headers and body. It's
    also an ASGI app, so Starlette and FastAPI take `app.mount("/mcp", endpoint(surface, dev=...))`. `headers` is a mapping.
    `body` is the request's text or bytes, or a function (max) -> them, sync or async, called only once the caller is
    signed in, which returns None when there are more than `max` bytes.

    `surface` is the real app's, with `authenticate`. `dev` is the path of the app's graft.dev.py: try, migrate and
    request_install run there, in a process of their own, with the contracts/ next to it. A surface with dev_mode works
    too, with `contracts` for migrate, but then code nobody has approved runs in this process, and a slow feature slows
    your app. `on_request` is told of each new install request, as install_requests() returns it."""
    if not isinstance(surface, Surface):
        raise GraftError('endpoint() needs the app\'s surface: endpoint(surface, dev="graft.dev.py")')
    if surface.authenticate is None:
        raise GraftError(f"{surface.name} can't be served: it has no authenticate, so anyone could act as any user. Add "
                         "authenticate=lambda headers: user to surface(...), which returns the signed-in user's id for a "
                         "request's headers, or None to refuse")
    if not isinstance(dev, (str, os.PathLike, Surface)):
        raise GraftError(f"{surface.name} can't be served without its developer mode, where agents try features on "
                         'sample data. Pass its graft.dev.py: dev="graft.dev.py"')
    tools = LocalDev(dev, contracts) if isinstance(dev, Surface) else _DevProcess(Path(dev).resolve(), dev_seconds)
    everyone = asyncio.Semaphore(DEV_AT_ONCE)
    people: dict[str, dict] = {}

    async def tell(request):
        try:
            if on_request:
                await maybe_await(on_request(request))
        except Exception:
            pass

    def person_of(user):
        person = people.pop(user, None) or {
            "active": 0, "server": mcp_server(surface, tell, user=user, dev=_Queued(tools, everyone))}
        people[user] = person
        for name in list(people):
            if len(people) <= USERS_KEEP:
                break
            if not people[name]["active"] and name != user:
                del people[name]
        return person

    async def signed_in(headers):
        async def ask():
            return await maybe_await(surface.authenticate(headers))
        try:
            return await asyncio.wait_for(ask(), SIGN_IN_SECONDS)
        except Exception:
            return None

    def answer(status, body=None, **extra):
        headers = {"cache-control": "no-store", "x-content-type-options": "nosniff",
                   **({"content-type": "application/json"} if body else {}), **extra}
        return Response(status, headers, json.dumps(body, separators=(",", ":")).encode() if body else b"")

    def refuse(status, message, **extra):
        return answer(status, {"jsonrpc": "2.0", "id": None, "error": {"code": -32000, "message": message}}, **extra)

    async def handled(person, text):
        """The server's answer. When the caller hangs up (this is cancelled), what it's trying on the sample data
        stops, and anything on the real app is finished: half a command could lose what the user has."""
        asked = {"gone": False, "trying": False}
        token = _ASKED.set(asked)
        try:
            work = asyncio.ensure_future(person["server"].handle(text))
        finally:
            _ASKED.reset(token)
        _WORKING.add(work)
        work.add_done_callback(_WORKING.discard)
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            asked["gone"] = True
            if asked["trying"]:
                work.cancel()
            if not work.done():
                person["active"] += 1

                def over(done):
                    person["active"] -= 1
                    done.cancelled() or done.exception()

                work.add_done_callback(over)
            raise

    async def respond(method: str, given: Mapping, body=b"") -> Response:
        if method != "POST":
            return refuse(405, "Send one JSON-RPC message in a POST. This endpoint has no streams or sessions", allow="POST")
        headers = {str(k).lower(): str(v) for k, v in given.items()}
        if "origin" in headers:
            return refuse(403, "Requests from web pages aren't served here: they carry an Origin header. Connect from an "
                               "MCP client")
        user, scopes = _caller_of(await signed_in(dict(headers)))
        if user is None or user is False or user == "":
            return refuse(401, "Not signed in. Send the sign-in header this app gave you, like Authorization: Bearer "
                               "<token>", **{"www-authenticate": "Bearer"})
        if not isinstance(user, str):
            return refuse(500, "This app's authenticate should return the user's id as a string, {\"user\": ..., "
                               "\"scopes\": [\"notes:read\"]} to limit what this caller's agent may use, or nothing to "
                               "refuse. It returned something else, so nobody was signed in")
        if not re.match(r"application/json\s*(;|$)", headers.get("content-type", ""), re.I):
            return refuse(415, "Send Content-Type: application/json")
        person = person_of(user)
        if person["active"] >= PER_USER:
            return refuse(429, f"You have {PER_USER} requests running. Wait for one to finish", **{"retry-after": "5"})
        person["active"] += 1
        try:
            raw = await _body_of(body)
            raw = raw.encode("utf-8", "surrogatepass") if isinstance(raw, str) else raw
            if raw is not None and not isinstance(raw, (bytes, bytearray, memoryview)):
                raise GraftError("endpoint() needs the request's body as it was sent, its text or bytes. Pass it before any "
                                 "JSON parser runs")
            if raw is None or len(raw) > BODY_MAX:
                return refuse(413, f"A message can hold up to {BODY_MAX:,} bytes. Send less code or input")
            try:
                text = bytes(raw).decode("utf-8")
                message = read_json(text)
            except ValueError:
                return answer(400, {"jsonrpc": "2.0", "id": None, "error": {
                    "code": -32700, "message": "Parse error: send one JSON-RPC message as JSON, in UTF-8"}})
            wrong = _mismatch(headers, message)
            if wrong:
                return answer(400, wrong)
            with caused_by(Cause(scopes=scopes)):
                response = await handled(person, text)
            if response is None:
                return answer(202)
            stateless = headers.get("mcp-protocol-version") in STATELESS_VERSIONS
            code = (response.get("error") or {}).get("code")
            return answer({-32700: 400, -32600: 400, -32022: 400, -32601: 404 if stateless else 200}.get(code, 200), response)
        finally:
            person["active"] -= 1

    async def either(*args):
        if args and isinstance(args[0], Mapping):
            return await _asgi(respond, *args)
        return await respond(*args)

    return either


class HungUp(ConnectionError):
    """The caller hung up while its request was read. Any other ConnectionError is the app's own, and gets an answer."""


async def _body_of(body):
    try:
        return await maybe_await(body(BODY_MAX)) if callable(body) else body
    except ConnectionError as error:
        raise HungUp(str(error)) from error


def _caller_of(found):
    """Who authenticate() said is calling, and the scopes they're limited to, or None for no limit. An answer of
    another shape is passed on as it is, to be refused."""
    if not isinstance(found, Mapping):
        return found, None
    user, scopes = found.get("user"), found.get("scopes")
    fits = isinstance(user, str) and user and set(found) <= {"user", "scopes"}
    if not fits or ("scopes" in found and not (isinstance(scopes, (list, tuple, set, frozenset))
                                               and all(isinstance(s, str) and s for s in scopes))):
        return found, None
    return user, None if scopes is None else frozenset(scopes)


async def _asgi(respond, scope, receive, send):
    """Answer one ASGI request. The body is read to its end, so that the connection can be used again, and what a
    caller who hangs up was trying on the sample data is stopped."""
    if scope["type"] != "http":
        raise GraftError(f"Graft answers HTTP requests, not {scope['type']}. Mount it at a path of its own, like /mcp or /graft")
    headers = {}
    for key, value in scope["headers"]:
        key, value = key.decode("latin-1").lower(), value.decode("latin-1")
        headers[key] = f"{headers[key]}, {value}" if key in headers else value
    ended = asyncio.Event()

    async def body(most):
        parts, size = [], 0
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                raise ConnectionError("the caller hung up")
            part = message.get("body", b"")
            size += len(part)
            if size <= most:
                parts.append(part)
            if not message.get("more_body"):
                ended.set()
                return b"".join(parts) if size <= most else None

    async def hung_up():
        await ended.wait()
        while (await receive())["type"] != "http.disconnect":
            pass

    answering, gone = asyncio.ensure_future(respond(scope["method"], headers, body)), asyncio.ensure_future(hung_up())
    try:
        await asyncio.wait({answering, gone}, return_when=asyncio.FIRST_COMPLETED)
        if not answering.done():
            return
        try:
            response = answering.result()
        except HungUp:
            return
    finally:
        answering.cancel()
        gone.cancel()
    await send({"type": "http.response.start", "status": response.status, "headers": [
        (k.encode("latin-1"), v.encode("latin-1")) for k, v in {**response.headers, "content-length": str(len(response.body))}.items()]})
    await send({"type": "http.response.body", "body": response.body})


class _Handler(BaseHTTPRequestHandler):
    """One request per connection: read its headers, have the app's event loop answer, close."""

    protocol_version = "HTTP/1.1"
    server_version = "graft"
    sys_version = ""

    def setup(self):
        super().setup()
        self._late = threading.Timer(REQUEST_SECONDS, self._hang_up)
        self._late.daemon = True
        self._late.start()

    def finish(self):
        self._late.cancel()
        super().finish()

    def _hang_up(self):
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def log_message(self, *args):
        pass

    def __getattr__(self, name):
        if name.startswith("do_"):
            return self._respond
        raise AttributeError(name)

    def _respond(self):
        self.close_connection = True
        headers = {}
        for key, value in self.headers.items():
            key = key.lower()
            if key not in headers:
                headers[key] = value
            elif key not in ("authorization", "content-type"):
                headers[key] += f", {value}"
        length = headers.get("content-length", "0")
        sized = "transfer-encoding" not in headers and re.fullmatch(r"[0-9]{1,15}", length)
        self._left = int(length) if sized else 1
        if self.path.split("?")[0] != "/mcp":
            return self._write(Response(404, {"content-type": "text/plain"}, b"This server answers at /mcp\n"))
        if not sized:
            return self._write(Response(411, {"content-type": "text/plain"}, b"Send the body with one Content-Length\n"))

        def read(most):
            if self._left > most:
                return None
            body = self.rfile.read(self._left)
            if len(body) < self._left:
                raise ConnectionError("the request ended early")
            self._left = 0
            self._late.cancel()
            return body

        async def body(most):
            return await self.server.loop.run_in_executor(self.server.readers, read, most)

        try:
            asked = asyncio.run_coroutine_threadsafe(self.server.respond(self.command, headers, body), self.server.loop)
            while True:
                try:
                    response = asked.result(timeout=0.5)
                    break
                except TimeoutError:
                    if self._hung_up():
                        asked.cancel()  # what it started on the sample data is stopped
                        return
        except (HungUp, CancelledError):
            return
        except Exception:
            response = Response(500, {})
        self._write(response)

    def _hung_up(self) -> bool:
        """Whether the caller closed the connection, once its whole body is read."""
        if self._left:
            return False
        try:
            if not select.select([self.connection], [], [], 0)[0]:
                return False
            return self.connection.recv(1, socket.MSG_PEEK) == b""
        except (OSError, ValueError):
            return True

    def _write(self, response: Response):
        self.send_response_only(response.status)
        for key, value in {**response.headers, "content-length": str(len(response.body)), "connection": "close"}.items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(response.body)
        if self._left:
            self._let_go()

    def _let_go(self):
        """The body wasn't read: give the caller a moment to read the answer before the connection is cut."""
        try:
            self.wfile.flush()
            self.connection.shutdown(socket.SHUT_WR)
            self.connection.settimeout(1)
            for _ in range(64):
                if not self.connection.recv(65536):
                    break
        except OSError:
            pass


class _Server(ThreadingMixIn, TCPServer):
    allow_reuse_address = True
    allow_reuse_port = False
    daemon_threads = True
    request_queue_size = 128

    def __init__(self, at, respond, loop):
        self.respond = respond
        self.loop = loop
        self.readers = ThreadPoolExecutor(CONNECTIONS, "graft-serve")
        self._open: set[socket.socket] = set()
        self._changing = threading.Lock()
        if ":" in at[0]:
            self.address_family = socket.AF_INET6
        super().__init__(at, _Handler)

    def verify_request(self, request, client_address):
        with self._changing:
            if len(self._open) >= CONNECTIONS:
                return False
            self._open.add(request)
            return True

    def shutdown_request(self, request):
        with self._changing:
            self._open.discard(request)
        super().shutdown_request(request)

    def handle_error(self, request, client_address):
        pass

    def hang_up(self):
        with self._changing:
            for request in self._open:
                try:
                    request.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass


class Served:
    """A surface being served: `url`, `port`, and `await close()`."""

    def __init__(self, server: _Server, listen: str):
        self._server = server
        self.port = server.server_address[1]
        self.url = f"http://{f'[{listen}]' if ':' in listen else listen}:{self.port}/mcp"
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True).start()

    async def close(self) -> None:
        def stop():
            self._server.shutdown()
            self._server.server_close()
            self._server.hang_up()
            self._server.readers.shutdown(wait=False)
        await asyncio.get_running_loop().run_in_executor(None, stop)


async def serve(surface: Surface, *, dev, port: int = 8484, listen: str = "127.0.0.1", **options) -> Served:
    """Serve a surface to its users' agents over MCP, at /mcp, on this event loop. Put TLS in front before listening on
    anything but this machine: sign-in headers are as good as passwords.

    Takes endpoint()'s options, with the port (0 for any free one) and the address. Returns an object with `url`,
    `port` and `close()`."""
    respond = endpoint(surface, dev=dev, **options)
    try:
        return Served(_Server((listen, port), respond, asyncio.get_running_loop()), listen)
    except OSError as error:
        raise GraftError(f"Port {port} is in use. Pass another, like --port {port + 1}" if error.errno == errno.EADDRINUSE
                         else f"Can't listen on {listen}:{port}: {error}") from None
