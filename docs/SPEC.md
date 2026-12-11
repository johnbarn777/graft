# The Graft Protocol — `graft/0.3` (draft)

Graft is a protocol, not just a library. This document defines the Graft
Protocol so that any host language (Node and Python today) can implement it,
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
  "spec": "graft/0.3",
  "name": "Notes",
  "about": "One or two sentences about the app.",
  "version": "1.0.0",
  "capabilities": [
    { "name": "notes.update", "does": "Change a note.", "scope": "notes:write",
      "input": { "id": "string", "title": "string?" }, "effect": "write", "approval": false }
  ],
  "events": [
    { "name": "note.saved", "means": "The user saved a note. Payload: { id, title, body }." }
  ],
  "before": [
    { "name": "note.delete", "means": "A note is about to be deleted. Payload: { id, title }.",
      "scope": "notes:write", "changes": null }
  ],
  "builtins": [ { "name": "storage.get", "does": "...", "input": { "key": "string" } } ],
  "network": ["api.anthropic.com"],
  "secrets": [
    { "name": "anthropic", "does": "Your Anthropic API key.", "domain": "api.anthropic.com",
      "header": "x-api-key" }
  ],
  "limits": { "ms": 5000, "memoryMB": 32, "calls": 1000 }
}
```

`events` includes the scheduled events (section 8) when the host runs them.
`builtins` lists the built-in capabilities the host offers; `net.fetch` appears
only if `network` is non-empty. `limits` are the surface's default limits per
command or event handler (section 4); a host may set others per feature.
`GRAFT.md` MUST state them.

- **Names:** capability names MUST match `^[a-zA-Z]\w*(\.[a-zA-Z]\w*)*$`. The
  name `call`, and names starting with `call.`, `net.`, `storage.` or `time.`,
  are reserved. Event names starting with `every.` or `before.` are reserved.
- **Network:** domains features may be granted. Each entry is a lowercase host
  (`api.example.com`) or a wildcard for its subdomains (`*.example.com`, which
  does not match `example.com` itself). No schemes, ports, paths or IP
  addresses. Empty by default.
- **Before:** actions features may stop or change before the host does them
  (section 7, Before hooks). Empty by default.
- **Secrets:** keys users store with the host, each sent to one domain
  (section 8, Secrets). Empty by default.
- **Scope:** a string. If omitted, it defaults to the capability name.
- **Effect:** what a call does to the user's data: `read`, `write` or
  `destructive` (deletes or merges something for good). If omitted, it is
  `write`. **Approval** is `true` when each call needs the user's yes
  (section 6, Approval); `GRAFT.md` MUST mark those capabilities and say how
  to retry.
- **Input:** an object that maps each field to one of `string`, `number`,
  `boolean`, `object`, `array` or `any`. A `?` suffix marks a field optional.
  Feature commands declare their input with the same shapes (section 3).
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
export const needs = ["notes.update"];      // every host capability the feature calls
export const network = ["api.example.com"]; // optional: domains it calls with graft.net.fetch
export const secrets = ["example"];         // optional: host-held secrets it has added to requests
export const commands = {
  "Tag": {
    does: "Tag every note that mentions a word.",   // optional
    input: { word: "string", tag: "string?" },      // optional
    run: async ({ word, tag }) => { /* ... */ },
  },
  "Tag everything": async (input) => { /* ... */ }, // a plain function takes any input
};
export const on = { "note.saved": async (payload) => { /* ... */ } };
```

### Commands

A command is an async function, or an object `{ does, input, run }`. Declaring
`input` lets the host render a form for the command, and tells an agent calling
it exactly what to pass.

1. `run` is the command. `does`, if present, is one sentence for the user.
   `input`, if present, is a shape as in section 2: each field maps to `string`,
   `number`, `boolean`, `object`, `array` or `any`, with `?` for optional.
   Field names match `^[a-zA-Z_]\w{0,63}$` and MUST NOT be `__proto__`,
   `constructor` or `prototype`. `input: {}` means the command takes no input.
2. At install, the host MUST reject a command that is neither a function nor an
   object with a `run` function, a `does` that isn't a string, and an `input`
   that isn't a valid shape. The message names the command and the fix.
