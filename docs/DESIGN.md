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
| Reference Node SDK | Graft Protocol `graft/0.2` implemented | `npm test`: 125 tests, 86 of them conformance cases |
| Spec | `graft/0.2` draft, sections 1–9 | [SPEC.md](SPEC.md) |
| Conformance suite | 86 language-neutral JSON cases with a Node runner | `npm run conformance`; 12 of 12 deliberately broken SDK copies are caught |
| Proof of concept on a real app | Actual Budget, through its official API with no fork. 7 real backlog requests built by agents from GRAFT.md alone | `node examples/actual-budget/verify.js`: 8 of 8 checks pass; [RESULTS.md](../examples/actual-budget/RESULTS.md) |
| Security reviews | Two independent reviews: v0 found 10 issues, 0.2 found 6 and no network bypass. All fixed, each with a regression test | `test/graft.test.js`, `test/builtins.test.js` |
| Distribution | **Local only.** No GitHub repo, nothing published, nothing sent to Actual's maintainers | — |

Commits so far, oldest first:
- v0;
- the spec and strategy;
- the Actual proof of concept with give-back;
- Protocol 0.2;
- the 0.2 review fixes and depreciation v2;
- the conformance suite.

## 2. Code map

```
src/
  index.js       public entry: surface(), SPEC
  surface.js     Surface (install, emit, tick, call checks, audit) and Feature (run, giveBack, uninstall)
  sandbox.js     one QuickJS WebAssembly instance per feature; the JSON bridge; limits and kill
  builtins.js    time.now, storage.*, net.fetch, scheduled-event clock, limiter
  shape.js       input shape checks; forbidden prototype keys
  describe.js    renders GRAFT.md, the agent contract
test/            node:test suites; conformance.test.js runs conformance/cases
conformance/     language-neutral cases (JSON), Node runner, format docs
examples/notes/  smallest end-to-end demo: one helpful feature, one malicious one
examples/actual-budget/
  surface.js     11 capabilities over @actual-app/api, 1 event, scheduling on
  host.js        opens a local budget headless; bank-sync simulation
  try.js         developer mode: run a feature on fresh sample data (--sync, --tick, --after, --give-back)
  verify.js      independent checks of the agent-built features
  features/      agent-written features (evidence: don't edit them to make checks pass)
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
   - the input matches the declared shape.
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
| A feature can never do more than its installing user | Graft must not become a privilege escalator | `who` passed to every capability; policy re-checked per call; `cases/calls.json` |
| Policy fails closed: only a literal `true` allows, with a 2 s timeout | Admins' policy services fail, and failure must not grant | `Surface.#allowed`; `cases/install.json` |
| Network access is never granted by `"*"` | "Grant everything" must not quietly include sending data out | `install()`; `cases/install.json` and `cases/network.json` |
| Storage and permissions are keyed by host-assigned identity, never a feature's own name | A malicious feature could otherwise name itself after another and read its data | `storageKey` is a JSON array of user plus install name or source hash; `cases/storage.json` |
| Events and scheduled events go only to the concerned user's features, one at a time, in install order | No cross-user leaks; no races between features | `emit`, `tick`; `cases/events.json` and `cases/schedule.json` |
| Nothing host-side grows without bound | One bad feature must not take down the host | Logs capped at 100, audit capped, request caps of 4 per feature and 32 per surface, idle storage locks dropped |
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
8. **Locked platforms through portability, not license reselling.** Reselling
   seats breaches the vendors' terms. Standard surfaces plus adapters are the
   path (VISION.md).

## 4. Build phases

### Done

| Phase | What it delivered |
| --- | --- |
| 0. v0 core | Surface, Feature and Grant; QuickJS sandbox; GRAFT.md; notes demo; first security review (10 fixes) |
| 1. Spec and strategy | The Graft Protocol `graft/0.1`; VISION (developer mode, agent-centric, portability); ARCHITECTURE |
| 2. Real-app proof | The Actual Budget surface. An agent built 6 backlog features from GRAFT.md in 21 dev-mode runs. Developer mode (`try.js`), give-back proposals, independent `verify.js` |
| 3. Protocol 0.2 | `time.now`, per-feature storage, granted `net.fetch`, scheduled events; second security review (6 fixes); depreciation v2 rebuilt on scheduled events by a fresh agent |
| 4. Conformance suite | 86 JSON cases, Node runner, format docs; 12 of 12 deliberately broken SDKs caught; found and fixed a leaky-error bug |

### Next, in recommended order

Every phase ends with:
- `npm test` green;
- the conformance suite green;
- for behavior changes, new conformance cases, each checked against a
  deliberately broken SDK;
- the spec and the generated GRAFT.md files updated;
- one local commit.

#### Phase 5: Python host SDK (next)

**Goal:** a second, independent implementation passes the conformance suite.
Only then is "Graft-compatible" a protocol, not one library's behavior.

**Scope**
- `python/` package `graft`, with the same API in Python style:
  - `surface(name=..., capabilities=..., events=..., can_grant=..., network=..., schedule=..., store=..., fetch=..., now=...)`;
  - `install(source, user=..., grant=..., name=...)`;
  - `emit`, `tick`, `describe`.
- **The sandbox, the main decision.** Run the same `quickjs` WebAssembly build
  under `wasmtime-py`. This keeps one engine across SDKs, and the limits behave
  the same way. Alternative: the `quickjs` PyPI C binding, which is less work
  but gives weaker memory limits and needs a native build. Prototype the
  wasmtime route first, then decide.
