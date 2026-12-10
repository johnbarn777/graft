# The Graft Protocol — `graft/0.1` (draft)

Graft is a protocol, not just a library. This document defines the Graft
Protocol so that any host language (Node today, Python next) can implement it,
and any feature runs on any Graft-compatible host.

The key words MUST, SHOULD and MAY are used as in RFC 2119.

## 1. Roles

- **Host:** an application that opens a surface. It implements this spec through
  a host SDK.
- **Surface:** the capabilities and events a host exposes.
- **Feature:** a program written by a user or their agent against a surface.
- **Installer:** the user a feature is installed for. A feature acts as them.

## 2. The contract

Every surface MUST be describable as a contract, published as JSON
(`graft.json`) and as Markdown (`GRAFT.md`).

```json
{
  "spec": "graft/0.1",
  "name": "Notes",
  "about": "One or two sentences about the app.",
  "version": "1.0.0",
  "capabilities": [
    { "name": "notes.update", "does": "Change a note.", "scope": "notes:write",
      "input": { "id": "string", "title": "string?" } }
  ],
  "events": [
    { "name": "note.saved", "means": "The user saved a note. Payload: { id, title, body }." }
  ]
}
```

- **Names:** capability names MUST match `^[a-zA-Z]\w*(\.[a-zA-Z]\w*)*$`. The
  name `call`, and names starting with `call.`, are reserved.
- **Scope:** a string. If omitted, it defaults to the capability name.
- **Input:** an object that maps each field to one of `string`, `number`,
  `boolean`, `object`, `array` or `any`. A `?` suffix marks a field optional.
- **Version:** follows semver. Removing or narrowing a capability is a major
  change.

`GRAFT.md` MUST contain the full contract, the sandbox rules (section 4) and a
feature template. It is written for coding agents: it must be enough to write a
working feature without other documentation.

## 3. Features

A feature is a single **JavaScript ES module**, whatever language the host is
written in. Fixing one feature language is what makes features portable across
hosts. Hosts embed a JavaScript sandbox (the reference uses QuickJS compiled to
WebAssembly).

```js
export const name = "TODO tagger";          // optional, display only
export const needs = ["notes.update"];      // every capability the feature calls
export const commands = { "Tag": async (input) => { /* ... */ } };
export const on = { "note.saved": async (payload) => { /* ... */ } };
```

Inside the sandbox, the host provides:

- `graft.<capability>(input)` and `graft.call(name, input)`. These are async
  and return the capability's JSON result.
- `console.log`, `console.info`, `console.warn` and `console.error`, which write
  to the feature's log.

## 4. Sandbox rules

A Graft-compatible host MUST guarantee:

1. **No ambient authority.** No network, file system, module imports, timers,
   or host objects. The `graft` bridge is the only way out.
2. **JSON-only boundary.** Values cross as JSON text. No host object, function
   or prototype enters the sandbox.
3. **Isolation.** Features cannot reach each other's state. The reference uses
   one WebAssembly instance per feature.
4. **Limits per run** of a command or event handler: CPU time, wall-clock time,
   memory, and number of capability calls. Recommended defaults: 5000 ms,
   32 MB, 1000 calls.
5. **Calls only during a run.** Capability calls made when no command or event
   handler is running MUST be refused.
6. **Timeout is final.** A feature that exceeds its wall-clock limit MUST be
   stopped and refuse further runs until it is reinstalled.

## 5. Install

`install(source, { user, grant })`:

1. `grant: ["*"]` MUST expand to every scope of the surface before any check.
2. For each granted scope, the host MUST call the policy
   `canGrant(user, scope)`. Only a literal `true` allows. Errors, other values
   and unresolved promises deny. Policy fails closed.
3. Every entry in `needs` MUST be an existing capability (an own property, not
   inherited) whose scope was granted.
4. Every key in `on` MUST be an existing event.
5. Any failure rejects the install, with a message naming the fix.

The host MUST assign each installed feature an id. Feature-chosen names are for
display only.

## 6. Capability calls

For every call the host MUST check, in order, and audit the outcome:

1. A run is active, and the per-run call limit isn't exceeded.
2. The capability exists as an own property.
3. It is listed in the feature's `needs`.
4. Its scope was granted.
5. `canGrant(user, scope)` still returns `true`, so revocation takes effect
   immediately.
6. The input parses as JSON. The keys `__proto__`, `constructor` and
   `prototype` are rejected at any depth.
7. The input matches the declared shape. Unknown fields are rejected.

Then the host calls the capability with `(input, { user, feature, featureId })`.
The capability MUST apply the host's normal per-user authorization for `user`.

**Errors.** Refusals from steps 1–7 and plain errors deliberately thrown by a
capability reach the feature with their message. Any other error MUST reach the
feature only as a generic "internal error". The detail goes to the audit log.

**Audit.** Every call, including refused ones, produces an entry:
`{ at, user, feature, featureId, capability, ok, ms, error? }`. Field sizes
MUST be bounded.

## 7. Events

`emit(event, payload, { user })` MUST deliver only to features installed by
`user`. A host MUST NOT broadcast one user's event to another user's features.

Handlers for the same event MUST run one at a time, in install order, so
features that react to the same event never race each other.

## 8. Conformance

A host SDK is Graft-compatible if it passes the conformance suite. Today that's
`test/graft.test.js` in the reference implementation. It will move to a
language-neutral suite of feature files and expected outcomes, so a Python SDK
can run the same cases.

## Open questions for 0.2

Most of these came from the Actual Budget proof of concept, where an agent
built six features from the contract alone (see `examples/actual-budget/RESULTS.md`).

- **Network as a granted capability:** `net.fetch`, limited to an allowlist of
  domains per grant. Needed for AI and integrations, without ambient network.
- **Scheduled events:** for example `month.started` or a cron-style timer, for
  recurring work like depreciation or a nightly sync.
- **Feature storage:** a small per-feature key-value store for settings and
  learned state. Agents otherwise smuggle settings into the host's data (for
  example, transaction notes).
- **Command input shapes:** commands declare their input the way capabilities
  do, so hosts can render a form and agents can call them correctly.
- **"Before" hooks:** events that let a feature act before the host commits a
  change (for example, before an import creates new payees), not only after.

- UI slots: declarative descriptions of buttons, panels and views that the host
  renders.
- Surface versioning and deprecation in the contract, plus automated feature
  migration.
- Remote surfaces: the same contract served over HTTP and MCP.
- Standard surfaces: shared contracts for a category (a "CRM" surface), so
  features port between hosts. See VISION.md.