3. Before running a command that declares `input`, the host MUST check the
   input the way section 6 checks a capability's (steps 6 and 7): it is an
   object, every required field is present, every field has its type, and there
   are no unknown fields. A mismatch is refused without running the feature,
   with a message naming the field. The shape checked is the one read at
   install, whatever the feature does to its own objects later.
4. A command without `input` receives whatever input the host passes, as in
   `graft/0.2`.
5. The host MUST give host code each command's `does` and `input` (null when
   absent) with its name, so it can render a form. The reference does this in
   `commands(user)`, and bounds `does` at 500 characters.

Inside the sandbox, the host provides:

- `graft.<capability>(input)` and `graft.call(name, input)`. These are async
  and return the capability's JSON result.
- The built-ins of section 8, under the same `graft` object.
- `console.log`, `console.info`, `console.warn` and `console.error`, which write
  to the feature's log.

## 4. Sandbox rules

A Graft-compatible host MUST guarantee:

1. **No ambient authority.** No network, file system, module imports, timers,
   or host objects. The `graft` bridge is the only way out, and network access
   exists only through the granted `net.fetch` built-in.
2. **JSON-only boundary.** Values cross as JSON text. No host object, function
   or prototype enters the sandbox.
3. **Isolation.** Features cannot reach each other's state. The reference uses
   one WebAssembly instance per feature.
4. **Limits per run** of a command or event handler: CPU time, wall-clock time,
   memory, and number of capability calls. Recommended defaults: 5000 ms,
   32 MB, 1000 calls. The memory limit MUST hold however the feature
   allocates. The QuickJS WebAssembly build both SDKs use can't measure its own
   allocations, so its own memory limit never trips; the SDKs cap the
   instance's WebAssembly memory instead, at the engine's 16 MB plus the limit.
5. **Calls only during a run.** Capability calls made when no command or event
   handler is running MUST be refused.
6. **Timeout is final.** A feature that exceeds its wall-clock limit MUST be
   stopped and refuse further runs until it is reinstalled.

## 5. Install

`install(source, { user, grant })`:

1. `grant: ["*"]` MUST expand to every scope of the surface before any check.
   It MUST NOT include network or secret scopes: each domain is granted
   explicitly as `net:<domain>`, and each secret as `secret:<name>`. Other
   entries listed next to `"*"` are kept, so `["*", "net:api.example.com"]`
   grants every surface scope and that domain.
2. For each granted scope, the host MUST call the policy
   `canGrant(user, scope)`. Only a literal `true` allows. Errors, other values
   and unresolved promises deny. Policy fails closed.
3. Every entry in `needs` MUST be an existing capability (an own property, not
   inherited) whose scope was granted.
4. Every key in `on` MUST be an existing event. Scheduled events are valid only
   if the host runs them. A key `before.<name>` MUST name a before hook the
   surface declares, and that hook's scope MUST be granted. Every command MUST be declared as section 3 allows.
5. Every entry in `network` MUST be a valid domain pattern, covered by the
   surface's `network` list, and granted as `net:<entry>`. Every entry in
   `secrets` MUST be a secret the surface declares, granted as
   `secret:<name>`, whose domain the feature's `network` covers.
6. Any failure rejects the install, with a message naming the fix.

The host MUST assign each installed feature an id. Feature-chosen names are for
display only, and MUST NOT be used to key storage or permissions.

The host MUST record which code is installed: the feature's `hash`, the string
`sha256:` followed by the lowercase hex SHA-256 of the source's UTF-8 bytes,
exactly as given. The host MAY pass an `origin`, a non-empty string saying
where the code came from (a URL, a Git commit); anything else MUST be refused.
Both are kept with the feature.

### Restarts

Installed features MUST survive a host restart. The host saves each install
(id, user, name, origin, hash, the grants as resolved, limits, source and
install time) in its store, before the install succeeds: if it can't be saved,
the install fails and nothing is installed. Uninstalling removes it.

- After a restart, `restore()` runs each saved install again with the same id,
  code and grants, and returns `{ id, name, user, ok, error? }` for each.
- Every check of install runs again, the policy included, against the surface
  as it is now. One that fails is kept, not run, and tried again at the next
  `restore()`, until the host uninstalls it by id.