- `python/conformance_runner.py` over the same `conformance/cases/`. Implement
  the declarative pieces from `conformance/README.md`:
  - capability behaviors, the policy, and the fake fetch;
  - the clock, given as local time;
  - the step and expectation semantics.
- Async model: `asyncio`. Capabilities may be sync or async.

**Done when**
- All MUST-level cases pass under `python python/conformance_runner.py`.
- `examples/notes` has a Python twin that prints the same refusals.
- Anything the Python SDK had to interpret differently becomes a spec
  clarification or a new case. Expect some in clock handling, error-word
  choices and shape types.

**Risks**
- Async calls from the host back into the sandbox under wasmtime.
- Matching BigInt or "unserializable" results to a Python equivalent (for
  example a `set`).

#### Phase 6: Graft Protocol 0.3

Candidates are the open questions in SPEC.md. Do them in this order, because it
follows the friction agents actually hit:

1. **Command input shapes.** Commands declare inputs like capabilities do.
   Hosts render forms, and agents call commands correctly.
2. **Host-held secrets.** The user stores an API key with the host, and the
   host adds it to requests for one domain. The feature never sees the key.
3. **Before hooks.** Events where a feature can change or veto a pending host
   action. The Actual friction here was acting before an import creates
   duplicate payees.
4. **Per-user time zones** for `time.now` and scheduled events.

**Done when:** each item has spec text, a reference implementation,
conformance cases checked against broken SDKs, and is used by at least one
Actual feature rebuilt by a fresh agent from GRAFT.md alone, with its friction
recorded in RESULTS.md.

#### Phase 7: Developer mode for every host

**Goal:** what `examples/actual-budget/try.js` does for Actual, every host gets
for free.

**Scope**
- `graft try <feature.js>`, driven by a host-provided `devMode` hook that
  provides fresh sample data. Flags: `--sync`/`--emit`, `--tick`, `--after`,
  `--give-back`.
- `graft new feature` writes a template from GRAFT.md.
- Keep the try loop agent-first: clear output, one command per check, and an
  exit code that agents can trust.

**Done when:** the Actual and notes examples use the shared runner, and
`try.js` is deleted.

#### Phase 8: Graft on Graft (dogfooding)

**Goal:** Graft opens a surface on its own tooling. Extensions are ordinary
sandboxed features.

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

#### Phase 9: Remote surfaces and versioning

- **Remote surfaces:** the same contract over HTTP and as an MCP server, so
  agents explore surfaces live and features can run outside the host process.
- **Versioning:** surfaces declare versions and deprecations. `graft migrate`
  asks an agent to update a feature to a new surface version, then re-runs its
  checks.

#### Phase 10: UI slots

Features add buttons, panels and views in named places, described
declaratively and rendered by the host. No feature code runs in the host's UI
thread.

#### Phase 11: Second real app, registry, outreach

- A second open-source host. Excalidraw was scoped at 6/10. Prove the protocol
  generalizes beyond finance.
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
| Installed features survive a restart | New, next to phase 6 | A restarted host runs them again with the same grants |
| Record a hash and origin per install, also in audit entries | New, next to phase 6 | An audit entry says which code ran |
| Human approval for single writes (capabilities marked read, write, destructive) | Phase 6 | The call fails with "waiting for approval" and succeeds on retry. It never waits inside a run |
| `graft try` never touches real data | Phase 7 | The shared runner only uses sample data |
| MCP server for a surface | Phase 9, moved ahead of phase 8 | An agent can read the guide, try and request install; a person approves grants |
| Surface generator from code, OpenAPI or MCP | New, before phase 11 | A generated Actual surface is compared with the hand-written one |
| Sharing: `inspect`, install from Git at a commit, update, roll back | Phase 11, before the registry | A second user installs a shared feature with their own grants |
| Second host | Phase 11: try the ADOPTION.md shortlist (Ghostfolio next) before Excalidraw | One feature built from GRAFT.md alone |
| Rust SDK | After protocol 0.3 settles, or when a real Rust host asks | It passes every conformance case |

## 5. Working agreements for agents in this repo

- **Commands:**
  - `npm test` runs everything, including the conformance cases.
  - `npm run conformance` prints a readable report.
  - `npm run demo` runs the notes demo.
  - `node examples/actual-budget/verify.js` runs the Actual checks, in about
    a minute.
- **Security-relevant changes:**
  - Add a conformance case.
  - Break the reference SDK the way the case describes, and see it fail.
  - Prefer an independent review agent for new built-ins.
- **Errors say what to do next.** If an agent in the proof of concept was
  confused, fix the contract or the error, not the agent's prompt.
- **Regenerate GRAFT.md after surface changes.** `npm run demo` does it for
  notes; `node examples/actual-budget/try.js` does it for Actual.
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
- **`try.js` rewrites GRAFT.md on every run.** That's expected; commit the
  regenerated file.
- **`JSON.stringify` doesn't escape non-ASCII,** so size quotas must count
  bytes, not characters.
- **Node's `fetch` with `redirect: "manual"`** returns the real 3xx status and
  its `location`. Don't switch to `"error"`: features need to see the redirect.

## 7. Decisions waiting on the owner

- When to create the public GitHub repo and push.
- Whether and when to show Actual's maintainers the proof of concept.
- Python SDK sandbox route (phase 5): wasmtime with QuickJS WebAssembly, or the
  C binding. The recommendation is wasmtime; confirm after a prototype.
- Package names on npm and PyPI (`graft` is likely taken; `graft-sdk` is used
  locally).
