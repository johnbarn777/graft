# Graft for Python

A Python host SDK for the Graft Protocol `graft/0.3`. It passes the same
conformance suite as the Node SDK, and runs features in the same engine: the
`quickjs.wasm` here is byte-for-byte the QuickJS WebAssembly build the Node
SDK loads, driven through [wasmtime](https://pypi.org/project/wasmtime/).
Features are JavaScript in every host, so a feature written against a Node
host runs unchanged here.

```python
import asyncio, graft

notes = graft.surface(
    name="Notes",
    capabilities={
        "notes.list": {"does": "List the user's notes.", "scope": "notes:read",
                       "run": lambda input, who: db.notes_for(who.user)},
    },
)

async def main():
    feature = await notes.install(source, user="ana", grant=["notes:read"])
    print(await feature.run("Count my notes"))

asyncio.run(main())
```

Then give `notes.describe()` (GRAFT.md) to whoever writes the feature, person
or agent. It's the same document the Node SDK renders.

## Setup

Python 3.11 or later (tested on 3.13 and 3.14), and one dependency:

```bash
python3 -m venv python/.venv
```

```bash
python/.venv/bin/pip install wasmtime
```

## Commands

```bash
python/.venv/bin/python python/conformance_runner.py
```

```bash
python/.venv/bin/python -m unittest discover -s python/tests
```

```bash
python/.venv/bin/python examples/notes/demo.py
```

The first prints the conformance report. The second runs the conformance
suite, the Node-parity checks, the security-review regressions and the
broken-SDK harness (about two minutes). The
third is the notes demo with a Python host; it checks that GRAFT.md and
graft.json match the Node host's.

## The API, next to Node's

| Node | Python |
| --- | --- |
| `surface({ name, capabilities, canGrant, ... })` | `graft.surface(name=..., capabilities=..., can_grant=..., ...)` |
| `await s.install(source, { user, grant, name, origin, limits })` | `await s.install(source, user=..., grant=..., name=..., origin=..., limits=...)` |
| `feature.hash`, `feature.origin`; audit `featureHash` | `feature.hash`, `feature.origin`; audit `feature_hash` |
| capability `input`: a flat shape, a JSON Schema, or a zod schema | `"input"`: a flat shape, a JSON Schema, or a Pydantic model class |
| `await s.restore()`, `await s.sync(user)`, `await s.kept(user)`, `await s.inspect(source)` | the same |
| `await s.uninstall(id, { user })`, `await s.forget(user)` | `await s.uninstall(id, user=...)`, `await s.forget(user)` |
| capability `label`, `explain: (input, who) => text` | `"label"`, `"explain"`: the same (may be async) |
| capability `effect: "destructive"`, `approve: ["destructive"]` | `"effect": "destructive"`, `approve=["destructive"]` |
| `await s.approvals(user)`, `await s.approve(id)`, `await s.deny(id)` | the same; fields in Python style (`feature_id`, `expires_at`) |
| `await s.emit(event, payload, { user })` | `await s.emit(event, payload, user=...)` |
| `s.cause()`, `await s.causedBy(cause, fn)` | `s.cause()`, `with s.caused_by(cause):` |
| `timeZone: "Europe/Paris"` or `(user) => zone` | `time_zone="Europe/Paris"` or `lambda user: zone` (may be async) |
| `before: {...}`, `await s.before(action, payload, { user })` | `before={...}`, `await s.before(action, payload, user=...)` |
| `await s.tick()`, `s.describe()`, `s.contract` | the same |
| `s.commands(user)`, `s.features(user)`, `s.auditLog` | `s.commands(user)`, `s.features(user)`, `s.audit_log` |
| `secrets: {...}`, `secretStore` | `secrets={...}`, `secret_store=...` |
| `await s.setSecret(user, name, value)`, `await s.secrets(user)` | `await s.set_secret(user, name, value)`, `await s.secrets(user)` |
| `await feature.run(command, input)` | the same |
| `authenticate: (headers) => user` or `{ user, scopes }` | `authenticate=lambda headers: user` or `{"user": ..., "scopes": [...]}` (may be async) |
| `endpoint(s, { dev })`, for a web `Request` or Node's `(req, res)` | `graft.endpoint(s, dev=...)`, an ASGI app (`app.mount("/mcp", ...)`), or `await respond(method, headers, body)` for `.status`, `.headers`, `.body` |
| `panel(s, { user, log, mcp })`, for a web `Request`, Node's `(req, res)`, or `{ method, url, headers, body }` | `graft.panel(s, user=..., log=..., mcp=...)`, an ASGI app (`app.mount("/graft", ...)`) whose `user` gets the ASGI scope, or `await respond(method, path, headers, body, request)` |
| approval `run` | the same |
| `await s.installRequests(user)`, `await s.approveInstall(id, { user })`, `await s.denyInstall(id, { user })` | `await s.install_requests(user)`, `await s.approve_install(id, user=...)`, `await s.deny_install(id, user=...)` |
| `npx graft serve` with `graft.serve.js` | `python -m graft serve` with `graft.serve.py` |
| `feature.giveBack({ why, request })` | `feature.give_back(why=..., request=...)` |
| `limits: { ms, memoryMB, calls }` | `limits={"ms": ..., "memory_mb": ..., "calls": ...}` |
| capability `run(input, { user, feature, featureId })` | `run(input, who)` with `who.user`, `who.feature`, `who.feature_id` |
| `throw new Error(message)` reaches the feature | `raise graft.CapabilityError(message)`, or a bare `Exception(message)` |

Python-specific choices:

- **Async.** `install`, `emit`, `before`, `tick` and `run` are coroutines, for
  `asyncio`. A capability's `run` and the `can_grant` policy may be plain
  functions or coroutines.
- **Errors.** Everything the host should show or log raises
  `graft.GraftError`, with a message that names the fix. Any capability
  exception other than `CapabilityError` or a bare `Exception`, or a bare one
  raised `from` another, reaches the feature only as "internal error"; its
  traceback goes to the audit log.
- **Models.** Pass a Pydantic model class as `"input"`, and `run` gets an
  instance of it. Graft doesn't depend on Pydantic: any class with
  `model_json_schema()` and `model_validate(value)` works, and an exception with
  an `errors()` method says what's wrong with the input.
- **What a feature caused.** `contextvars` tell `emit` and `before` which
  features not to tell. `asyncio.to_thread` keeps them; a thread pool of your
  own does with `contextvars.copy_context().run`.
- **Results** must be JSON-safe: dicts, lists, strings, numbers, booleans,
  None. A set, an arbitrary object, or NaN is an internal error.
- **Time.** `now` returns a `datetime`. A naive one is the host's local time;
  an aware one keeps its own zone for `day`, `month` and `hour`.
- **Store.** A `dict` works, or any object with `get(key)` and
  `set(key, text)`, and optionally `delete(key)`, sync or async. It also
  keeps the list of installs, so use a lasting store and call
  `await s.restore()` at startup to run them again. If several processes use
  one store, it also needs `swap(key, old, new)`: save `new` only if the saved
  text is still `old` (`None`: nothing is saved), in one atomic step, and return
  `True` if it did. `tests/test_processes.py` has one for SQLite.
- **Fetch.** Pass `fetch=async (graft.FetchRequest) -> graft.FetchResponse`
  to route `net.fetch` through your own client. The default uses the
  standard library in a thread, with no redirects and no cookies.
- **One store, one SDK.** Node and Python processes can't share a store.
- **Scheduling.** With `schedule=True`, the once-a-minute clock starts with
  the first `restore` or `install` (which run inside your event loop). `close()` stops it.

## How the sandbox works

`graft/_quickjs.py` loads `quickjs.wasm` (quickjs-emscripten 0.32,
release-sync) and supplies the 20 imports its emscripten glue would: clock,
heap growth, stdout, and the host-call and interrupt callbacks. Each feature
gets its own wasmtime store and linear memory. That's about 0.6 ms per feature
once the module is compiled, which happens once per process and takes about
65 ms. A stopped feature's store is simply dropped, so pending promises can't
crash the engine.

The imports and exports have minified names, mapped in `_quickjs.py` from the
glue. Upgrading the wasm means regenerating those two tables and the
`WASM_SHA256` pin. `tests/test_sdk.py` checks that the vendored file still
matches the one in `node_modules`.

`QUICKJS-LICENSE` covers `quickjs.wasm` (MIT).