- Saved code whose SHA-256 doesn't match its saved `hash` MUST NOT be run.
- Grants are saved as resolved: `"*"` is saved as the scopes it covered, so a
  scope added to the surface later is never granted by a restore.
- Ids of new installs MUST NOT repeat a saved id. A second `restore()` skips
  features already running.
- A restored feature keeps its storage and its scheduled-event history, so its
  events carry on (`previous` is the last day it ran).
- The list of installs MAY sit in the same store as feature storage, under a
  key no feature namespace can take. It holds no secrets.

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
   Numbers are JavaScript numbers (doubles), in every host language.
7. The input matches the declared shape. Unknown fields are rejected.
8. If the capability needs approval, an approval for this exact call exists
   (section 6, Approval).

Built-ins skip steps 3–5 and 8 (they need no `needs` entry or scope), except
`net.fetch`, which has its own checks in section 8.

Then the host calls the capability with `(input, { user, feature, featureId })`,
spelled in the host language's own style (`who.feature_id` in Python). The
capability MUST apply the host's normal per-user authorization for `user`.

**Errors.** Refusals from steps 1–7 and plain errors deliberately thrown by a
capability reach the feature with their message. Any other error MUST reach the
feature only as a generic "internal error". The detail goes to the audit log.
Each SDK names its "plain error": `new Error(message)` in Node,
`CapabilityError(message)` or a bare `Exception(message)` in Python.

**Results.** A capability's result MUST be serialized to JSON inside the audited
call. A result that isn't JSON (a BigInt or a cycle in Node; a set or an
arbitrary object in Python) is an internal error. Non-finite numbers aren't
JSON: Node writes them as `null`, as `JSON.stringify` does, and Python refuses
them as an internal error. Capabilities SHOULD NOT return them.

**Audit.** Every call, including refused ones, produces an entry:
`{ at, user, feature, featureId, featureHash, capability, ok, ms, error?, detail?, approval? }`,
where `featureHash` is the feature's `hash`, so every entry says which code
ran, and `approval` names the approval a call asked for or used. Field sizes
MUST be bounded.

### Approval

A host chooses which effects need a person's yes for each call: by default
`destructive` only. A call never waits for that yes inside a run, since a run
is time-limited:

- With no approval for this exact call (same feature, capability and input,
  compared as JSON with sorted keys), the host MUST create one, `waiting`,
  and fail the call with an error that contains `waiting for approval` and
  says to run the same command with the same input again once approved.
  Asking again while one is waiting MUST NOT create another.
- The host lists approvals (`approvals(user)`: id, user, feature, featureId,
  featureHash, capability, does, input, status, at, expiresAt), and a person
  answers with `approve(id)` or `deny(id)`.
- An `approved` call goes through once: the approval is used up before the
  capability runs.
- A `denied` call fails with an error that contains `said no`, and the
  capability doesn't run.
- These errors say "the user", not the user's id: they are shown to the
  person and read by the feature, and an id reads as a name. They don't
  repeat the input, which stays out of the audit log; the host shows it with
  the approval.
- Approvals expire 24 hours after they were asked for, by the surface's
  clock. At most 20 MAY wait per user; past that, calls fail and say so.
- Uninstalling a feature drops its approvals. Approvals MAY be lost on
  restart.

A yes is used only by a call made again: an event handler isn't run again by
the host, so a feature that does destructive work on an event SHOULD also
offer a command that does the same. A feature MAY catch the waiting error
to undo an earlier step of its own, and SHOULD then throw it again, so the
run ends with it. GRAFT.md says all of this to the feature's author.

## 7. Events

`emit(event, payload, { user })` MUST deliver only to features installed by
`user`. A host MUST NOT broadcast one user's event to another user's features.

Handlers for the same event MUST run one at a time, in install order, so
features that react to the same event never race each other.

`emit` MUST NOT deliver a `before.` event.

### Before hooks

A before hook lets a user's features stop or change an action before the host
does it, for example filing imported transactions under existing payees before
the import creates new ones. The surface declares each hook in `before`:

- `name`: like a capability name. Features listen with `on["before.<name>"]`.
- `means`: required. What is about to happen, and the payload.
- `scope`: defaults to `before.<name>`. It is a scope of the surface, so
  `"*"` grants it.
