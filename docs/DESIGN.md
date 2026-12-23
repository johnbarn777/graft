# Design and architecture: build phases and plans

This is the working plan for building Graft. It's written so an agent working
only inside this repo can pick up the next phase without any earlier
conversation. Read it together with:

- [VISION.md](VISION.md): why Graft exists and who it's for. It decides product
  questions.
- [SPEC.md](SPEC.md): the Graft Protocol. It decides behavior. If code and spec
  disagree, fix one of them in the same change.
- [ARCHITECTURE.md](ARCHITECTURE.md): the three nouns and the trust model of
  the reference SDK.
- [conformance/README.md](../conformance/README.md): how compatibility is
  proven.

## 1. Where things stand (December 2026)

| Area | State | Evidence |
| --- | --- | --- |
| Reference Node SDK | Graft Protocol `graft/0.3` draft: 0.2 plus command input shapes, host-held secrets, before hooks, per-user time zones, install provenance, restarts, approval, and surface versions with deprecations and `graft migrate`; developer mode (`graft try`, and `graft mcp` for agents); the real app served to users' agents (`graft serve`); Graft's own surface for extensions | `npm test`: 606 tests, 474 of them conformance cases, on Node 20, 22 and 24; 372 of those cases also pass in a browser page and a web worker |
| Python SDK | Same protocol as Node, same engine file, under wasmtime; `python -m graft try` prints what `npx graft try` prints, and `python -m graft mcp` and `serve` answer what Node's do | `python python/conformance_runner.py`: 474 of 474; `python -m unittest discover -s python/tests`: 85 tests |
| Spec | `graft/0.3` draft, sections 1–14; all 4 0.3 items done and each proven by a fresh-agent build; developer mode in section 10, also over MCP; Graft's own surface in section 11; versions in section 12; serving a surface in section 13; screens in section 14 | [SPEC.md](SPEC.md) |
| Conformance suite | 474 language-neutral JSON cases with a Node runner and a Python runner | Both SDKs pass all 474, under any machine time zone (last checked at 439 cases, under UTC, UTC+14 and UTC−3:30). Deliberately broken copies are caught: every one of Node's ad hoc sets (`graft serve`'s now 90 of 90), 422 of 422 for Python (a standing test, `python/tests/test_mutations.py`) |
| Proof of concept on a real app | Actual Budget, through its official API with no fork. 7 real backlog requests built by agents from GRAFT.md alone, then 3 more fresh-agent builds on 0.3 (#9362 v2, #8768 v2, #9400) one with approval (#5651 v2), one with `graft try` from GRAFT.md alone (#9362 v3), and one over `graft mcp` with no files at all (#8567 v2); two fresh agents' extensions over `graft mcp --extensions`, one of them an install check; two features moved across a breaking surface version by fresh agents, from `graft migrate`'s brief; one feature built, approved and run on a served budget by an agent with only a URL and a token (#8598) | `node examples/actual-budget/verify.js`: 25 of 25 checks pass, 4 of them for Actual's extensions; [RESULTS.md](../examples/actual-budget/RESULTS.md) |
| Security reviews | Four independent reviews, the last of `graft serve` after its builder's own (5 findings fixed, phase 9b): `graft serve`'s found 5 real ones and no sign-in bypass (see 9b), v0 found 10 issues, 0.2 found 6 and no network bypass, the Python SDK found 6 real ones (an instance leak, an unchecked `malloc`, capability calls cancelled mid-flight, a header-name bypass shared with Node, unbounded log levels, unbounded fetch threads). All fixed, each with a regression test or case | `test/graft.test.js`, `test/builtins.test.js`, `python/tests/test_hardening.py` |
| Second host | Karakeep, opened by a fresh agent in 18 minutes, then moved to the release candidate and its ready-made screens; reminders (#705) built on it by another agent. Also tried beside an unchanged Karakeep, over its API and webhooks: a trial in `examples/karakeep/beside/`, not a supported way to run Graft | [Results](../examples/karakeep/README.md) |
| Linux | `v0.3.0-rc.2` in Debian 12 containers on 2026-12-23 (Node 22.24, Python 3.12.16). **ARM:** 606 Node tests, 84 Python tests with none skipped, 422 broken copies caught. **Intel, under Rosetta:** the same tests, without the broken copies. On rc.1, ARM also passed Actual's 25 checks and the notes demo, and Intel failed three tests with limits of 300 to 500 ms. Two were a flaw: in Python the engine's one-time compile (90 ms on ARM, 450 ms emulated) counted against the first feature's `ms`. The third was a test that assumed a fast start. *Unexplained:* on rc.1, in one of several runs, a process died while running the broken copy with its memory cap removed | Containers by Apple's `container` tool; the scripts weren't kept |
| Distribution | **Local only.** `v0.3.0-rc.2` is a local tag (npm `0.3.0-rc.2`, Python `0.3.0rc2`). No GitHub repo, nothing published, nothing sent to any maintainers. **Features are frozen** by the owner's decision of 2026-12-23: phases 11 and 12 wait. What outsiders read first: [FOR-MAINTAINERS.md](FOR-MAINTAINERS.md) | — |

Commits so far, oldest first:
- v0;
- the spec and strategy;
- the Actual proof of concept with give-back;
- Protocol 0.2;
- the 0.2 review fixes and depreciation v2;
- the conformance suite;
- this design doc;
- the Python SDK, with the memory-limit fix in both SDKs;
- command input shapes (0.3, item 1);
- host-held secrets (0.3, item 2);
- `"*"` keeps the grants listed next to it;
- before hooks (0.3, item 3);
- per-user time zones (0.3, item 4);
- the 0.3 fresh-agent rebuilds on Actual, and the fixes they led to;
- a hash and origin for every install, in every audit entry;
- installed features that survive a restart (`restore()`);
- a person's yes for single destructive calls (`effect`, `approvals()`);
- a fresh-agent build of #5651 with approval, and the fixes it led to;
- developer mode for every host: `graft try` in both SDKs (phase 7);
- `graft new`, the feature template as a file;
- a fresh-agent build of #9362 with `graft try` from GRAFT.md alone;
- `graft try --call`, and the fixes for what that build found;
- developer mode over MCP: `graft mcp`, with `request_install` for a person to approve;
- what a host prints goes to stderr in `graft mcp`;
- a fresh agent builds #8567 over `graft mcp` alone, and the fixes for what it found;
- Graft on Graft: `extensions`, Graft's own surface, with install checks and audit export (phase 8);
- `graft try --extensions`: Graft's own surface gets the app's developer mode, with `--install` and `--app-run`;
- a fresh agent writes an extension over `graft mcp --extensions`, and the fixes it led to;
- a fresh agent writes an install check, and the fixes it led to;
- installs, refusals and uninstalls in the audit log, and reviewed hashes for Install gate (phase 8 done);
- surface versions: deprecations, what `restore()` does after a breaking version, `graft contract` and `graft migrate` (phase 9a's code);
- Actual's surface 2.0, two features moved to it by fresh agents, and the fixes that led to (phase 9a done);
- `graft serve`: the real app over MCP, signed in by the host, with install
  requests a person answers; a fresh agent's #8598 through it, and guides in
  parts (phase 9b);
- the core in a browser and a web worker, and packages with only what a host
  needs (phase 10a);
- several processes on one store: `swap`, a check before every run, saved
  approvals (phase 10b, first part);
- TypeScript types for the public API (phase 10b);
- `input` takes a JSON Schema, a zod schema or a Pydantic model (phase 10b);
- HOST.md, the guide to opening a surface on an app (phase 10b);
- better defaults for what HOST.md had to warn hosts about: loops, stopped
  features, `inspect`, replacing by name, narrow keys, and an endpoint that
  mounts anywhere (phase 10b);
- ready-made screens: `panel()` and `<graft-panel>`, in both SDKs (phase 10d);
- what the Karakeep trial and a review of the panel found: `forget`, `label` and
  `explain`, `cause()` and `causedBy()`, steps that use earlier results (phase 10e).

## 2. Code map

```
HOST.md          the guide to opening a surface on an app, shipped in the package; test/hostguide.test.js runs its code
src/
  index.js       public entry: surface(), SPEC, serve(), endpoint(), panel()
  browser.js     the same entry in a browser, where serve(), endpoint() and panel() say they need Node
  index.d.ts     the public API's types, by hand: change them with the code (test/types.test.js)
  saved.js       every read-then-write on the host's store: one at a time, and with swap across processes
  sha256.js      hashes in plain JavaScript, the same in Node and browsers
  cause.js       which features caused what is happening now, and its caller's scopes; async-context.js (and .browser.js)
                 is the AsyncLocalStorage under it, or its absence
  read-source.js, read-source.browser.js   reading a feature from a file, and why a browser can't
  stdio.js       graft mcp's transport over stdin and stdout
  surface.js     Surface (install, emit, tick, call checks, audit) and Feature (run, giveBack, uninstall)
  sandbox.js     one feature's runs, on the app's thread: which calls are allowed, their causes, limits, stops, starting afresh
  cell.js        one QuickJS WebAssembly instance: does a job, and gives back the calls, logs and result as strings
  lanes.js, worker.js   the threads instances are entered from, and moving instances between them; lanes.browser.js has none
  builtins.js    time.now, storage.*, net.fetch, secret checks and redaction, scheduled-event clock, limiter
  shape.js       flat input shape checks; forbidden prototype keys; command declarations
  schema.js      a capability's input as its host wrote it: the JSON Schema validator, and zod's schemas through Standard Schema
  schema-text.js a JSON Schema's fields for the version checks, and its text for GRAFT.md
  describe.js    renders GRAFT.md, the agent contract
  devmode.js     graft try: opens the host's devMode, parses steps, runs them, builds and prints the report
  versions.js    what a feature uses of a contract, whether it still fits a newer one, and the graft migrate brief
  mcp.js         the MCP server: graft mcp's guide, try, migrate and request_install, and graft serve's features, run and approvals
  serve.js       graft serve: endpoint() (sign-in, limits, the HTTP rules, for a web Request or Node's request) and serve() (a server around it)
  panel.js       panel(): serves <graft-panel>'s file and the JSON behind it, for the app's signed-in user
  graft-panel.js the <graft-panel> element, one file with no imports; python/graft/ has a copy, and a test compares them.
                 Phase 11 can reuse its h, theirs, box and show, which put values on a page as text
  request.js     an install request as Markdown for a person, with the agent's words kept plain
  devworker.js   runs one try, migrate or install check for graft serve, in a process of its own
  hostfile.js    finds and loads graft.dev.js, graft.serve.js and contracts/
  extensions.js  Graft's own surface on an app: its definition, and what before.feature.install sees
bin/graft.js     the graft command: try, new, guide (--extensions), contract, migrate, mcp and serve; finds the host through graft.dev.js and graft.serve.js
test/            node:test suites; conformance.test.js runs conformance/cases
conformance/     language-neutral cases (JSON), JavaScript runner (run.js for Node, browser/ for a browser), format docs;
                 sqlite-process.js is one host process for test/processes.test.js
python/
  graft/_saved.py, _errors.py, _cause.py   the store as in saved.js, the errors a host sees, and causes with contextvars
  graft/_quickjs.py      the same quickjs.wasm, driven by wasmtime: the emscripten imports, the QTS_* calls
  graft/_sandbox.py, _cell.py, _lanes.py   as sandbox.js, cell.js and lanes.js, with wasmtime on a thread pool
  graft/_surface.py      Surface and Feature, line for line with surface.js
  graft/_builtins.py, _shape.py, _schema.py, _schema_text.py, _describe.py, _devmode.py, _mcp.py, _extensions.py, _versions.py,
         _serve.py, _panel.py, _request.py, _devworker.py, _hostfile.py   as in src/
  graft/__main__.py      python -m graft: as bin/graft.js, finding graft.dev.py
  conformance_runner.py  the Python runner over conformance/cases
  tests/                 the suite, the panel, Node parity (GRAFT.md, graft.json, wasm hash, graft try, graft mcp and graft migrate), broken-SDK harness
examples/notes/  smallest end-to-end demo: one helpful feature, one malicious one (demo.js, and demo.py with a Python host);
                 graft.dev.js and graft.dev.py open its developer mode; panel.js serves it with <graft-panel> (npm run demo:panel)
examples/actual-budget/
  surface.js     12 capabilities over @actual-app/api at 1.1.0, 1 event, scheduling on; next() is the breaking 2.0.0
  host.js        opens a local budget headless; bank-sync simulation
  graft.dev.js   developer mode for graft try: a fresh budget per run, --sync, balances and ntfy after a run; graft.dev.v2.js is the same on 2.0.0
  graft.serve.js the real side for graft serve: a household's budget kept in budget/, signed in by GRAFT_TOKEN
  contracts/     each version's contract, for graft migrate
  verify.js      independent checks of the agent-built features
  features/      agent-written features (evidence: don't edit them to make checks pass)
  extensions/    two extensions on Graft's own surface (install guard, audit export to Datadog) and their GRAFT.md
docs/            VISION, ARCHITECTURE, SPEC, DESIGN (this file),
                 LANDSCAPE, ADOPTION, SHARING, HOSTS
```

## 3. Design

### The layers

```
 Host app (company code)           Graft                                   Feature (agent code)
 ───────────────────────           ─────────────────────────────────       ─────────────────────
 capability.run(input, who)  ◀──   Surface: checks + audit + policy  ◀──   graft.notes.add({...})
 emit(event, payload, {user}) ──▶  per-user, ordered delivery        ──▶   on["note.saved"](p)
 canGrant(user, scope)       ◀──   install + every call (fail closed)
                                   Built-ins: time, storage, net.fetch
                                   Sandbox: QuickJS/WASM, JSON-only bridge
```

Every capability call follows the same path:

1. The feature calls `graft.x(input)`.
2. The sandbox serializes the input to JSON and calls the host with
   `(name, json, refusal?)`.
3. `Surface.#call` checks, in order:
   - a run is active and the call limit isn't exceeded;
   - the capability exists as an own property;
   - it's in the feature's `needs`;
   - its scope was granted, and the policy still allows it;
   - the input is valid JSON with no prototype keys;
   - the input fits the declared shape or schema.
4. The capability runs.
5. The result is serialized to JSON **inside the audited call**.
6. The audit entry is written.
7. The JSON text goes back into the sandbox.

On an error, a refusal or a plain `Error` passes its message through. Anything
else reaches the feature only as "internal error", and the stack goes to the
audit log.

### Invariants

None of these may break. Each has a test or conformance case.

| Invariant | Why | Enforced in |
| --- | --- | --- |
| Only JSON text crosses the sandbox boundary | A host object inside the sandbox is a way out of it | `sandbox.js` bridge; `cases/sandbox.json` |
| No feature runs on the app's own thread, and no instance is entered by two threads at once | A loop would freeze every user's requests; two threads in one instance would corrupt it | `lanes.js`, `_lanes.py`; `cases/sandbox.json`; `test/isolation.test.js`, `python/tests/test_isolation.py` |
| A feature can never do more than its installing user | Graft must not become a privilege escalator | `who` passed to every capability; policy re-checked per call; `cases/calls.json` |
| Policy fails closed: only a literal `true` allows, with a 2 s timeout | Admins' policy services fail, and failure must not grant | `Surface.#allowed`; `cases/install.json` |
| Network access is never granted by `"*"` | "Grant everything" must not quietly include sending data out | `install()`; `cases/install.json` and `cases/network.json` |
| Storage and permissions are keyed by host-assigned identity, never a feature's own name | A malicious feature could otherwise name itself after another and read its data | `storageKey` is a JSON array of user plus install name or source hash; `cases/storage.json` |
| Events and scheduled events go only to the concerned user's features, one at a time, in install order | No cross-user leaks; no races between features | `emit`, `tick`; `cases/events.json` and `cases/schedule.json` |
| Nothing host-side grows without bound | One bad feature must not take down the host | Logs capped at 100, audit capped, request caps of 4 per feature and 32 per surface, idle storage locks dropped |
| A before hook can only stop an action or change the fields the surface allows, and a failing handler never blocks it | A feature must not be able to rewrite what the host does beyond what it was offered, nor jam the host by crashing | `before()` checks each answer against `changes`, skips failures; `cases/before.json` |
| An agent's token can ask, and never answer | Otherwise whoever holds the token grants itself scopes | No served tool calls `approveInstall`, `denyInstall`, `approve` or `deny`; `cases/serve.json` |
| One user's agent can't tell that another user's features exist | Names and errors leak as much as data | Every served lookup filters by the signed-in user first; `cases/serve.json` |
| The screens act only for the app's signed-in user, asked from the app's own pages | They can install and approve, so another site or another user's id must get nothing | `foreign()` and `{ user }` on every action in `panel.js`; `cases/panel.json` |
| What a feature or an agent wrote is shown as text, marked as theirs | Otherwise a feature's name could pass for the app's own word | `theirs` and `box` in `graft-panel.js`, which never parses HTML |
| A secret's value never enters a sandbox | A feature that could read a key could send it anywhere it may reach | Added host-side to one domain's requests only; responses scrubbed; `cases/secrets.json` |
| Every error names the fix | Agents read errors; an error that doesn't say what to do costs another round trip | Review in code review; error-word checks in cases |

### Decisions and their reasons

Change a decision only by updating this list.

1. **One feature language, JavaScript.** Features port across hosts only if
   every host runs the same language. Host SDKs can be any language; they embed
   a JavaScript sandbox.
2. **QuickJS in WebAssembly, one instance per feature, about 3 ms each.** The
   reasons are real isolation, CPU and memory limits, and no native addons.
   QuickJS aborts if a runtime is disposed while promises are pending, so a
   feature with work in flight has its instance abandoned rather than disposed.
   **Every SDK runs the same `.wasm` file** (quickjs-emscripten 0.32,
   release-sync), so limits and language behave identically. Python drives it
   under wasmtime by supplying the emscripten imports itself (phase 5 chose this
   over the `quickjs` C binding: one engine, real memory caps, no native build).
   **The memory limit is a cap on the instance's WebAssembly memory** (16 MB of
   engine plus `memoryMB`), because this build's own QuickJS limit never trips.
3. **Capabilities, not an API mirror.** The company picks seams and keeps its
   core private ("expose, don't open-source"). Capabilities are small,
   per-user, and shaped for agents.
4. **GRAFT.md is the whole API for an agent.** Generated from the surface, so it
   can't drift. Proven in the proof of concept: features were built from it
   alone.
5. **Scheduled events are delivered at most once,** with `previous` in the
   payload and the last period persisted. Exactly-once is impossible to promise
   across crashes. Features keep their own progress in storage, which the
   agent-built depreciation v2 does unprompted.
6. **The network allowlist checks names, not addresses.** It's a documented
   limit: DNS rebinding is only realistic with wildcards on shared suffixes.
   Hosts may inject a `fetch` that blocks private ranges.
7. **Compatibility is proven by data-driven cases, each checked against a
   deliberately broken SDK.** A suite that has never failed proves nothing.
8. **Host-held secrets are declared by the surface, opted into per request,
   and sent as one header to one exact host.** The company decides where each
   key may go, not the feature; a feature must name the secret on each
   request, so nothing is attached by ambient authority. Values live in their
   own `secretStore`, apart from feature storage, so no storage key can ever
   reach them, and hosts can keep them in a vault. Echoes are scrubbed, but
   an API that transforms and returns a key would defeat that, so the spec
   tells hosts to declare secrets only for APIs that don't echo credentials.
9. **Before hooks fail open, and only `changes` can change.** A handler that
   throws, times out or answers wrongly is skipped, so one broken feature
   can't stop a user's imports; stopping takes an explicit `{ veto: reason }`
   that the host can show. Hooks reuse `on` and scopes instead of a fourth
   noun. Graft checks a change's top-level shape; what's inside (each
   transaction) stays the host's to check, as with any input, because only
   the host knows its own rules.
10. **A missing or broken time zone falls back to the app's own.** The zone
    comes from the host's user directory, which can be slow or wrong; a
    feature's dates being off by a few hours is better than time.now failing.
    Names are checked against the tz database, and offsets like `+05:30` are
    refused, because Node's ICU and Python's zoneinfo agree only on names.
    The lookup runs only when needed: for time.now, and for scheduled events
    at install and at each tick, once per user.
11. **Locked platforms through portability, not license reselling.** Reselling
   seats breaches the vendors' terms. Standard surfaces plus adapters are the
   path (VISION.md).
12. **Code nobody has approved never runs in the served app's process.** An
    agent's `try` goes to a process of its own with only sample data, killed
    after 60 seconds. What a person approved runs in the app, as ever.
13. **No sessions, no streams, no `Origin`.** Every served request signs in
    again, so a revoked token stops working at once, and there is no session
    id to steal. Browsers always send `Origin`, and no web page is a client,
    so there is no allowlist to get wrong.
14. **An install request's id only ever means one thing.** Changed code takes a
    new id, so a person can't approve something other than what they read.
15. **A feature isn't told of what it caused, and nor is any feature before it
    in the chain.** Every host had to write this skip, and forgetting it meant a
    feature waiting for itself or an endless loop. Skipping the whole chain,
    not just the last feature, is what stops two features from feeding each
    other. The price: a feature with a `before` hook isn't asked about what it
    caused itself, or what others did because of it. That opens no hole, since
    hooks already fail open and belong to the same user; rules that must hold go
    in `canGrant` or an install check, which causes don't touch.
16. **A cause outlives its call by 10 seconds, then ends.** A call's un-awaited
    work must still carry it, but async context has no end of its own: a timer
    or a connection pool made inside a call would carry it for good, and a
    feature would go deaf to unrelated events. 10 s is a guess that errs towards
    telling features. A caller's narrower scopes travel and end with it; the
    feature's own runs hold them for as long as they last.
17. **Stopped 3 times in a row is stopped for the process.** One stop is often
    a slow app, not a bad feature, so the next run starts afresh. Three without
    one good run between is a loop, and each costs the host up to `limits.ms`
    of CPU. The count isn't saved: a restart is a fair second chance.
18. **A name is one feature.** Installing it again replaces the older in the
    same save as the new, so no process ever sees both or neither. Of two
    installs at the same moment, the newest id stays.
19. **Uninstalling deletes what a feature saved; updating keeps it.** People
    expect "remove" to remove, and data nobody can see or delete is a liability.
    Replacing a feature under its name is an update, so its data stays.
    `forget(user)` does this for everything, and audits only that it happened.
    The app's audit rows stay, because they are the app's. An uninstall first
    marks the install as gone, and takes it off the list last, so one that fails
    at any step can be finished.
20. **Words for people are optional and fall back to the agent's.** `label` is
    one sentence. `explain` runs once, when an approval is first asked for. Its
    text sits next to the exact input and never replaces it, and its failure
    never fails the call.
21. **A cause crosses a queue only if the host carries it.** `cause()` is plain
    JSON saved with the job. Graft can't see queues, and guessing would make
    features deaf to real events. A malformed cause is refused, since ignoring
    it would drop a key's limits.
22. **Developer mode refuses a second surface; it doesn't watch files.** A
    warning about files opened for writing would fire on logs and caches, and a
    warning that is often wrong is ignored. In a browser, which can't follow
    async work, nothing notices a second surface.
23. **Instances move between threads, so a loop costs only itself.** One worker
    per feature costs about 9 MB each, and in a plain pool, ending a looping
    worker takes its neighbours' memory and runs with it. So in Node each
    instance's WebAssembly memory is shared between threads: one bit of the
    module's memory import, changed as it's loaded; the published file is the
    same. Everything about an idle instance is in that memory and two
    pointers. A lane (a worker) enters one instance at a time. When a job
    takes over 10 ms, whoever waits for that lane moves to another, in about
    1 ms. A job 1 s past its deadline has its thread ended, and only its own
    instance is lost. There are at most 8 to 16 lanes, by cores, started when needed, and one
    owner's features take two at most. In Python, wasmtime lets go of the GIL
    and any thread can enter any instance, so a thread pool is enough; the
    epoch stops what the interrupt handler can't.
    If the thread can't start, install fails naming the fix. A quiet fallback
    to the app's thread would bring the freeze back unseen.

## 4. Build phases

### Done

| Phase | What it delivered |
| --- | --- |
| 0. v0 core | Surface, Feature and Grant; QuickJS sandbox; GRAFT.md; notes demo; first security review (10 fixes) |
| 1. Spec and strategy | The Graft Protocol `graft/0.1`; VISION (developer mode, agent-centric, portability); ARCHITECTURE |
| 2. Real-app proof | The Actual Budget surface. An agent built 6 backlog features from GRAFT.md in 21 dev-mode runs. Developer mode (`try.js`), give-back proposals, independent `verify.js` |
| 3. Protocol 0.2 | `time.now`, per-feature storage, granted `net.fetch`, scheduled events; second security review (6 fixes); depreciation v2 rebuilt on scheduled events by a fresh agent |
| 4. Conformance suite | 86 JSON cases, Node runner, format docs; 12 of 12 deliberately broken SDKs caught; found and fixed a leaky-error bug |
| 5. Python host SDK | `python/`: the same API in Python style over the same `quickjs.wasm` under wasmtime. Passes all 87 cases (on Python 3.13 and 3.14); 26 of 26 broken copies caught by a standing test; the notes demo's Python twin prints the same refusals, and GRAFT.md and graft.json are byte-identical to Node's. Found a real bug in both SDKs: the memory limit never tripped (a feature could use 2 GB). Fixed by capping WebAssembly memory, with a new conformance case that fails on the old Node sandbox. An independent review of the Python SDK found six more issues, all fixed; one, header names like `"Cookie\n"` passing the blocklist, was in Node too and now has a case |

### Next, in recommended order

Every phase ends with:
- `npm test` green, and the Python tests green;
- the conformance suite green on both SDKs;
- for behavior changes, new conformance cases, each checked against a
  deliberately broken SDK;
- the spec and the generated GRAFT.md files updated;
- one local commit.

#### What phase 5 settled

Kept here for the next SDK (Go, Rust…), which will hit the same questions:

- **Sandbox route:** run the same `quickjs.wasm` under the language's
  WebAssembly runtime and supply the ~20 emscripten imports yourself
  (`python/graft/_quickjs.py` is the map). Don't bind QuickJS natively.
- **Interpretations recorded in SPEC.md:** the memory cap (4.4); what counts as
  a "plain error" per language and the non-JSON results, NaN included (6);
  `featureId` spelled in the host language's style (6).
- **Matching details that cases forced:** name the *last* forbidden key found
  (post-order, like `JSON.parse`'s reviver); write JSON the way
  `JSON.stringify` does (no spaces, non-ASCII kept) for storage keys and byte
  quotas; normalize fetched URLs the way WHATWG `URL.href` does (lowercase
  host, trailing dot kept, default port dropped).
- **Still open:** a timing-free CPU-limit case, and a Python-side
  `graft try` (folds into phase 7).

#### Phase 6: Graft Protocol 0.3 (done: the four items below and the three in the 2026-12-09 table, then a fresh-agent build with approval, #5651 v2, and the fixes for what it found)

Candidates are the open questions in SPEC.md. Do them in this order, because it
follows the friction agents actually hit:

1. **Command input shapes. Done.**
   A command may be `{ does, input, run }`. Install checks the declaration,
   every run checks the input against the shape read at install, and
   `commands(user)` lists `does` and `input` for a form. A plain function still
   works and takes any input. Spec: section 3, Commands. Cases:
   `cases/commands.json` (13). Each case fails against at least one of 10
   broken Node SDKs, and 4 Python mutations guard it for good. `try.js` prints
   each command's shape. Fresh-agent proof: #9362 v2 (RESULTS.md).
2. **Host-held secrets. Done.**
   The surface declares `secrets` (`{ domain, does, header?, prefix? }`); the
   user stores values with `setSecret` (Python `set_secret`), kept in a
   separate `secretStore`; a feature declares `secrets`, the user grants
   `secret:<name>` (never by `"*"`), and `net.fetch({ ..., secret })` gets the
   header added for that exact domain only, with echoes in the response
   replaced by `[secret]`. Spec: section 8, Secrets. Cases:
   `cases/secrets.json` (20). Each case fails against at least one of 20
   broken Node SDKs; 7 Python mutations guard the security rules for good. A
   Python test renders GRAFT.md and graft.json for a surface with secrets in
   both SDKs and compares them. Found on the way and fixed in its own commit:
   `grant: ["*", "net:x"]` dropped the explicit `net:` grant, because `"*"`
   replaced the list (both SDKs; `cases/install.json` now guards it).
   Fresh-agent proof: #9400 attention alerts through ntfy (RESULTS.md).
3. **Before hooks. Done.** The
   surface declares `before: { name: { means, scope?, changes? } }`; features
   listen with `on["before.<name>"]` and answer nothing, `{ change }` (only the
   fields in `changes`) or `{ veto: reason }`; the host calls
   `before(name, payload, { user })` and acts only if `vetoed` is null, with
   the returned payload. Handlers run per user, in install order, each seeing
   earlier changes; the policy is re-checked; failures are skipped. Spec:
   section 7, Before hooks. Cases: `cases/before.json` (15). Each case fails
   against at least one of 17 broken Node SDKs; 6 Python mutations guard it
   for good. Actual's `bankSync` asks `before.transactions.import` first and
   checks changed transactions itself (bank-import fields only, none added);
   a scratch feature filed "STARBUCKS 09876" under the existing "Starbucks"
   payee before import. Fresh-agent proof: #8768 v2 creates no payee at all
   (RESULTS.md).
4. **Per-user time zones. Done.**
   `surface({ timeZone })` (Python `time_zone=`) takes one IANA name or a
   function `(user) => name`. `time.now` and scheduled events use the user's
   zone (each user's `every.day` fires at their midnight); payloads carry
   `timeZone`. If the lookup fails, takes over 2 s, or returns nothing or an
   unknown name, the app's own zone is used. A zone change never re-fires a
   period. Spec: section 8, Time. Cases: `cases/timezones.json` (9), passing
   under any machine zone. Each case fails against at least one of 13 broken
   Node SDKs; 5 Python mutations guard it for good. Fresh-agent proof: #9400
   sends its daily digest at the user's 9:00; that agent found `time.now` had
   no local hour, now added.

**Done when:** each item has spec text, a reference implementation,
conformance cases checked against broken SDKs, and is used by at least one
Actual feature rebuilt by a fresh agent from GRAFT.md alone, with its friction
recorded in RESULTS.md.

#### Phase 7: Developer mode for every host (done, with the fixes for what its fresh-agent build found)

**Goal:** what Actual's own `try.js` did for Actual, every host gets for free.

1. **The shared runner. Done.** A surface takes `devMode` (Python
   `dev_mode`): a function that opens a fresh copy of the app and returns
   `{ surface, user, actions?, show?, close? }`, a new surface over sample
   data. `graft try` (`bin/graft.js`; `python -m graft`) finds the host
   through `graft.dev.js` or `graft.dev.py`, installs the feature for the
   sample user and runs the steps in the order given, on the same data:
   commands (`--run`), `--emit`, `--before`, `--tick` (that hour in the user's
   zone; later steps keep the clock), and the host's own steps (`--sync`).
   `--approve` and `--deny` answer as the user and rerun. After the steps it
   shows the host's sample data (Actual: balances, simulated ntfy
   notifications), the log and the calls, and ends with `OK` or `FAILED`;
   exit 1 on any failure, including the host's own check (`ok: false`).
   `--json` gives the same report, which both SDKs build and print the same
   way. `graft guide` prints GRAFT.md, which gained "Trying a feature" when a
   host has a developer mode; the contract gained `devMode`. Spec: section
   10. Cases: `cases/devmode.json` (24). Each case fails against at least one
   of 32 broken Node SDKs; 9 Python mutations guard it for good; a Python
   test runs both CLIs on the notes example and compares their output. Both
   examples use it, and `try.js` is deleted. The two things agents asked for
   are in: several steps in one run, and the outcome after it. Found on the
   way: Python's GRAFT.md had lost a sentence on before hooks that Node has;
   fixed, with a parity test over before hooks, approval and dev mode.
2. **`graft new <file.js>`. Done.** It writes the template from the host's
   GRAFT.md (its first `js` block, so the two can't drift), named after the
   file, never over an existing file, and prints the `graft try` command that
   runs it as it is, granting the template's network domain and secret.
   GRAFT.md's "Trying a feature" names it. Cases: 2 more in
   `cases/devmode.json` (26), each failing against at least one of 4 more
   broken Node SDKs; 1 more Python mutation; both CLIs write the same file.
3. **Fresh-agent proof. Done.** An agent with GRAFT.md and the request alone
   rebuilt #9362 (v3) with `npx graft try` in 12 runs; its first run of the
   feature worked, and a new `verify.js` check passes (16 of 16), including
   the default path the agent couldn't reach. Ordered steps let it defer,
   rerun and undo in one command. What it found, and what was done
   (RESULTS.md has the detail):
   - It couldn't see the sample data beyond balances, set any up, or check
     the outcome (Actual's budget months) without a scratch "Check" command.
     `graft try --call <capability> ['{...}']` now calls a host capability
     as the sample user (no feature, grant or approval; input checked), in
     order with the other steps. Actual's dev mode gained `--add-account`.
   - GRAFT.md now says a bare command must come right after the file, that
     an expected error still fails the run, and that a command with nothing
     to do returns a message (SPEC 3, Commands).
   - Actual's surface (0.3.1): `transactions.add` returns the id; `cleared`
     defaults, empty notes, uncategorized rows and overspending carry-over
     are stated.
   - Cases: 3 more in `cases/devmode.json` (29), each failing against at
     least one of 7 more broken Node SDKs (43 for dev mode); 7 more Python
     mutations (85); the CLI parity test covers `--call`.
   - Still open: ids change between runs, so an id input can't be given on
     the command line.

**Done when:** the Actual and notes examples use the shared runner, `try.js`
is deleted, and a fresh agent has used it from GRAFT.md alone. All three are
done.

#### Developer mode over MCP (done; moved ahead of phase 8 by the 2026-12-09 table)

`graft mcp` (`src/mcp.js`, `python/graft/_mcp.py`) serves the host's
developer mode as an MCP server over stdio, with no SDK dependency: JSON-RPC
2.0, one message per line (SPEC 10, Over MCP).
- **Three tools.**
  - `guide` returns GRAFT.md.
  - `try { code, args }` is `graft try`, with `args` exactly the command line
    after the file, so GRAFT.md's instructions apply unchanged. It returns the
    report as text and as `structuredContent`, with `isError` when the run
    failed.
  - `request_install { code, grant, why }` checks that the feature installs on
    the sample data. It then saves the code and a request for exactly the
    scopes the feature uses, whatever it was tried with, in `graft-requests/`
    next to `graft.dev.js`, as Markdown for the person.
- **Why a request and not an install.** The server runs apart from the app and
  only has sample data. Only a person approves scopes, the host's usual way,
  so nothing an agent sends can widen a grant. No new noun and no new surface
  option was needed: `save` is the command line's, and the conformance
  runners pass their own.
- **Evidence.**
  - `cases/mcp.json` has 14 cases, each failing against at least one of 19
    broken Node copies.
  - There are 19 more Python mutations, 104 in all.
  - `test/mcp.test.js` drives the real command over stdio.
  - A parity test checks that both CLIs answer a 15-message session the same
    way, byte for byte, and write the same files.
  - A fresh Claude Code process with only the three tools built Actual #8567
    (v2) and filed its request, in 8 calls and 1.6 minutes. The saved code
    passes an independent check with just the two scopes it asked for
    (RESULTS.md).
- **What that build changed.**
  - `try` clips any value over 4,000 characters of JSON. A list of every
    transaction had overflowed Claude Code's limit for a tool result.
  - The request lists each call as a bullet under its scope.
  - Actual 0.3.2: `transactions.add` refuses an unknown account id, and
    developer mode gained `--add-transaction`, which takes names.
- **Still open.**
  - A step can't use an earlier step's result (ids change between runs).
    Actual works around it with steps that take names.
  - The request is a file. A host with its own inbox would watch the folder,
    or call `requestOf` itself.
  - Serving the real app over MCP, with a person's sign-in, stays in phase 9.

#### Phase 8: Graft on Graft (done: install checks, audit export and installs in the audit log)

**Goal:** Graft opens a surface on its own tooling. Extensions are ordinary
sandboxed features.

**What shipped.** `surface({ ..., extensions: { user } })` (Python
`extensions={"user": ...}`) opens `app.extensions`: a surface named Graft,
built by `surface()` itself from `src/extensions.js` (SPEC 11). `user` is the
one person whose extensions Graft asks and tells, because hooks and events
reach one user's features. The host may pass the surface options that aren't
Graft's definition (network, secrets, policy, stores, limits…); `fetch` and
`now` default to the app's.
- **Install checks:** the before hook `feature.install` (scope
  `features:check`, veto only). Its payload carries the user, name, hash,
  origin, needs with scope and effect, the scopes the feature uses apart from
  the grant, network, secrets, commands, events and the source. A veto
  refuses the install, naming the extension and its reason. A failing check
  is skipped, as any before hook: `canGrant` stays the fail-closed policy.
  Not asked on `restore()`.
- **Audit export:** the event `audit.written` with `{ entries, dropped }`:
  queued after each audit entry, only while an extension listens, sent in
  batches of up to 100, one at a time, without delaying the call; at most
  1,000 wait. `flush()` waits for them. An extension's own calls are audited
  on Graft's surface, so an exporter never exports itself.
- **`features.list`** (scope `features:read`, read): what's installed for a
  user, so a check can see what else the user has.
- **`graft guide --extensions`** prints Graft's surface's GRAFT.md in both CLIs.
- **Trying extensions.** When the app has `devMode`, so does Graft's own
  surface: it opens the app's developer mode and tries the extension on the
  sample copy's Graft surface. `--extensions` on `graft try`, `new`, `guide`
  and `mcp` selects it, so section 10 applies unchanged. Two steps come
  first: `--install` (a feature in the sample copy; shows `Installed` or
  `Refused` and each check's answer) and `--app-run` (one of its commands).
  After those and the app's own steps, what reached `audit.written` is shown,
  and a failed delivery fails the step. Actual's developer mode shows the
  simulated Datadog batches and gained `--down '{"service":"ntfy"}'` (or
  `datadog`). The notes example has an extension too
  (`extensions/reviewed-writes.js`).
- **Installs in the audit log.** While the app has Graft's own surface, an
  install, a refused install and an uninstall (by the host's
  `uninstall(id)` or the feature's own) are audit entries like any call. They
  are kept, passed to `audit` and sent with `audit.written`. `capability` is
  `graft.install` or `graft.uninstall`, and each entry carries:
  - `outcome`;
  - `origin`, as claimed;
  - `grant`, keeping `"*"`;
  - `checks`: each check's answer, so a refusal shows every check's reasons.

  An install that fails section 5's own checks is an error to the caller,
  not an entry. `restore()` writes none. Capability names starting with
  `graft.` are reserved, so an entry can't be mistaken for a call. Without
  Graft's own surface nothing changes.
- **Origin checked without a fetch.** Install gate keeps a list of reviewed
  code hashes in its own storage. The owner imports the list with `Import
  reviewed hashes`, as `"sha256:<hex>"` entries or the lines `shasum -a 256
  *.js` prints in the reviewed repository. A feature that changes the budget
  installs only if its hash is on the list, whatever `origin` it claims. No
  Graft change was needed: a check already sees `hash`.
- **A veto's reason is cut at 500 characters**, and GRAFT.md now says so.
  The new rule's first reason ran past it and lost the fix.
- **One clock, and the app's capabilities in the guide.** The sample copy's
  `now` follows its Graft surface's, so `--tick` moves both, and audit
  entries are stamped with the surface's clock (both SDKs used the machine's
  before). Graft's GRAFT.md lists the app's capabilities, since checks read
  them and `--install` features call them.

**No special case.** The app's surface calls `this.extensions.before(...)` and
`this.extensions.emit(...)`, the same public calls any host makes; extensions
are installed, sandboxed, granted, limited and audited as any feature.

**Evidence.**
- `cases/extensions.json`: 28 cases (10 for trying extensions), plus:
  - one in `calls.json` for the audit clock;
  - one in `provenance.json` for no install entries without extensions;
  - one in `surface.json` for the reserved `graft.` names.

  Each fails against at least one of 46 broken Node copies; 13 of those are
  for installs in the audit log. One copy fed its own exporter's calls back
  to it and never stopped, so it was run with a bound. In Python, 31
  mutations are for extensions, plus one for provenance and one for the
  reserved names: 138 in all. A node:test and a Python test cover a
  feature uninstalling itself (once) and uninstalling a kept install.
- A Python test renders Graft's surface's GRAFT.md and contract in both SDKs
  and runs `graft guide --extensions` in both CLIs; the CLI parity test runs
  `graft try --extensions` on the notes example in both.
- Actual ships four extensions (`examples/actual-budget/extensions/`), and
  `verify.js` checks each against the real budget (21 of 21):
  - **Install guard** (`features:read`, `features:check`, ntfy): refuses
    code the owner blocked by hash and a second copy of code a user has, and
    sends the owner an ntfy notice, with the owner's token, when a feature
    that writes is installed. This is the "flag `transactions:write`" seam.
  - **Audit export** (Datadog's log intake, with the owner's `DD-API-KEY`
    added by Actual): every entry arrives in order; while Datadog is down
    the newest 200 are kept in storage and go with the next batch.
  - **Failing feature alerts**, written by a fresh agent (Opus 5.5) over
    `graft mcp --extensions` alone, from the owner's request: 8 turns, 5
    `try` calls, $0.44, kept unedited. An ntfy notice once a feature fails 3
    times, at most once a day; the check confirms both, and the command.
    What it found is fixed (RESULTS.md, "A fresh agent writes an extension").
  - **Install gate**, an install check by a second fresh agent, also over
    `graft mcp --extensions` alone: features that change the budget must
    come from the reviewed repository, domains must be on the owner's list,
    and nothing may be granted `"*"`. 7 turns, $0.54, kept unedited at
    cb7892e. It led to:
    - `grant` keeping `"*"`;
    - the guide listing the app's domains and secrets, `origin`, the
      effect values, and whose storage an extension uses.

    I then replaced its origin rule with the reviewed-hash list. The check
    confirms each of these:
    - the list starts empty;
    - an import with a bad entry imports nothing;
    - an edited copy claiming the reviewed origin is refused;
    - the reviewed code installs from any origin;
    - Audit export ships all 4 refusals with the gate's reasons, the
      refused code's hash and the claimed origin.

    Details are in RESULTS.md, "A fresh agent writes an install check" and
    "Reviewed hashes instead of origins".

**Still open.**
- Install guard and Audit export are mine. Failing feature alerts is an
  agent's. Install gate is an agent's, except its hash list.
- **Signed hashes are the later upgrade.** Today the owner imports a list of
  hashes, so the list is only as good as that import. The upgrade:
  - the reviewed repository signs each reviewed file's hash with ed25519
    (for example in CI, on merge to main);
  - the gate keeps only the repository's public key, imported once;
  - a feature that changes the budget installs only with a valid signature
    over its exact hash;
  - the signature arrives with the install, so it doesn't depend on the
    claimed `origin`.

  This needs two things Graft lacks:
  - a way to pass a signature with an install (an install option that
    reaches the payload, like `origin`);
  - ed25519 verification inside the sandbox: a built-in, or plain JS. Plain
    JS is slow but needs no new capability.

  It removes the import step, and a leaked list can't be extended.
- Installs on Graft's own surface (the extensions themselves) aren't audit
  entries; only the app's are. The host installs extensions in its own
  code, so its own logs see them.
- Give-back formatters and developer-mode sample data aren't seams yet.
- One user per Graft surface. A team of admins shares that identity.

**Seams**
- Install-time policy checks, for example flag any feature wanting
  `transactions:write`.
- Audit exporters.
- Give-back formatters that file proposals as issues. These need host-held
  secrets from phase 6.
- Developer-mode sample-data providers.

**Done when:** at least two of these seams ship as features under the normal
needs, grants and audit, and nothing in Graft's own tooling needed a special
case.

**Verdict (2026-12-17): holds.** Two seams ship as ordinary features:
- install checks: Install guard and Install gate;
- audit exporters: Audit export and Failing feature alerts.

All four are installed, granted, limited and audited like any feature, and
`verify.js` checks each on the real budget. The app reaches them only
through `before()` and `emit()`, the same public calls any host makes. Two
pieces of Graft code touch the extensions, and neither is a special case:
- the install entries go through the same `#record` as every call;
- the developer-mode observer (`_onExtensions`) only reports to
  `graft try`.

#### Phase 9: Surface versioning, then remote surfaces

> Drafted 2026-12-17, approved as written by the owner 2026-12-19. 9a is done
> (2026-12-19), and so is 9b (2026-12-19).
> The answers to the five questions are at the end.

The old phase 9 named two separate projects: remote surfaces and versioning.
I recommend doing them in order, as 9a and 9b, each with its own
done-when.
- **Versioning comes first.** VISION.md lists breaking changes as a risk
  that "must be solved early". SHARING.md's update and rollback need it.
  It is local, and it can be proven on Actual the way every phase so far
  has been.
- **Remote surfaces come second.** They are larger and mostly a security
  problem (sign-in, transport, who may call what). They are also better
  designed once the contract can say what version it is.

**9a. Surface versioning and `graft migrate`.**

*Goal:* a host can change its surface without silently breaking installed
features. An agent can move a feature to the new version from a brief, and
prove it still works.

What is new, with the smallest addition to each noun:
1. **The host records the surface version at install.** Each install
   already records `hash` and `origin`, and also records the contract's
   `version` (`surfaceVersion`). It shows in `features()`, in
   `features.list` and in audit entries. Authors declare nothing new.
2. **Deprecations in the contract.** A capability, event or before hook may
   say `deprecated: "Use transactions.create; this goes in 2.0"`. GRAFT.md
   marks it. A call still works, and its audit entry carries
   `deprecated: true`, so the owner, or an exporter, can see who still
   depends on it.
3. **A major version bump is checked at `restore()` and install.** If a
   feature was installed under 1.x and the surface is now 2.x, Graft checks
   it against the new contract:
   - needs, events, hooks and input shapes it uses must still exist;
   - if they do, it runs, and the record moves to the new version;
   - if they don't, it is kept but not run, with an error that names what
     is gone and says to run `graft migrate`.

   This follows `restore()`'s rule for failed checks: kept, tried again,
   never silently dropped.
4. **Old contracts are files.** The host commits each released contract
   (`graft contract > contracts/1.4.0.json`, a new CLI verb). Graft reads
   them to compute what changed. Nothing new is passed to `surface()`.
5. **`graft migrate <feature.js>`** (both CLIs, and an MCP tool) writes a
   migration brief for an agent. It contains:
   - the feature's code;
   - the version it was built for;
   - the differences between that contract and the current one, with
     deprecation notes;
   - the `graft try` steps saved with its install request.

   The agent edits the feature and runs `graft try` as usual. Then
   `request_install` asks for the new grant. A person approves it, and the
   update keeps the feature's `name`, so its storage carries over.
   `graft migrate` installs nothing.
6. **Spec:** a new section 12, "Versions", and cases for each of:
   - recording the version;
   - deprecated calls;
   - restore after a major bump, both kept and moved;
   - the migrate brief's contents;
   - the reserved `deprecated` field.

   Each case must fail on broken copies in both SDKs, as always.

*Proof on Actual:*
- cut Actual's surface 2.0, with one capability renamed and one input
  shape changed, for example `transactions.add` → `transactions.create`
  with `amount` in cents;
- a fresh agent, with only `graft mcp` (with `migrate`), migrates two
  installed features that use them;
- `verify.js` runs the migrated features on the real budget;
- `verify.js` checks that the unmigrated ones are kept, not run, and name
  `graft migrate`.

*Done when:*
- a 1.x feature that no longer fits 2.0 is kept and refused at restore,
  naming the fix;
- one that still fits moves to 2.0 untouched;
- a fresh agent migrates two Actual features from the brief alone, and
  `verify.js` passes on them;
- the ten-line example is no longer than before.

**9b. Remote surfaces: the real app over MCP, with a person's sign-in.**

*Goal:* an agent that isn't on the host's machine can do, for a person, what
`graft mcp` does on sample data:
- read the guide;
- try a feature (still on sample data);
- request an install that the person approves;
- run the person's installed features' commands;
- see their waiting approvals.

What is new:
1. **`graft serve`** runs the MCP tools of section 10 over Streamable HTTP,
   plus `features`, `run` and `approvals`, for one signed-in user.
2. **Sign-in is the host's.** `surface({ authenticate })` takes the
   request's headers and returns a user or nothing. Graft refuses
   everything without a user, and never sees a password. There is no
   default: without `authenticate`, `graft serve` doesn't start, and the
   error names the option.
3. **Installing stays a person's act.** Over HTTP, `request_install` still
   only saves a request. Approving one is the host's UI, or a command the
   person runs. An agent's token can never grant.
4. **Features still run in the host's process**, in the same sandbox.
   Features that run outside the host (the old phase 9's second half) wait
   for a real host that asks. They would need the whole capability-call
   path to cross a network, which is a design of its own.
5. **Spec:** a section "Serving a surface". Cases for:
   - no `authenticate`, no server;
   - a missing or wrong token gets nothing;
   - one user can't see or run another's features;
   - `request_install` never installs;
   - approvals answered only by the host.

*Proof on Actual:*
- `examples/actual-budget/serve.js` with a sample token;
- a fresh agent, given only the URL and the token, builds a feature;
- the agent requests its install, and the owner approves it in a script
  standing in for Actual's UI;
- the agent runs the feature's command on the real budget;
- `verify.js` checks what changed.

*Done when:*
- that run works end to end;
- every case above fails against a broken copy in both SDKs;
- a security review of `graft serve` (auth, cross-user access, request
  size limits) finds nothing open.

**The five questions, answered (2026-12-19):**
1. **Order:** 9a, then 9b (owner).
2. **Who declares the version:** the host records it at install; authors write
   nothing new (owner).
3. **Where old contracts live:** committed files under `contracts/` (owner).
4. **9b's scope:** features keep running in the host's process. Running them
   outside waits for a real host that asks: every capability call would cross
   a network, with its own failures, latency and trust questions, and nothing
   in 9b's goal needs it.
5. **Signed hashes:** they stay on the list. Install gate already catches an
   updated feature, since its hash changes, and refuses it until the owner
   imports the new hash. Signing saves only that import, and needs keys,
   rotation and a signing step in someone's repository. Revisit when importing
   by hand becomes a nuisance, or a second person reviews code.

**How 9a was built, where it differs from the draft:**
- **An install also records what it uses** (each capability's scope and input
  shape, each hook's scope and `changes`). `restore()` needs the old shapes
  to see that one narrowed, and a running host has no `contracts/` to read.
  The saved contracts are only for `graft migrate`.
- **Nothing is compared at install,** only at `restore()`: a new install has
  no earlier version on record.
- **"Major" means semver's breaking part,** so before 1.0 it's the second
  number, and a rollback counts too: a kept feature's record isn't touched,
  so it runs again when the host goes back.
- **The shape check is strict on purpose.** It reads declarations, not calls,
  so it refuses a feature whose one lost field it never used. Guessing
  otherwise would let a feature fail halfway through someone's data.
  Reinstalling the same code clears it.
- **`version` must be three numbers,** refused otherwise, since it now decides
  something.

**9a against its done-when:**
- *Kept and refused, or moved untouched:* `cases/versions.json` (30) and
  `verify.js`, on the real budget.
- *A fresh agent migrates two features from the brief alone:* two agents did,
  with only `graft mcp`, and `verify.js` passes 24 of 24 on each one's code.
  Both kept `cleared: true`, a changed default that no shape shows.
- *The ten-line example:* unchanged. `version` was already optional.

**What the proof taught us:**
- **Size is part of an MCP tool's contract.** Clients refused a brief of
  28,557 characters and reports of 14,000 to 16,000. Over MCP the brief now
  leaves out the code it was sent, and a whole report stays under about
  10,000. No agent has worked with the report cap yet.
- **Agents drop a file's last newline,** which changes its hash. A saved
  request is found either way.
- **The last run isn't the best record.** A request keeps the fullest run in
  which every step worked.
- **A changed default is invisible to shapes.** Hosts should name it in the
  deprecation note (SPEC section 12).

**How 9b was built, where it differs from the draft or the draft was silent:**
- **An agent's trial code runs in its own process.** The draft kept features
  in the host's process, meaning ones a person approved. `try`, `migrate`
  and the install check run code nobody has read, so each gets a process
  with only the developer mode, killed after 60 seconds.
- **Both kinds of MCP.** The 2026-07-28 version dropped sessions and
  `initialize`, and names its version in each request. Graft answers it and
  the older ones, with no session in either. Claude Code used the new one.
- **Install requests live on the surface,** in the host's store, not in
  `graft-requests/`. The host lists and answers them in its own UI, through
  `installRequests`, `approveInstall` and `denyInstall`. `graft serve` also
  takes answers typed in its own terminal, which stands in for a UI.
- **`approve` and `deny` take the person answering.** A UI gets ids from its
  user, so passing `user` keeps one person from answering for another.
- **No option to allow an `Origin`.** Nothing has asked for a browser client.
- **The real side is `graft.serve.js`** (the draft said `serve.js`), found the
  way `graft.dev.js` is.

**The security review (2026-12-19)** was done in the session that built it,
not by an independent reviewer. It read both SDKs against sign-in,
cross-user access and size limits, then attacked both running servers:
garbage connections, malformed and deeply nested messages, idle
connections, endless loops, and hang-ups in the middle of a `try`. What it
found is fixed in both SDKs, each with a case and a broken copy:

| Found | Fix |
| --- | --- |
| A user's kept requests could reach 20 MiB of code | 2 MiB for each user in all, denied ones dropped first |
| The steps remembered from `try` had a count limit, but no size limit | 1 MiB |
| Errors from the host's store or files reached agents | Agents hear that the app had a problem; the host's log has the rest |
| An agent's name or reason could pass for Graft's words in a request (Markdown links, code fences, very long text) | Escaped, kept to one line, cut |
| `endpoint()` behind a JSON body parser failed with an unclear error | It names the fix |

**9b against its done-when:**
- *The run works end to end:* a fresh agent with only the URL and a token
  built #8598, Sam approved it in the server's terminal, and the agent ran it
  on the served budget. Sam was played by the session that built this.
  RESULTS.md has the run, and `verify.js` replays it.
- *Every case fails against a broken copy, in both SDKs:* `cases/serve.json`
  (55 now), with 90 broken Node copies and 90 Python ones.
- *The security review finds nothing open:* the five findings above are
  fixed, and so are the five real ones of the independent review below.

**The independent review (2026-12-21)**, by a reviewer that hadn't built
it, against the same threat model, found no way to sign in without a token,
reach another user's features, requests or approvals, or approve anything as
an agent. It found five real problems, each reproduced before it was fixed,
in both SDKs, with a case or a test that fails on a broken copy:

| Found | Fix |
| --- | --- |
| One signed-in `try` could crash the real app: 100 steps of a 4 MB result made the app's process hold 1.4 GB (Node) or 1.75 GB (Python) and stall 2 s, and died at a 300 MB heap. The child sent everything; the parent clipped it | At most 50 steps; a step's big values cut as it finishes, the report cut in the child, and the parent reads at most 4 MiB of the answer. The same run now peaks at 65 MB |
| A feature's error reached `graft serve`'s terminal with its escape codes (Node), so it could clear the screen and print a fake "Installed" or approval prompt | The terminal prints it as a plain line, as Python did; `approveInstall`'s error is one plain line in both, for hosts' UIs |
| A store failure reached the agent through `run` (`EACCES … /srv/private/…`): storage passed the store's own error to the feature | Store failures in storage are the host's: the feature hears of an internal error, the audit log has the rest |
| A `try` kept running for the full 60 s after its caller hung up, holding one of the two slots | The child is stopped on hang-up (`endpoint()` takes a `signal`), and when the server exits; a queued call whose caller left doesn't run |
| Invisible and blank-looking characters (U+061C, U+2800, U+3164, tag characters) survived `plain()`, so an agent could pad its reason into lines that look like Graft's; `&` entities and bare URLs could render as text or links in a host's Markdown | Removed or made spaces; `&`, `@`, `://` and `www.` escaped; a waiting call's input printed to 500 characters |

It also found the child got the server's whole environment, so a token in
it, like the example's `GRAFT_TOKEN`, was within reach of a sandbox escape.
The child now gets only what it needs to run and `GRAFT_DEV_*`. Node checks
header and request timeouts every second instead of every 30.

Left as they were: approval ids start again at `a1` after a restart, so a
host page left open could name a different call by an old id. `approve`
takes the person answering, so it can only be one of theirs. It predates 9b,
and waits on a decision in section 7.

**What the proof taught us:** a guide is an MCP result like any other. At
17,471 characters Claude Code refused it, and the first agent worked blind.
Guides now come in parts, over `graft mcp` too.

Left to the host, and said so in SPEC section 13: TLS, good tokens, limits on
guessing, and lower CPU limits where many people share one machine.

#### Phase 10: Someone else's app

> The owner approved starting 10a on 2026-12-21, and 10b with the two-process
> fix on 2026-12-22. The rest of 10b and 10c are proposed: they were
> revised after reading four real apps (ADOPTION.md, "What adopting Graft takes
> today").

**Goal:** connecting Graft to an app we didn't write is easy, and we have
measured how easy. Everything so far was proven with us as the host.

1. **10a. Ready for a stranger. Done (2026-12-21).** The core runs in a browser
   page and a web worker from the same source: 289 of 289 checks in each
   (Chromium 156; `npm run conformance:browser`). 51 cases that need
   `endpoint()` are left out, because it is Node's. The npm package is 23 files
   and 246 kB, down from 128 and 2.4 MB, and both packages install and run
   outside the repo. Vite and webpack need no settings; esbuild needs
   `emscripten-module.wasm` copied next to its output, and the error says so.
   - *Browser limits:* a page's policy must allow `'wasm-unsafe-eval'`. A
     feature that uses CPU freezes its thread for up to `limits.ms`, so run the
     core in a worker. `net.fetch` obeys CORS, and a redirect fails, because
     browsers hide where it goes.
   - *Not checked:* Firefox, Safari, and Actual's own worker. The browser suite
     is run by hand; `npm test` only checks that no Node code gets in.
   - *Left open:* `quickjs-emscripten` brings four engine builds, and one is
     used. Without `graft-sdk` installed, `npx graft` looks up a package that
     isn't ours. The README links to files the package doesn't ship.
2. **10b. What every host hits.** In this order:
   - **A loop froze every user's requests. Done (2026-12-22),** decision 23.
     *Left:* there are 8 to 16 lanes by the machine's cores, so 4 to 8 users looping
     two features each can still take them all, and others then wait up to
     `limits.ms`; nothing limits how often a user installs a looping feature
     again; a real forked Python server hasn't been tried since. In Python, an
     `asyncio.run` that ends while a call nobody awaited is being answered can
     cost the feature what it held in memory, not what it saved.
   - **Several processes on one store. Done (2026-12-22).** An install, an
     uninstall and an answer in one process hold in the others, simultaneous
     installs all survive, and a scheduled event fires once. 12 new cases, and
     real processes over one SQLite file in both SDKs. Design below. *Not
     checked:* Postgres or Redis, processes on several machines, and Node and
     Python processes sharing one store, which isn't supported (approvals are
     saved in each SDK's own style).
   - **TypeScript types. Done (2026-12-22):** `src/index.d.ts`, one file
     written by hand, since there is no build step. `run`'s input gets its
     type from `input`; what features send back is `unknown` until the host
     checks it. `test/types.test.js` compiles a strict app and checks the
     types against what the code takes and really returns. The app also
     compiles with TypeScript 5.4, 5.9 and 6. With 5.0 Graft's types do too,
     but zod 4.6's own don't. A CommonJS app needs
     `module: nodenext` and TypeScript 5.8, or `import()`. TypeScript is now
     a dev dependency; the package itself still has one dependency.
   - **Schemas a host already has. Done (2026-12-22).** `input` also takes a
     JSON Schema (both SDKs), a zod schema (Node) or a Pydantic model class
     (Python). Graft depends on neither library. Design below. 39 new cases
     and 46 new mutations. In a one-off check, the validator agreed with ajv
     on 31,000 made-up inputs, and both SDKs gave the same answers and text.
     Karakeep's real schemas for creating and updating a bookmark open
     unchanged. A one-off check with Pydantic 2.14 passed too; the tests use a
     stand-in class. *Not checked:* zod's date handling beyond 4.2.0 and 4.6.7.
     *Left open:* a bare `z.date()` with no other choice is refused, so
     Karakeep's schema for listing bookmarks needs one change; fields unknown
     to a schema are refused only at the top level, so zod still drops
     misspelled ones deeper inside; a hook's `changes`, commands' inputs and
     MCP's tool schemas are still flat.
   - **A host guide. Done (2026-12-22):** [HOST.md](../HOST.md), in the npm
     package. `test/hostguide.test.js` runs its files as written around a small
     app: the screens, events, an agent's install request, secrets, the audit
     table, a restart and `graft try`. One-off checks from an installed
     package: better-sqlite3 across two processes, Express, Hono, tRPC, and
     strict TypeScript.
     *Next.js 16.5 works* in `next dev`, `next start` and a standalone build,
     but only with `serverExternalPackages: ["graft-sdk"]`: without it,
     `next build` fails on the engine's file. *Not checked:* the Postgres and
     Redis stores on real servers (they ran on PGlite and ioredis-mock);
     Next.js on serverless hosts or the Edge runtime; Bun and Deno; the Python
     section's code. *Left open:* whether it is enough for a fresh agent
     (10c).
   - **Better defaults for what the guide had to warn about. Done
     (2026-12-22):** a feature isn't told of what it caused; a stopped feature
     starts afresh; a rejecting `audit` callback is ignored; `inspect` and
     `kept`; `install` replaces by name; installs are always audit entries, and
     `internal` marks errors that aren't for users; `authenticate` can narrow a
     request to a key's scopes; plain errors from the system are internal;
     `endpoint()` takes a web `Request`, Node's `(req, res)`, or ASGI in Python.
     Express, Hono and strict TypeScript were checked one-off. *Left open:*
     - causes cross a queue only if the host carries them (`cause()`), never
       cross a client, and don't exist in browsers: Node's `AsyncLocalStorage` has no equal there yet;
     - two features that wait for each other from two separate actions at the
       same moment can still both run out of time, since neither caused the
       other's;
     - a feature stopped 3 times still shows in `features(user)`: only its next
       run says it's stopped;
     - a key without a before hook's scope skips that hook, and the action goes
       ahead unasked;
     - HOST.md is still over 500 lines, not the 450 aimed for: about half is
       code its test runs.
3. **10c. Karakeep, opened by a fresh agent** in a local clone, with only the
   package and the guide. Record time, lines, files touched and friction. A
   second fresh agent then builds one of its real requests. **Done
   (2026-12-22):** 18 minutes to open it, and reminders (#705) built through its
   endpoint in 5, both run in the app.
   [Results, and what to fix](../examples/karakeep/README.md), the first being
   that a looping feature blocks the process.
4. **10d. Ready-made screens (done 2026-12-22, but not tried in another app).**
   `panel(surface, { user, log, mcp })` is one handler to mount at one path, and
   `<graft-panel src="/graft">` one custom element: no framework, no build step,
   no inline script or style. Both SDKs serve the same file.
   - *Sign-in is the app's.* `user(request)` gets the server's own request.
     Every action passes `{ user }`. 20 cases, and 27 Python mutations.
   - *Other sites are refused* by `Sec-Fetch-Site`, or `Origin` against `Host`,
     and an `X-Graft` header no other site can send. No word from the browser
     is a no. Schemes aren't compared, since a proxy that ends TLS hides them.
   - *Shaded text is somebody else's.* Whatever a feature or an agent wrote is
     in a shaded box, and the page says so. An approval's input spells hidden
     characters out, as `U+202E`; over 50,000 characters it can only be refused.
   - *Approvals gained `run`,* the command that asked, to offer it again.
   - *No narrower grant at install:* a feature without a scope it needs is
     refused, so there is nothing to narrow yet.
   - *Found by using it with the keyboard:* a handler set as `el.onkeydown`
     that returns `false` cancels the key. Use `addEventListener`.
   - *Left open:* trying it in Karakeep, then Actual, whose browser host has no
     server to mount it on; a feature stopped 3 times isn't marked; checked in
     Chromium only, and with no screen reader.

5. **10e. What the trial and a review of the panel found (done 2026-12-23, not
   tried again in Karakeep).** The list is in
   [Karakeep's README](../examples/karakeep/README.md); decisions 19 to 22 say
   what was chosen. 30 new cases and 27 new Python mutations. The panel now shows
   a command's whole input before running it again, and matches a question to
   the exact run that asked it.
   - *Changed for hosts:* uninstalling deletes a feature's data; texts say "the
     user", not the id; an approval's `run` is the last command that asked; a
     store without `delete` gets `""`; each storage write reads the store once
     more; in a try's steps, a string like `"$step1.id"` is a reference.
   - *Left out of HOST.md to shorten it:* the encrypting secret store and the
     Postgres store as code, now a sentence each.
   - *Left open:* HOST.md's length, and data that uninstalls before this change
     left behind, which `forget` doesn't find.

The surface generator isn't needed: in 10c, writing the surface was quick, and
the plumbing and screens were what cost.

**Done when:**
- both agents succeed without reading Graft's source;
- Karakeep changes only where the surface plugs in, and independent checks
  pass;
- two processes on one store pass new conformance cases in both SDKs;
- a host gets every screen without writing one.

##### 10b design: several processes on one store

Web and worker processes each build the same surface over one store. The
store is the truth; what a process has loaded is a copy it checks.

1. **One optional store method, `swap(key, from, to)`:** save `to` only if the
   saved text is still `from` (null: nothing is saved), and say whether it
   did. It's one statement in SQL. Every read-then-write goes through it and
   tries again when it lost. Without it, one process must own the store.
   *Rejected:* a lock the host provides (it must expire, and a process that
   stalls past the expiry writes anyway); one process that owns the features
   (every host then needs a way to call it).
2. **Installs are saved per user,** under `["installs", user]`. `["installs"]`
   holds the next id and the users. A process can then check one user's
   features by reading one small text, and an id is never used twice.
3. **Every run first reads that text,** with or without `swap`. A feature that
   is gone from it stops and doesn't run. If the store can't be read, nothing
   runs: like `canGrant`, it fails closed. A run already under way in another
   process may finish, within its limits.
4. **Installs from elsewhere are picked up** by `emit`, `before`, `tick`,
   `restore()` and `sync(user)`, once the process has called `restore()`.
   `commands(user)` and `features(user)` stay synchronous, so a host with
   several processes calls `await s.sync(user)` before them.
5. **A scheduled event is claimed before it fires,** by swapping the last
   period in the store. A process that dies after claiming skips that period:
   at most once, never twice.
6. **Approvals are saved too,** so a yes given in one process lets the call
   through in another, once. `approvals`, `approve` and `deny` become async.
   Nothing is published, so this is the cheapest time to change them.
7. **Still per process:** the audit log, a feature's logs and run counts, and
   the limits on requests at once.

##### 10b design: schemas a host already has

1. **Three ways to write `input`:** a flat shape, a JSON Schema, or the host's
   own schema object. The contract carries JSON Schema for the last two.
2. **Graft checks JSON Schema itself,** with one small validator per SDK and no
   dependency. A keyword it doesn't know is refused when the surface is made.
   *Rejected:* ignoring it, as the JSON Schema spec allows: the host would think a rule
   holds that doesn't.
3. **A schema object checks itself,** so refinements, defaults and conversions
   work, and `run` gets the result. Approvals and everything saved use the raw
   JSON.
4. **The JSON Schema comes from `~standard.jsonSchema.input`,** which zod has
   from 4.2.0. zod 4.0 and 4.1 and `zod/mini` don't have it; the error gives
   the line that works there.
5. **zod's dates.** zod refuses to describe `z.date()`. Graft passes it options
   (`unrepresentable`, `override`) through the same call, so a coerced date
   reads as a string and `z.date()` drops out of a union. A field left with
   nothing is refused at `surface()`, naming it, since every call that used it
   would fail.
6. **Unknown top-level fields are refused** even where the schema would allow
   or drop them, because agents misspell fields.
7. **Versions compare top-level fields by type.** An install saves only those,
   so a big schema doesn't make each run's store check slower.

#### Phase 11: UI slots

Features add buttons, panels and views in named places, described
declaratively and rendered by the host. No feature code runs in the host's UI
thread.

#### Phase 12: Registry and outreach

- A registry for sharing features in a team or org, with review and approval.
- **First contact with maintainers.** Offer Actual the surface and the
  proposals in `examples/actual-budget/proposals/`. **This is outward-facing:
  only with the owner's explicit go-ahead.**

#### Added 2026-12-09: adoption, sharing and hosts

From [LANDSCAPE.md](LANDSCAPE.md), [ADOPTION.md](ADOPTION.md),
[SHARING.md](SHARING.md) and [HOSTS.md](HOSTS.md). Where this differs from the
order above, this is newer.

| Work | Where it goes | Done when |
| --- | --- | --- |
| Installed features survive a restart | Done: `restore()`, `uninstall(id)`, `cases/restart.json` (9) | A restarted host runs them again with the same grants |
| Record a hash and origin per install, also in audit entries | Done: `cases/provenance.json` (6) | An audit entry says which code ran |
| Human approval for single writes (capabilities marked read, write, destructive) | Done: `effect`, `approve`, `approvals()`, `cases/approvals.json` (16); Actual's merges need a yes | The call fails with "waiting for approval" and succeeds on retry. It never waits inside a run |
| `graft try` never touches real data | Done in phase 7: it runs only on the surface `devMode` returns; `cases/devmode.json` | The shared runner only uses sample data |
| MCP server for a surface | Done (developer mode): `graft mcp`, `cases/mcp.json` (15). Serving the real app: `graft serve` (phase 9b), `cases/serve.json` (55) | An agent can read the guide, try and request install; a person approves grants |
| Surface generator from code, OpenAPI or MCP | After phase 10c, if it shows the need | A generated Actual surface is compared with the hand-written one |
| Sharing: `inspect`, install from Git at a commit, update, roll back | Phase 12, before the registry | A second user installs a shared feature with their own grants |
| Second host | Phase 10c: Karakeep, the easiest to connect of the four apps read | One feature built from GRAFT.md alone |
| Rust SDK | After protocol 0.3 settles, or when a real Rust host asks | It passes every conformance case |

## 5. Working agreements for agents in this repo

- **Commands:**
  - `npm test` runs everything, including the conformance cases.
  - `npm run conformance` prints a readable report.
  - `npm run demo` runs the notes demo.
  - `node examples/actual-budget/verify.js` runs the Actual checks, in about
    a minute.
  - Python (after `python3 -m venv python/.venv` and
    `python/.venv/bin/pip install wasmtime`):
    `python/.venv/bin/python -m unittest discover -s python/tests` runs the
    suite, the Node-parity checks and the broken-SDK harness (about a minute);
    `python/.venv/bin/python python/conformance_runner.py` prints the report.
- **Both SDKs move together.** A behavior change lands in `src/` and
  `python/graft/` in the same change, with its conformance case and, for a
  security rule, a mutation in `python/tests/test_mutations.py`.
- **Security-relevant changes:**
  - Add a conformance case.
  - Break the reference SDK the way the case describes, and see it fail.
  - Prefer an independent review agent for new built-ins.
- **Errors say what to do next.** If an agent in the proof of concept was
  confused, fix the contract or the error, not the agent's prompt.
- **Keep HOST.md true.** Change it with the API it describes. A snippet that
  starts with a file name is run by `test/hostguide.test.js`.
- **Regenerate GRAFT.md after surface changes.** `npm run demo` does it for
  notes; `cd examples/actual-budget && npx graft guide > GRAFT.md` does it
  for Actual.
- **Proof-of-concept experiments stay honest.**
  - A fresh agent gets only GRAFT.md and developer mode, and must not read
    `src/`, `surface.js` or `verify.js`.
  - Don't edit agent-built features to make checks pass.
  - Record friction and caveats in RESULTS.md.
- **Ask the owner first** before pushing, creating a GitHub repo, publishing
  packages, or contacting any maintainers. Everything so far is local by
  choice.
- Plain ESM JavaScript with JSDoc, no build step, Node 20 or later. Keep the
  ten-line example ten lines.

## 6. Pitfalls already paid for

- **QuickJS aborts** when a runtime is disposed with pending promises. Use one
  WebAssembly instance per feature, and abandon it, don't dispose it, while
  work is in flight.
- **Actual's `getAccountBalance` excludes future-dated entries.** Pass a cutoff
  date, or sum transactions.
- **Actual computes "today" from the real clock,** so simulated time in
  developer mode doesn't move Actual's own balances. Features should sum
  transactions to get the value on a given day.
- **`JSON.stringify` doesn't escape non-ASCII,** so size quotas must count
  bytes, not characters.
- **Node's `fetch` with `redirect: "manual"`** returns the real 3xx status and
  its `location`. Don't switch to `"error"`: features need to see the redirect.
- **QuickJS's own memory limit never trips in this build** ("malloc_usable_size
  unavailable" in its memory dump). Only the WebAssembly memory cap holds. A
  case that allocates forever passes even without a cap (2 GB fills in about
  3 s), so the memory case uses a bounded allocation.
- **Starting the engine on a live memory writes over its static data** and the
  first things on its heap. `Cell.open` puts both back. The addresses belong to
  this build, so `quickjs-emscripten` is pinned exactly, and
  `test/isolation.test.js` checks them. Look at them again when upgrading.
- **V8's garbage collector doesn't count shared memory.** Dropped instances
  piled up to 1.9 GB in a test. `lanes.js` uses their memories again, wiped,
  once no thread can be inside.
- **Some of the engine's own loops never call the interrupt handler.** A search
  in a long string ran on past any limit, in both SDKs. Only ending the thread
  (Node) or wasmtime's epoch (Python) stops it.
- **A job's answer is handled in whatever async context it arrives in.** Calls
  must be made in their run's own, or a host finds another request's session.
  Each run keeps its caller's context, and each call the one it was made in.
- **wasmtime-py keeps the last exception from a callback in one global.** Two
  threads can swap them, so any exception from an entry means only "broken".
- **emscripten passes sizes as signed i32.** In `emscripten_resize_heap`,
  mask with `0xFFFFFFFF` before comparing, or a request past 2 GB looks like
  success and the engine writes out of bounds.
- **wasmtime host callbacks must use the `Caller`** as the store context for
  any call back into the instance (`QuickJS._with_caller`).
- **wasmtime-py keeps every host callback in a process-wide table** until its
  store is dropped. Callbacks that hold the instance strongly keep the store
  alive forever: every feature leaked its memory. They hold a weak proxy.
- **Check `malloc` for 0 inside the instance.** A full instance returns 0, and
  writing there overwrites the engine's static data with feature-chosen bytes.
  `_malloc` raises instead, and any engine failure stops the feature.
- **wasmtime traps on deep recursion where V8 throws.** Its native stack (512 KB)
  runs out before QuickJS's own check, so Python stops the feature, while Node's
  worker threads have room, so it reports "stack overflow" and keeps it. Raising wasmtime's
  stack limit to 4 MB crashed the process, so don't.
- **Python's `re` `$` matches before a trailing newline.** Use `fullmatch` for
  every allowlist pattern (header names, storage keys, hosts).
- **Read what a run is limited to when the call is made, not when it's served.**
  In Python a call is served in a task that starts later, when the run may be
  over: a feature that didn't wait for its call escaped its caller's scopes.
- **A caller who hangs up stops only what runs on sample data.** Cancelling the
  whole request stopped a real command halfway.
- **`change` functions given to `update` may run several times,** once per lost
  swap. Assign what they find; never append to it.
- **`GRAFT_DEV` is set before the host file loads, not after.** A module that
  opens the real database at import time has to be able to refuse.
- **A `ConnectionError` isn't always the caller hanging up.** The app's own code
  raises them too. Only the body reader's counts (`HungUp` in `_serve.py`).
- **Look for an approval by the exact input,** not by feature and command: an
  agent's older question would show under a person's newer command.
- **Async context has no end.** Whatever a call starts carries its cause for
  good, so `cause.js` asks when the call ended. What Graft itself starts (the
  schedule's timer, audit delivery) must start with no cause.
- **Answering before a body is read breaks keep-alive.** The rest of it is taken
  for the next request, or the socket is reset before the client reads the
  answer. `serve.js` reads and drops it.
- **Python can reuse an instance's deferred handles** in the next one. An answer
  that arrives late must check that its instance is still the one running.
- **Never cancel a capability call because its feature stopped.** The host's
  own work must finish; only the result is dropped (as Node does).
- **`asyncio.to_thread` threads can't be cancelled.** Fetches run in Graft's own
  bounded pool, and the thread stops itself at the deadline.
- **macOS's temp folder is a symlink.** A module loaded through it runs as a
  second copy of itself. Use `realpath` before comparing or importing paths.
- **A thread blocked on Python's buffered `stdin` hangs the exit.** `graft
  serve` reads what the owner types from a raw, unbuffered file.
- **The committed notes GRAFT.md had drifted** from the code once (the 0.2
  `storage.set` text). `python/tests/test_sdk.py` now fails if the Python
  host's GRAFT.md differs from the committed one, which catches this too.

## 7. Decisions waiting on the owner

- When to create the public GitHub repo and push.
- Whether and when to show Actual's maintainers the proof of concept.
- Package names on npm and PyPI (`graft` is likely taken; `graft-sdk` is used
  locally for both, in `package.json` and `python/pyproject.toml`).