- `changes`: the fields a feature may change, as an input shape (section 2).
  Absent, `null` or empty: features can only veto.

The host calls `before(name, payload, { user })` with a payload object, before
the action. The host MUST:

1. Deliver only to `user`'s features that listen for `before.<name>`, one at a
   time, in install order. Each handler receives the payload as changed by the
   handlers before it.
2. Before each handler, check `canGrant(user, scope)` again. A denied handler
   is skipped.
3. Read each answer as one of:
   - nothing (`undefined` or `null`): go ahead;
   - `{ veto: reason }`, with a non-empty string reason (clipped to 500
     characters): stop, and run no further handlers;
   - `{ change: { ... } }`: only fields in `changes`, each optional and of its
     declared type. Unknown fields are rejected, and so are the keys
     `__proto__`, `constructor` and `prototype` at any depth. The fields given
     replace the payload's fields of the same name.

   Any other answer, a change to a hook without `changes`, or a handler that
   throws, times out or breaks a sandbox rule, is skipped with an error in its
   delivery: the action goes ahead as though that handler weren't installed.
4. Return `{ payload, vetoed, deliveries }`. `vetoed` is `null` or
   `{ feature, id, reason }`. Each delivery is `{ feature, id, ok, error?,
   veto?, changed? }`.

The host does the action only if `vetoed` is `null`, with the returned
`payload`. Graft checks a change's top-level shape; the host MUST check what
is inside it as it would any user input (in the Actual example, that changed
transactions only use bank-import fields, and none were added). Handlers delay
the action, so they SHOULD be quick.

## 8. Built-ins

Every Graft-compatible host provides these. They carry no authority over the
host's data, so they need no grant, with the exceptions of the network and
secrets.

### Time

`time.now` returns `{ at, day, month, hour, timeZone }`: `day`, `month` and
`hour` (two digits, 00–23) in the user's time zone, and `at` in UTC (ISO 8601). Features MUST be told to use it instead of the sandbox clock.

The host MAY give each user a time zone: one IANA name for every user, or a
function from user to name, spelled as in the tz database (`America/New_York`,
`Asia/Kolkata`). UTC offsets such as `+05:30` are not names.

- A fixed name that isn't a known zone, and a value that is neither a name nor
  a function, MUST fail when the surface is created.
- The host MUST use the zone the app runs in when it has no time zone, when the
  function throws, returns nothing or returns an unknown name, or takes more
  than 2 seconds. Time keeps working when the user directory doesn't.
- `timeZone` is the zone used.

### Storage

`storage.get`, `storage.set`, `storage.delete` and `storage.keys` give each
feature a private JSON key-value store.

- Storage is keyed by **user and the host's name for the feature**: the `name`
  passed at install, or, without one, a hash of the source. A feature MUST NOT be
  able to choose its own storage key.
- Keys match `^[\w.:-]{1,200}$`, excluding prototype keys. The default quota is
  256 KB of UTF-8 per feature and user. A write that would exceed it fails and
  changes nothing.
- The namespace MUST be an unambiguous encoding of user and name, such as a JSON
  array, never a plain concatenation.
- Storage keyed by a source hash SHOULD be deleted on uninstall, because no
  future version can reach it.
- Operations on one store run one at a time.
- Hosts choose where storage lives. In-memory is allowed but SHOULD be
  documented as lost on restart.

### Network

`net.fetch({ url, method?, headers?, body?, secret? })` returns `{ status, ok, headers, body }`,
with `body` as text. Before each request, the host MUST check that:

1. the URL is `https:` on the default port, with no credentials in it;
2. the host matches a domain the feature declared, the user granted as
   `net:<domain>`, and the surface allows;
3. `canGrant(user, "net:<domain>")` still returns `true`;
4. the method is GET, HEAD, POST, PUT, PATCH or DELETE, with no body on GET or
   HEAD, and no `Cookie`, `Host`, `Proxy-Authorization` or framing headers.
   Header names MUST be valid HTTP tokens, so a name like `"Cookie\n"` or
   `" Host"` can't slip past the list into a lenient HTTP client.

The host MUST NOT follow redirects (a 3xx is returned with its `location`), send
cookies or ambient credentials, or return `Set-Cookie`. Responses are capped
(1 MB in the reference) and bounded by the run's time limit. Requests in flight
MUST be limited per feature and per surface (4 and 32 in the reference). Each
request is audited like any capability call, with its method and host, and
the name of any secret it used.

Hosts check names, not addresses. A company that allows a wildcard on a shared
suffix (`*.vercel.app`) should know that any tenant's name, including one that
resolves to a private address, will be reachable. Hosts MAY pass a `fetch` that
refuses private address ranges.

### Secrets

A user stores an API key with the host once, and features they grant can have
it added to requests for one domain. The feature never sees the key, so it
can't send it anywhere else.

- **Declared by the surface.** Each secret has a name (`^[a-zA-Z]\w{0,63}$`),
  a `does` sentence for the user storing it, one exact `domain` (no wildcard)
  that the surface's `network` allows, and a `header`. The header defaults to
  `Authorization` with the prefix `Bearer `; any other header has no prefix
  unless the surface sets one. The header MUST be a valid HTTP token and not one
  section 8, Network, blocks.
- **Stored by the user, through the host.** A value is 8 to 4096 printable
  ASCII characters. The host keeps values apart from feature storage, keyed by
  user and secret name, so no storage key can reach them. Hosts choose where
  they live (the reference: `secretStore`, in memory by default), and MUST let
  host code list which secrets a user has stored without returning the values.
- **Declared and granted by the feature.** A feature lists the secrets it uses
  in `secrets`; the user grants each as `secret:<name>` (section 5).
- **Opt in per request.** The host adds a secret only to a `net.fetch` that
  names it with `secret: "<name>"`, after the checks of section 8, Network.
  It MUST refuse the request, and send nothing, unless:
  1. the feature declared the secret and the user granted `secret:<name>`;
  2. the request's host is exactly the secret's domain;
  3. `canGrant(user, "secret:<name>")` still returns `true`;
  4. the feature didn't set the secret's header itself (in any letter case);
  5. the installing user has stored a value. The refusal names the secret and
     tells the feature to ask the user to add it.
- **Never shown.** Before the response reaches the feature, every occurrence
  of the value in its body and header values MUST be replaced with
  `[secret]`. The value MUST NOT appear in errors or the audit log.

Redaction catches a server that repeats the key as it was sent, not one that
encodes or transforms it. Hosts should declare secrets only for APIs that
don't echo credentials. Query-string keys aren't supported: the key goes in a
header only.

### Scheduled events

When the host enables scheduling, features may listen for `every.hour`,
`every.day` and `every.month`, with payload
`{ at, day, month, hour, timeZone, previous }` in the user's time zone (section
8, Time), so each user's `every.day` fires at their own midnight. `previous` is the last period the event fired for this feature,
or null.

- An event fires at most once per period, starting with the first period after
  install. A handler that fails is not retried.
- Periods only move forward: a clock that goes backwards, or a user's zone
  changing to one that is behind, never re-fires.
- A period missed while the host was down fires once, not once per missed
  period. The last period fired MUST be persisted with the feature's storage.
- Deliveries follow install order and act as each feature's own user.

## 9. Conformance

A host SDK is Graft-compatible if it passes every MUST-level case of the
conformance suite in [`conformance/`](../conformance/README.md). The cases are
JSON: a fake surface, feature sources, steps and expected outcomes. Any SDK can
run them with a small runner of its own: `conformance/run.js` for Node and
`python/conformance_runner.py` for Python. Both SDKs pass every case.

The suite is checked against broken hosts as well as the reference. Each of
these mistakes, introduced on purpose, fails at least one case:
- a policy that fails open, or `"*"` that also grants network access;
- unchecked `needs`, no revocation re-check, or leaked internal errors;
- events broadcast to every user, or storage keyed by a feature's own name;
- a byte quota counted in characters, followed redirects, or no request cap;
- ticks that re-fire, or calls allowed while a feature loads;
- command inputs left unchecked, malformed command shapes accepted at install,
  or a shape the host can't see;
- a secret sent to another host, granted by `"*"`, used without being declared
  or granted, kept after revocation, overridden by the feature's own header,
  shared between users, or left in a response;
- a memory limit that only the engine enforces (it never trips; see 4.4).

The Python SDK keeps 38 such broken copies as a standing test
(`python/tests/test_mutations.py`).

## Changes in 0.3

0.3 adds the four items the Actual Budget proof of concept found friction on,
one change at a time. All four are in. 0.3 stays a draft until an agent that
starts from GRAFT.md alone has built an Actual feature on each.

- **Command input shapes (done):** a command may be `{ does, input, run }`
  (section 3, Commands). The host checks the input before running the command
  and lists each command's description and shape, so it can render a form. A
  plain function still works and takes any input, so 0.2 features run
  unchanged. A feature that declares a command this way needs a 0.3 host.
- **Host-held secrets (done):** a surface declares `secrets`; users store
  values with the host; features declare `secrets`, the user grants
  `secret:<name>`, and `net.fetch({ ..., secret })` has the host add the key
  for that secret's domain only (section 8, Secrets). `net.fetch` gained the
  optional `secret` field, and the contract a `secrets` list.
- **Before hooks (done):** a surface declares `before` hooks; features listen
  with `on["before.<name>"]` and answer nothing, `{ change }` or `{ veto }`;
  the host calls `before(name, payload, { user })` and acts on what it returns
  (section 7, Before hooks). Event names starting with `before.` are now
  reserved, and the contract has a `before` list.
- **Per-user time zones (done):** a host may give each user an IANA time zone,
  as one name or a function from user to name. `time.now` and scheduled events
  use it, falling back to the zone the app runs in (section 8, Time).
  Scheduled-event payloads gained `timeZone`, and `time.now` gained `hour`
  (a fresh agent found `at`, in UTC, was the only way to the local hour).
- **Approval for single calls:** a capability declares its `effect` (`read`,
  `write`, `destructive`), and a host's `approve` option lists the effects that
  need a person's yes for each call (default `destructive`). The call fails
  "waiting for approval" and goes through once when retried after a yes
  (section 6, Approval). The contract gained `effect` and `approval` per
  capability; audit entries gained `approval`. A fresh agent's build then
  fixed the errors' wording (they named the user by id) and GRAFT.md's text:
  the exact words to match, catching to undo, and calls from event handlers.
- **Installed features survive a restart:** each install is saved in the
  host's store, and `restore()` runs them again after a restart with the same
  ids and grants, checking each again (section 5, Restarts). `uninstall(id)`
  on the surface removes one, running or not.
- **Which code ran:** each install records `hash` (SHA-256 of the source) and
  an optional `origin`, and every audit entry carries `featureHash`
  (section 5).
- **Limits in the contract:** `limits` gives the default time, memory and call
  limits, and GRAFT.md states them, so a feature can tell whether its work
  fits.
- **`"*"` keeps what's listed next to it (fix):** in 0.2 hosts, `"*"` replaced
  the whole grant list, so `["*", "net:api.example.com"]` silently dropped the
  domain. Now the other entries are kept, each still checked by the policy.

## Changes in 0.2

Network access, storage, time and scheduled events (section 8) came from the
Actual Budget proof of concept, where an agent built six features from the
contract alone (see `examples/actual-budget/RESULTS.md`). Event handlers now
run one at a time in install order.

## Open questions after 0.3

- **Optional secrets:** a feature that works with or without a key (ntfy's
  public topics) must still be granted the secret to install.
- **Approvals across restarts:** approvals live in memory. A host that
  restarts often loses waiting calls; the feature asks again on its next run.
- **Approval from event handlers:** a yes is used only when the same call is
  made again. A feature that merges on an event and has no command to rerun
  (Actual #8768 v1) never uses its yes. A fresh agent (#5651 v2) worked
  around it by asking from the handler and using the yes from a command.
- **Asking before a call that would fail:** approval is checked before the
  capability runs, so a call the capability will refuse (Actual's merge of two
  different amounts) still asks, and fails only after the yes.

- UI slots: declarative descriptions of buttons, panels and views that the host
  renders.
- Surface versioning and deprecation in the contract, plus automated feature
  migration.
- Remote surfaces: the same contract served over HTTP and MCP.
- Standard surfaces: shared contracts for a category (a "CRM" surface), so
  features port between hosts. See VISION.md.
