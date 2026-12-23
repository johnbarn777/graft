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
  "limits": { "ms": 5000, "memoryMB": 32, "calls": 1000 },
  "devMode": true
}
```

`events` includes the scheduled events (section 8) when the host runs them.
`builtins` lists the built-in capabilities the host offers; `net.fetch` appears
only if `network` is non-empty. `limits` are the surface's default limits per
command or event handler (section 4); a host may set others per feature.
`GRAFT.md` MUST state them.

- **Names:** capability names MUST match `^[a-zA-Z]\w*(\.[a-zA-Z]\w*)*$`. The
  name `call`, and names starting with `call.`, `net.`, `storage.`, `time.` or
  `graft.` (which name installs in the audit log, section 6), are reserved. Event names starting with `every.` or `before.` are reserved.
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
- **Input:** a flat shape or a JSON Schema (below). A **flat shape** maps each
  field to one of `string`, `number`, `boolean`, `object`, `array` or `any`. A
  `?` suffix marks a field optional. Feature commands, and a before hook's
  `changes`, take flat shapes only (sections 3 and 7).
- **Dev mode:** `true` when the host has a developer mode (section 10).
  `GRAFT.md` MUST then say how to try a feature there.
- **Version:** three numbers, like `1.4.0` (semver); anything else MUST be
  refused when the surface is created. Removing or narrowing a capability is
  a major change (section 12).
- **Deprecated:** a capability, event or before hook MAY say
  `deprecated: "Use transactions.create; this goes in 2.0"`: what to use
  instead, and when it goes. Anything but a non-empty string MUST be refused.
  The contract carries it only where it's set, and `GRAFT.md` MUST mark it
  (section 12).
- **Label:** a capability, event or before hook MAY have a `label`: the same in a
  short sentence for the people who grant it, like "Add tags to your bookmarks".
  Whatever asks a person (install requests, approvals, screens) MUST show it
  where it's set, and `does` or `means` otherwise. The contract carries it only
  where it's set. `GRAFT.md` doesn't: it's for agents.

### Inputs from a schema

A capability's `input` may be a schema the host already has, so nothing is
written twice. In the contract, `input` is then the JSON Schema (draft 2020-12)
of what a feature sends, as plain JSON, without `$schema` and `$id`. An `input`
is a schema when any of its values is an object or a list; a flat shape's
values are all strings.

- **JSON Schema** (every SDK). It MUST describe an object. The host checks:
  `type`, `enum`, `const`, `properties`, `required`, `additionalProperties`,
  `propertyNames`, `items`, `prefixItems`, `minItems`, `maxItems`,
  `uniqueItems`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`,
  `multipleOf`, `minLength`, `maxLength`, `pattern`, `allOf`, `anyOf`, `oneOf`,
  and `$ref` to the schema itself (`#`, `#/$defs/...`).
  - `title`, `description`, `default`, `example`, `examples`, `format`,
    `deprecated`, `readOnly`, `writeOnly`, `$comment`, `contentEncoding`,
    `contentMediaType`, `discriminator` and `x-` keywords only describe. They
    are never checked or filled in.
  - Any other keyword, a value a keyword can't have, and a `$ref` to anything
    else MUST be refused when the surface is made, naming the capability and
    the keyword. Ignoring one would accept what the host meant to refuse.
  - Lengths count characters (Unicode code points). `1.0` is an integer, and
    `true` isn't `1`. A `pattern` is a JavaScript regular expression with the
    `u` flag. The Python SDK translates it, and there `\s` is ASCII only.
  - Nesting and work MUST be bounded, since the input is the feature's. The
    SDKs stop at 100 levels and 500,000 checks. A slow `pattern` isn't covered
    by that: it's the host's own.
- **The host's own schema object** (each SDK's choice). In Node, a
  [Standard Schema](https://standardschema.dev) that also gives its JSON
  Schema, such as zod's from 4.2. In Python, a class with `model_json_schema`
  and `model_validate`, such as a Pydantic model. Its own library checks the
  input, so keywords aren't refused.
  - A schema that can't give its JSON Schema MUST be refused when the surface
    is made, naming the fix.
  - With zod, a coerced date is described as a string with format `date-time`.
    A choice in a union that JSON can't carry, such as `z.date()`, is left out.
    A field with no other choice is refused when the surface is made. A field
    whose input goes to the host's own function first is `any`.

`GRAFT.md` MUST give each schema's fields, their limits and descriptions.

`GRAFT.md` MUST contain the full contract, the sandbox rules (section 4) and a
feature template. It is written for coding agents: it must be enough to write a
working feature without other documentation. That includes which storage keys
are allowed, and that a feature isn't told of what it caused (section 7). The
host's words MUST NOT break its tables: a `|` in them is escaped.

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
6. A command with nothing to do (it already ran, or there's nothing to undo)
   SHOULD return a message saying so. A thrown error tells the user they have
   to change something, and says what. GRAFT.md says so.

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
6. **A run over its limits is stopped.** A run that exceeds its wall-clock,
   CPU or memory limit MUST fail with an error that says so, and nothing it
   left behind runs on. The feature's next run MUST start it afresh, from the
   same code and grants: it keeps its id, storage and schedule, and loses what
   it held in memory. A host call already under way finishes, and its answer is
   dropped. After 3 stops in a row with no run that worked in between, the
   feature MUST stay stopped in that process, with an error that says so and
   what to do, so that one that always loops can't keep the host busy.
7. **A feature doesn't hold up the host.** On a host that serves several
   people, whatever a feature does, at load, in `inspect` or in a run, MUST NOT
   stop the host from serving others meanwhile, and one user's features MUST
   NOT keep another's from running. The limits MUST hold inside the engine's
   own code too, such as a search in a long string, which never asks whether
   it should stop. Stopping one feature MUST NOT cost another its run or what
   it holds in memory. Time a feature waits for others to run, or for
   the host to start its engine, isn't counted as its own. What crosses at once is bounded: a call's input, a run's result
   or a feature's declarations over 2 MB as JSON MUST fail with an error that
   says so, without stopping the feature. A run's refused calls past the call
   limit MAY go unaudited after the first 1000. A host with one user, like a
   browser page, MAY run features on its own thread.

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

**Installing a name again replaces it.** When the user already has a feature
installed with the same `name` option, the host MUST save the new one and
remove the old one in one step, then stop the old one. The new one has a new
id, and the name's storage and schedule history. If the install fails, the old
one stays. Other users' features, and installs without a `name`, are left
alone. When several processes install one name at the same moment, exactly one
MUST remain: the one with the newest id.

**Uninstalling.** `uninstall(id, { user? })` removes one, running or not. With
`user`, the person asking, an id that isn't theirs MUST be refused as if it
didn't exist. What the feature saved (its storage and schedule history) MUST be
deleted with it, unless another install shares it, and the person SHOULD be told
so before they confirm. Installing the name again later starts afresh; replacing
it, without uninstalling first, keeps the data.

An uninstall that fails or is cut short at any step MUST be finished by calling
it again, by `forget`, by the next `restore()`, and by the next install that
would share its storage. Until then no process may run the feature, and what it
saved MUST NOT be read. So the reference SDKs first mark the install as gone in
the list, then delete what it saved, and take it off the list last.

**Forgetting a user.** `forget(user)` deletes everything the host keeps for one
user: installs, running or not, what they saved, their schedule history,
install requests, approvals, their values for the surface's secrets, their place
in lists about everybody, and their entries in an in-memory audit log.

- It MUST work for features that no longer load, MUST be safe to call again, and
  a call after one that failed halfway MUST finish the work.
- What a run still going saves after an uninstall or a forget, in any process,
  MUST be deleted too: after each write for a feature (storage, an approval, a
  schedule claim), the host checks in the store that it is still installed.
- It leaves one audit entry (section 6), which names the user and nothing of
  what was erased. The host's documentation MUST say what it can't delete:
  entries the app saved through `audit`, what extensions kept, and values for
  secrets the surface no longer declares.

**What the user has.** `features(user)` lists the ones running, and
`kept(user)` the ones `restore()` kept without running, as
`{ id, name, error }`.

### Inspect

`inspect(source)` returns what an install screen shows, before anything is
installed: `{ name, hash, commands: [{ name, does, input }], events, asks }`.
`asks` has every scope the code needs, as `{ scope, means, effect?, approval? }`:
one for each capability in `needs` (`means` is its label, or what it `does`), each before
hook, each domain and each secret. The host MUST load the code in a sandbox
that can call nothing, MUST save nothing and write no audit entry, and MUST
refuse code that doesn't fit the surface with install's errors. Strings that
come from the code are clipped, as an installed feature's are. It asks no
policy, since it has no user, and no extension.

### Restarts

Installed features MUST survive a host restart. The host saves each install
(id, user, name, origin, hash, the grants as resolved, limits, source,
install time, surface version and what it uses of the contract, section 12)
in its store, before the install succeeds: if it can't be saved,
the install fails and nothing is installed. Uninstalling removes it.

- After a restart, `restore()` runs each saved install again with the same id,
  code and grants, and returns `{ id, name, user, ok, error? }` for each.
- Every check of install runs again, the policy included, against the surface
  as it is now. One that fails is kept, not run, and tried again at the next
  `restore()`, until the host uninstalls it by id.
- After a breaking surface version, a feature that no longer fits is kept the
  same way, and one that fits moves to the new version (section 12).
- Saved code whose SHA-256 doesn't match its saved `hash` MUST NOT be run.
- Grants are saved as resolved: `"*"` is saved as the scopes it covered, so a
  scope added to the surface later is never granted by a restore.
- An id MUST NOT be used again, even after its feature is uninstalled. A second `restore()` skips
  features already running.
- A restored feature keeps its storage and its scheduled-event history, so its
  events carry on (`previous` is the last day it ran).
- Installs, install requests and approvals MAY sit in the same store as feature
  storage, under keys no feature namespace can take. They hold no secrets, but
  an approval holds the input of the call it's for.

### Several processes

A host MAY run several processes over one store, such as a web server and a
worker. The store then decides what's installed, approved, saved and fired;
what a process has loaded is a copy.

- The store then offers one atomic step, `swap(key, from, to)`: save `to` only
  if the saved text is still `from` (null: nothing is saved), and return whether
  it did. Every change that depends on what was saved MUST go through it, and
  be made again on the newer text when it lost. Without `swap`, only one
  process may use the store, and the host's documentation MUST say so.
- Before each run of a command or handler, when its turn comes, the host MUST
  check in the store that the feature is still installed, with or without
  `swap`. One that isn't MUST NOT run, and stops in that process. If the store
  can't be read, the feature MUST NOT run. A run already under way in another
  process may finish, within its limits.
- `emit`, `before` and `tick` first bring the users they concern up to date:
  features uninstalled elsewhere stop, and ones installed elsewhere run, with
  install's checks as in `restore()`. `sync(user)` does the same for one user,
  for a host about to list commands or features. A process starts nothing it
  finds in the store until `restore()` was called there.
- Installs made at the same moment MUST all be kept, each with its own id,
  except that one name keeps one (section 5, Install). An
  install request MUST be answered once, and an approval used once, whichever
  processes try.
- Each process may tick. One of them claims a period in the store before
  firing it, so a scheduled event fires at most once per period for each
  install. If that process stops in between, the period is skipped.
- The audit log, a feature's logs and run counts, and the limits on requests
  at once are each process's own.

## 6. Capability calls

For every call the host MUST check, in order, and audit the outcome:

1. A run is active, and the per-run call limit isn't exceeded.
2. The capability exists as an own property.
3. It is listed in the feature's `needs`.
4. Its scope was granted.
5. The caller's own scopes include it, if they are limited to some (section
   13, Signing in), and `canGrant(user, scope)` still returns `true`, so
   revocation takes effect immediately.
6. The input parses as JSON. The keys `__proto__`, `constructor` and
   `prototype` are rejected at any depth.
   Numbers are JavaScript numbers (doubles), in every host language.
7. The input fits the declared shape or schema. Unknown fields are rejected.
   With a schema, that means the top-level fields it doesn't name, unless it
   sets `additionalProperties` to something other than `false`; deeper ones are
   up to the schema. The message is one sentence that names each field by its
   path (`tags[0].name`) and what's expected, for a few problems at most. If
   the host's own schema object fails instead of answering, that is an internal
   error.
8. If the capability needs approval, an approval for this exact call exists
   (section 6, Approval).

Built-ins skip steps 3–5 and 8 (they need no `needs` entry or scope), except
`net.fetch`, which has its own checks in section 8.

Then the host calls the capability with `(input, { user, feature, featureId })`,
spelled in the host language's own style (`who.feature_id` in Python). The
capability MUST apply the host's normal per-user authorization for `user`.
With the host's own schema object, `input` is what that schema returns, with
its defaults and conversions. Approvals show, save and compare the JSON the
feature sent.

**Errors.** Refusals from steps 1–7 and plain errors deliberately thrown by a
capability reach the feature with their message. Any other error MUST reach the
feature only as a generic "internal error". The detail goes to the audit log.
Each SDK names its "plain error": `new Error(message)` in Node,
`CapabilityError(message)` or a bare `Exception(message)` in Python. A plain
error the system or a library made isn't deliberate: one with a `code`, an
`errno` or a `cause` in Node, or a bare `Exception` raised from another error in
Python, MUST be treated as internal.

**Results.** A capability's result MUST be serialized to JSON inside the audited
call. A result that isn't JSON (a BigInt or a cycle in Node; a set or an
arbitrary object in Python) is an internal error. Non-finite numbers aren't
JSON: Node writes them as `null`, as `JSON.stringify` does, and Python refuses
them as an internal error. Capabilities SHOULD NOT return them.

**Audit.** Every call, including refused ones, produces an entry:
`{ at, user, feature, featureId, featureHash, surfaceVersion, capability, ok, ms, deprecated?, error?, internal?, detail?, approval?, waiting? }`,
where `featureHash` is the feature's `hash`, so every entry says which code
ran, `surfaceVersion` is the surface version it was installed for, `deprecated`
is `true` when the capability is deprecated (section 12), `internal` is `true`
when `error` is an internal one, which may hold a stack trace and isn't for
users, and `approval` names the approval a call asked for or used. `waiting` is
`true` when the call didn't run because it waits for that approval. `at` is the
surface's clock (`now`), the same one features read. Field sizes MUST be
bounded. The host's `audit` callback gets each entry; one that fails, at once
or later, MUST NOT affect the call or the host.

**Installs are audit entries too**, kept and passed to `audit` like any other,
when:
- a feature is installed (`capability` `graft.install`, `outcome`
  `installed`, `ok` true);
- an extension's check refuses an install (`graft.install`, `outcome`
  `refused`, `ok` false, `featureId` null, `error` the install's error);
- a feature is uninstalled, by the host's `uninstall(id)` (running or kept
  by `restore()`), by its own `uninstall()`, or by an install that replaces it,
  once (`graft.uninstall`, `outcome` `uninstalled`, `ok` true);
- a user was forgotten (`graft.forget`, `outcome` `forgotten`, `ok` true,
  `feature`, `featureId`, `featureHash` and `origin` null, `grant` empty).

Besides the usual `at` (the surface's clock), `user`, `feature` (its name;
`null` for a kept install that had no name), `featureId`, `featureHash`,
`surfaceVersion` and `ms`, each carries `origin` as the person installing it gave it (unchecked)
or `null`, and `grant`, sorted, as in the payload of section 11's install checks (`"*"` first when
granted). An install that fails section 5's own checks before any
extension is asked is an error to the caller, not an entry, and `restore()`
writes none.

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
  featureHash, capability, does, label, input, explanation, run, status, at,
  expiresAt), and a person
  answers with `approve(id)` or `deny(id)`. Both take an optional `user`, the
  person answering: an approval of somebody else's is then refused as if it
  didn't exist.
- A capability MAY say what its input stands for, like the title behind an id:
  `explain(input, who)`, called with the checked input and the calling user when
  an approval is created, and saved with it as `explanation`. It MUST be shown
  as text next to the exact input, never instead of it, on one line without
  characters that hide or reorder, and at most 300 characters. One that throws,
  takes over 2 seconds or returns anything but text leaves `explanation` null:
  it MUST NOT fail the call or show its error.
- `run` is `{ command, input }` of the command that asked, so that the host can
  offer to run it again after a yes. It is null for an event handler's call, and
  MAY be null when it is long (the reference: over 10,000 characters). When
  another command, or another input, asks the same question while it waits, `run`
  becomes that one: the last tried is the one to offer. An event's call leaves it.
- An `approved` call goes through once: the approval is used up before the
  capability runs.
- A `denied` call fails with an error that contains `said no`, and the
  capability doesn't run.
- These errors say "the user", not the user's id: they are shown to the
  person and read by the feature, and an id reads as a name. They don't
  repeat the input, which stays out of the audit log; the host shows it with
  the approval. The same goes for the other errors, install requests and tools:
  they say "you" or "the user".
- Approvals expire 24 hours after they were asked for, by the surface's
  clock. At most 20 MAY wait per user; past that, calls fail and say so.
- Approvals are kept in the host's store: they survive a restart, and a yes
  given in one process lets the call through in another, once (section 5,
  Several processes). Uninstalling a feature drops its approvals.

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

### What a feature caused

A feature isn't told of what it did itself. While the host serves a capability
call from a feature, an `emit` or `before` made in that same async work MUST
skip that feature, and every feature whose call led to it: if F's call causes
an event, and G's handler for it makes a call that causes another, neither F
nor G hears the second. All the user's other features do. Without this, a
feature that waits for its own event waits for itself until it times out, and
two that react to each other never stop.

- This holds whether or not the feature waits for its call, and the capability
  for the event, and for what it
  starts and doesn't wait for, for a moment after it has answered (10 seconds in
  the reference SDKs). Later work isn't the call's any more.
- A feature is the installed one, not its user: a chain through two users'
  features skips both.
- Scheduled events, `audit.written` and install checks (section 11) start with
  nothing before them, and an event the app causes reaches everyone it concerns.
- The SDK follows async work with what its platform has: `AsyncLocalStorage`
  in Node, `contextvars` in Python. It doesn't cross a queue, another process or
  a client on its own. So `cause()` gives what led to the current work as JSON,
  and `causedBy(cause, fn)` does a queued job as part of it, in any process: the
  features in it are skipped, and a caller's limited scopes (section 13) still
  hold. Without that, the event counts as the app's. In a browser, which has no
  such thing yet, nothing is skipped.
- **Before hooks aren't a guard against the feature that has them.** A
  feature's own hook isn't asked about what it caused, and so not about what
  another feature does in answer to it. A rule a user wants kept for every
  feature belongs in the host, in `canGrant` or in an install
  check.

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
2. Before each handler, check the caller's scopes and `canGrant(user, scope)`
   again, as for a call (section 6, step 5). A denied handler is skipped.
3. Read each answer as one of:
   - nothing (`undefined` or `null`): go ahead;
   - `{ veto: reason }`, with a non-empty string reason (clipped to 500
     characters, which GRAFT.md MUST say): stop, and run no further handlers;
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
- Storage MUST be deleted when the last install that uses it is uninstalled
  (section 5, Uninstalling). Otherwise nothing lists it, and any later feature
  given that name could read it.
- Operations on one feature's storage run one at a time, across processes too
  (section 5, Several processes).
- When the host's store fails, the feature is told only that the app had an
  internal error in that call. What the store said (a path, a database error)
  goes to the audit log, never to the feature or the agent.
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
(1 MB in the reference) and bounded by the run's time limit. (A browser's
`fetch` hides where a redirect goes, so in a browser the reference SDK fails
that call and says so.) Requests in flight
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
- a memory limit that only the engine enforces (it never trips; see 4.4);
- a developer mode that runs on the host's own surface, reuses one copy for
  every try, ticks in the app's zone instead of the user's, ignores a failed
  step or the host's own check, or lets network domains in by default;
- a `--call` that skips the capability's input shape, reaches the built-ins,
  acts as a feature, or doesn't fail the run when it fails;
- an MCP server whose `request_install` installs on the host's own surface,
  asks for the scopes it was tried with instead of the ones it uses, or
  leaves out a before hook's, a domain's or a secret's; that acts on a
  notification, ignores `args`, hides a failed try, accepts unknown
  arguments, or doesn't clip a big result, keeps none of a clipped list, or
  doesn't say how to ask for less;
- several processes on one store (section 5): a run that doesn't check the
  store, or goes ahead when it can't be read; events that miss what another
  process installed; features started before `restore()`; a `swap` that isn't
  used, or whose loser doesn't try again; an event every process fires; a yes
  or an install request used in two processes; approvals left by an uninstall;
- data left by an uninstall, or deleted while another install shares it; a
  `forget` that leaves storage, secrets, approvals or the user's id, takes
  another user's, or repeats in its audit entry what it erased; a run that
  saves something after either;
- extensions (section 11) that aren't asked before an install, whose veto is
  ignored, that are asked again on restore or asked as the installing user,
  that see the grant as the scopes used or don't see the code; audit entries
  that never reach extensions, reach the calling user's, arrive with the
  SDK's own field names, or aren't waited for by `flush()`; trying an
  extension on the app's own Graft surface, showing a veto as an error,
  hiding a failed check or delivery, not waiting for deliveries, keeping
  two clocks, leaving the app's capabilities out of Graft's GRAFT.md, or a
  request that says the extension goes in the app, a check that never sees
  `"*"`, or a guide without the app's network domains; audit entries stamped
  with the machine's clock instead of the surface's; installs, refusals or
  uninstalls that aren't audit entries, or are only with Graft's own
  surface, on `restore()`, or for an install that failed section 5's own
  checks; install entries without each check's answer, with a refusal
  counted as ok, or whose grant drops `"*"`; a capability named `graft.…`;
- versions (section 12) that `restore()` never compares, or compares by the
  first number before 1.0; a feature that no longer fits but runs, an error
  that doesn't name `graft migrate`, or one that fits and isn't moved; an
  input or a hook's changes that narrowed and count as fitting, or only
  widened and don't; deprecated calls refused, or not marked in the contract,
  `GRAFT.md`, the audit log or `graft try`; a template that uses a
  deprecated capability; a brief against another app's contract, the wrong
  version, or without its deprecation notes or what's new; a request without
  its version, with steps from a run that failed, or without its fullest run;
- a feature told of what it caused, by itself or through others (section 7);
  a stopped feature that never runs again, or runs again without end; a name
  installed twice that leaves both; an `inspect` that needs grants or leaves
  out an ask; an uninstall for one user that takes another's; a key's scopes
  that don't limit a call, a hook, a domain, a secret or what the run causes,
  or that stay with the feature;
- a served surface (section 13) without `authenticate`, that reads a body
  before signing in, lets in a wrong token, or fails open when the host's
  check throws or hangs; that shows one user another's features, requests,
  approvals or stored steps; whose `request_install` installs, reuses an id
  for changed code, keeps requests without bound, or lets the agent's words
  pass for Graft's; that installs more than the request showed, or loses what
  it replaces when the install fails; that tries a feature on the real app, or
  tells an agent the host's own errors;
- screens (section 14) that act for a user the browser names, answer or show
  another user's things, take a request from another site or from nobody knows
  where, can be framed or cached, show the app's own errors, or offer a yes to
  a call they don't show whole.

The Python SDK keeps 389 such broken copies as a standing test
(`python/tests/test_mutations.py`).

## 10. Developer mode

A host MAY offer a developer mode: a fresh copy of the app on sample data,
where a person or their agent tries a feature before anyone installs it. It
is how the loop "write, try, fix" runs without touching real data.

**The host's side.** The surface takes `devMode` (Python `dev_mode`): a
function, sync or async, that opens a fresh copy of the app and returns

```js
{
  surface,   // a NEW surface over the sample data, never the host's own
  user,      // the sample user's id
  actions,   // optional: steps of the host's own, { sync: { does, run(input) } }
  show,      // optional: () => the sample data to show after a run
  close,     // optional: called when the try ends
}
```

`run` and `show` return an object of titled sections to show; `ok: false`
among them marks a problem the host found (a refused notification, a change
it ignored), and fails the run. Steps are lowercase words that don't clash
with the runner's own flags.

**The runner.** Each SDK ships `graft try`, run as `npx graft try` or
`python -m graft try` in the folder with the host's `graft.dev.js` or
`graft.dev.py` (or one above it, or with `--host <file>`). That file exports
the surface: as the default export in Node, as the only surface at module
level in Python. `graft guide` prints the host's `GRAFT.md`.

`graft try <feature.js> [steps] [options]` MUST:
- call `devMode` once per try, and use only the surface it returns: nothing
  touches the host's own surface, and each try starts from fresh data;
- refuse to go on when, while `devMode` ran, a surface other than the one it
  returns was restored, or one made earlier was sent events: the app's own code
  then used its real surface, usually because sample data was added too early.
  It also sets the environment variable `GRAFT_DEV` before it loads the file, so
  that the app can refuse to open its real data;
- install the feature for the sample user, granting `--grant`'s scopes, by
  default `["*"]`, which never includes network domains or secrets
  (section 5);
- run the steps in the order given, on the same data: a command (named right
  after the file, or `--run "Command" ['{json}']`), `--emit <event>
  ['{json}']` (one of the host's own events), `--before <hook> ['{json}']`,
  `--tick <day>[T<hour>],...` (set the clock to that hour, 09:00 by default,
  of each day in the sample user's time zone, then fire what is due; later
  steps keep that clock), `--call <capability> ['{json}']`, and the host's own
  `--<step> ['{json}']`;
- replace a string in a step's JSON that is `"$step1.id"` with that part of what
  an earlier step returned, as the report shows it: a command's or call's
  result, the deliveries, or a host step's sections. Steps count from 1 as
  given, and each day of a `--tick` is one. List items go by number
  (`"$step1.0.id"`). A reference to a later step, or one written another way
  (`{{step1.id}}`, `$steps[0].id`), MUST be refused before anything runs, and one
  that finds nothing fails its step, naming what is there. Any other string is
  plain text (`"$5.off"`, `"$step1 is done"`), and `"$$step1.id"` is the text
  `$step1.id`;
- with `--zone <IANA name>`, use that as the sample user's time zone;
- run `--call` as the sample user would act in the app itself: one of the
  host's capabilities (not a built-in), its input checked against the
  capability's shape, with no feature, `needs`, grant or approval, and errors
  as a feature would see them. It isn't one of the feature's calls. It is how
  an agent looks at the sample data, or sets it up, around its feature's
  steps;
- with `--approve`, after a command fails while calls wait for approval, say
  yes to them as the user would and run the same command again with the same
  input, up to 5 times; with `--deny`, say no and run it once more;
- report every step, the calls still waiting, the host's sample data after the
  run, the feature's log and its capability calls, and with `--give-back` the
  proposal (ARCHITECTURE.md, Give back);
- fail the run (exit code 1) if the install, any step, any event handler, or
  the host's own check fails. A call left waiting is listed, not a failure on
  its own: a handler may ask for a yes on purpose;
- refuse wrong arguments before anything runs, with an error naming the fix.

With no feature, `graft try` lists the host's own steps and its sample data.
`graft new <file.js>` writes the template from the host's `GRAFT.md` (its
first `js` block), named after the file, and never over an existing file. It
prints the `graft try` command that runs the template as it is: its example
command, granting the network domain and secret the template declares.
`--json` prints the report as JSON; both SDKs build the same report and print
the same text for it. The report:

```json
{
  "ok": false,
  "user": "me",
  "feature": { "name": "...", "needs": [], "commands": [{ "command": "...", "does": null, "input": null }], "events": [] },
  "steps": [
    { "step": "run", "command": "Merge", "input": {}, "ok": false, "error": "..." },
    { "step": "call", "capability": "budget.month", "input": { "month": "2026-10" }, "ok": true, "result": {} },
    { "step": "approve", "answered": [{ "capability": "transactions.merge", "input": {} }] },
    { "step": "emit", "event": "note.saved", "payload": {}, "ok": true, "deliveries": [{ "feature": "...", "ok": true, "result": null }] },
    { "step": "before", "action": "note.delete", "payload": {}, "ok": true, "result": { "payload": {}, "vetoed": null, "deliveries": [] } },
    { "step": "tick", "day": "2027-01-01", "time": "09:00", "zone": "Europe/Paris", "ok": true, "deliveries": [] },
    { "step": "--sync", "input": {}, "ok": true, "sections": { "Imported": [] } }
  ],
  "waiting": [{ "capability": "...", "input": {} }],
  "sample": { "Accounts": [] },
  "log": ["info: ..."],
  "calls": [{ "capability": "...", "ok": true, "ms": 3 }],
  "giveBack": "# Feature proposal: ..."
}
```

A failed install gives `"feature": null` and `"install": { "error" }`, and no
steps run. Developer mode is only as safe as the copy the host opens: the
runner can't tell sample data from real data, so the host MUST build the
returned surface over sample data, and SHOULD give it a fake network.

### Over MCP

`graft mcp` (`python -m graft mcp`) serves the same developer mode to an agent
as an [MCP](https://modelcontextprotocol.io) server: JSON-RPC 2.0, one message
per line, over stdio. An agent reaches the surface without being handed a
file, and a person still decides what gets installed. The host is found as for
`graft try`; without `devMode` the command refuses to start, naming the fix.

The server MUST:
- answer `initialize` with the protocol version the client asked for when it
  supports it (otherwise the latest it supports; at least `2025-06-18`),
  `capabilities: { tools: {} }` and `serverInfo.name` `"graft"`; answer `ping`
  with `{}`; never answer a notification, nor act on one;
- list exactly four tools in `tools/list`, each with an input schema:
  - `guide` `{ part? }`: the host's `GRAFT.md`, as text. One over 10,000
    characters comes in parts of at most that, numbered from 1 (the default),
    so an MCP client doesn't refuse it. A part ends where a section does when
    it can, and between two lines otherwise. Each says which of how many it
    is, and each but the last how to get the next. Together they hold the
    whole file;
  - `try` `{ code?, args? }`: `graft try` with `code` as the feature's source
    and `args` as what follows the file on the command line. The result is the
    report as text and as `structuredContent`, and `isError` is `true` when the
    run failed. With no `code`, the host's steps and sample data. Any value
    (a step's result, a host step's section, a delivery's result, a sample
    section) longer than 4,000 characters as JSON is clipped in both forms, so
    an MCP client doesn't refuse the result. A list keeps its first items
    whole and ends with a note of how many more there are; anything else
    becomes the start of its JSON text. Either way, the note says how to ask
    for less. If the whole report is still over 10,000 characters as JSON,
    every value is cut to 1,000 instead, and if that isn't enough to 250: each
    step still shows, with whether it worked. A step's error is cut the same
    way, to its first characters and a note of how long it was. Calls of the
    same capability in a row, all `ok`, are one entry with `times` and their
    total `ms`. A `try` takes at most 50 steps, and more are refused, naming
    the limit. A value over 256 KB as JSON is cut as soon as its step is done,
    so a long run can't fill memory;
  - `migrate` `{ code, from? }`: the migration brief for the feature's code
    (section 12), as text and as `structuredContent`. It changes nothing;
  - `request_install` `{ code, grant?, why? }`: install the feature on a
    developer-mode surface for the sample user with `grant` (default `["*"]`)
    to check it, then hand the host's `save` the request below. It MUST NOT
    install the feature anywhere else, and saves nothing when the check fails;
- give a tool's failures (wrong arguments, a feature that doesn't install, no
  developer mode) as a result with `isError: true` and text naming the fix,
  and protocol mistakes as JSON-RPC errors: `-32700` for a line that isn't
  JSON (with `id: null`), `-32600` for one that isn't a request, `-32601` for
  an unknown method, `-32602` for an unknown or missing tool name.

The request asks for exactly the scopes the feature uses: the scope of each
capability in its `needs`, of each before hook it listens for, `net:<domain>`
for each network entry and `secret:<name>` for each secret, whatever it was
tried with:

```json
{
  "name": "TODO tagger",
  "file": "todo-tagger.js",
  "hash": "sha256:…",
  "grant": ["notes:read", "notes:write", "ai"],
  "needs": ["notes.list", "notes.update", "ai.summarize"],
  "commands": ["Show my TODOs"],
  "events": ["note.saved"],
  "network": [],
  "secrets": [],
  "why": "Lists my TODOs.",
  "surfaceVersion": "1.0.0",
  "tried": ["Show my TODOs"]
}
```

`file` is the feature's name in lowercase words joined by dashes.
`surfaceVersion` is the version it was checked on, and `tried` the `args` of
the fullest `try` of exactly this code, in this server's life, in which every
step worked: the one with the most steps, the later of two equals (`null` if
there was none); both are for migrating it later. The request also comes as Markdown for the person: each scope with the calls it allows,
their effect and whether each asks first, what the feature adds, and the
code's hash, version and steps. It tells the person to install it under its
name, so its storage carries over to later versions. The command line saves
both, with the code, in `graft-requests/` next to the host's `graft.dev.js`, replacing an earlier request for the same
feature, and the person installs it the host's usual way, or deletes it.

## 11. Graft's own surface

A host may open Graft's own surface on its app, so whoever runs the app can
extend Graft itself: check each feature before it's installed, and receive
the audit log. Extensions are ordinary features installed there, under the
same needs, grants, limits and audit as any feature. There is no plugin API
besides it: Graft uses that surface's `before` and `emit` as any host uses
its own.

The host passes `extensions: { user }` (Python `extensions={"user": ...}`).
`user` is required: the one user whose extensions Graft asks and tells, since
events and hooks reach one user's features (section 7). The host MAY also
pass the options of section 2 that aren't the surface's own definition:
`canGrant`, `audit`, `limits`, `network`, `secrets`, `secretStore`, `store`,
`fetch`, `now`, `timeZone`, `approve`, `schedule` (in the SDK's spelling).
`fetch` and `now` default to the app's. Anything else MUST be refused when
the surface is created, naming what it takes. The surface is then
`app.extensions` (null without the option); extensions are installed with
its `install`, as `user`.

The surface MUST be named `Graft`, and offer:
- `features.list` `{ user: string }`, scope `features:read`, effect `read`:
  the features installed on the app for that user, oldest first, each
  `{ id, name, hash, origin, surfaceVersion, grant, installedAt }`, `grant`
  sorted;
- the before hook `feature.install`, scope `features:check`, with no
  `changes`;
- the event `audit.written`.

**Install checks.** Before a feature is installed on the app, after the
checks of section 5 pass and before it's saved, the host MUST call
`app.extensions.before("feature.install", payload, { user })` with:

```json
{
  "user": "ana",
  "name": "TODO tagger",
  "hash": "sha256:…",
  "origin": null,
  "needs": [{ "capability": "notes.list", "scope": "notes:read", "effect": "read" }],
  "scopes": ["notes:read", "net:api.example.com"],
  "grant": ["net:api.example.com", "notes:read", "notes:write"],
  "network": ["api.example.com"],
  "secrets": [],
  "commands": ["Show my TODOs"],
  "events": ["note.saved"],
  "source": "export const name = …"
}
```

`name` is the name the feature will have; `scopes` are the scopes it uses, as
in section 10's install request, and `grant` the ones being granted, sorted.
When the user grants `"*"`, `grant` MUST keep `"*"` (first) and also list
every scope it stands for, so a check can refuse "everything" and still test
for one scope. `origin` is as the person installing it gave it, unchecked,
or `null`. An extension runs as the user who installed it on Graft's
surface, whatever triggered it, so its storage is that user's in commands,
events and checks alike.
On a veto the install MUST fail with an error that names the extension and
gives its reason, and nothing is installed or saved. A check that fails is
skipped, as any before hook (section 7): `canGrant` stays the policy that
fails closed. `restore()` MUST NOT ask the checks again, and installs on
Graft's own surface aren't checked.

**Audit export.** After writing each audit entry, if any of `user`'s
extensions listen for `audit.written`, the host MUST queue a copy for them,
with the spec's field names, and deliver the queue with
`emit("audit.written", { entries, dropped }, { user })`: oldest first, at
most 100 entries per delivery, one delivery at a time, never delaying the
call that wrote the entry. Entries written while no extension listens are
not kept. At most 1,000 entries wait; past that the oldest are dropped and
counted in the next delivery's `dropped`. An extension's own calls are
audited on Graft's surface (its `audit` option), never on the app's, so an
exporter never sees its own requests. `flush()` on the app MUST resolve only
once every queued entry has been delivered; a host calls it before it stops.

Install, refusal and uninstall entries (section 6, Audit) go to them too. An
install or refusal also carries `checks`: each check's answer, in order, as
`{ feature, ok, veto?, error? }`, so a refusal shows every check's reasons.
For example:

```json
{
  "at": "2026-12-17T09:30:00.000Z",
  "user": "ana",
  "feature": "Loan reconcile",
  "featureId": null,
  "featureHash": "sha256:…",
  "surfaceVersion": "1.0.0",
  "capability": "graft.install",
  "ok": false,
  "ms": 4,
  "outcome": "refused",
  "origin": "https://github.com/ana/tools/blob/3f2c1e0/loan.js",
  "grant": ["*", "budget:read", "transactions:write"],
  "checks": [{ "feature": "Install gate", "ok": true, "veto": "…" }],
  "error": "Loan reconcile wasn't installed: the \"Install gate\" extension refused it: …"
}
```

### Trying extensions

When the app has `devMode`, Graft's own surface MUST have one too, so
section 10 applies to extensions unchanged: `graft try`, `graft new` and
`graft mcp` with `--extensions` (both CLIs) work on Graft's surface, and its
GRAFT.md's "Trying a feature" says to. Its developer mode opens the app's,
and returns the Graft surface of the app's sample copy, as that copy's
extensions user; the app's surface and its own Graft surface are never
touched. If the sample copy has no extensions, it fails naming the fix. It
adds two steps before the app's own:
- `--install { file | source, grant?, origin?, name? }` installs a feature
  in the sample copy for the sample user (grant default `["*"]`). Its
  sections are `Installed` (name, id, hash, commands) or `Refused` (`by`,
  `reason`) when a check vetoed it, which is not a failure, and `Checked by
  (before.feature.install)`, each check's delivery. A check that failed
  marks the step failed. Any other install error fails the step;
- `--app-run { command, input? }` runs a command of a feature installed in
  the sample copy, as the sample user.

After `--install`, `--app-run` and each of the app's own steps, the host
MUST wait for `flush()` and add `Sent to extensions (audit.written)`: each
delivery as `{ feature, entries, ok, result | error }`. A failed delivery
marks the step failed; a step that throws after writing entries still shows
them, with its error under `Failed`.

The two surfaces share one clock: the sample copy's `now` follows its Graft
surface's, so `--tick` (listed whether or not Graft's surface has scheduled
events) moves both, and the steps after it run then. Graft's GRAFT.md lists
the app's capabilities (name, does, scope, effect, input), since checks read
them in `needs` and audit entries name them, and a feature installed with
`--install` calls them; and the network domains and secrets the app allows,
since the app refuses others before any check runs. Over MCP, the tool descriptions say the server is
already on Graft's surface, and `request_install`'s Markdown says the
feature goes in "Graft's own surface on <app>, as an extension".

## 12. Versions

A host changes its surface without silently breaking the features its users
installed. The host does the bookkeeping: a feature declares nothing about
versions.

**The breaking part** of a version is its first number, or its first two
before 1.0 (`0.3` of `0.3.2`), as in semver. Two versions whose breaking
parts differ are a breaking change, in either direction.

### What an install records

Each install records the surface's `version` as `surfaceVersion`, and what
the feature uses of the contract: the scope and input fields of each capability
in its `needs`, and the scope and `changes` of each before hook it handles.
`surfaceVersion` shows on the installed feature, in `features.list`
(section 11) and in every audit entry (section 6).

A schema's top-level fields are recorded like a flat shape, by type only:
`{ "due": "string|null?", "count": "integer" }`, with `"*": "any?"` if it takes
other fields too.

### Deprecations

A deprecated capability, event or before hook works as before. `GRAFT.md` MUST
mark it with its note and tell authors not to use it, and the feature
template MUST use one that isn't deprecated when there is one. An audit entry
for a call to a deprecated capability carries `deprecated: true`, so the
owner sees who still depends on it; `graft try`'s report gives the note.

A note SHOULD name everything its replacement does differently, above all a
default: shapes don't show it, so nothing can check it, and a feature that
leaves the field out changes meaning without an error. Say "Use
`transactions.create`; pass `cleared: true`, which was the default here".

### After a breaking version

`restore()` compares each install's `surfaceVersion` with the surface's. When
the breaking part differs, the host MUST check that the feature still fits,
before section 5's own checks:
- each capability, event, before hook, network domain and secret it uses
  still exists;
- each capability takes any input that fit the recorded shape: no field gone,
  none of another type (`any` takes every type, and `number` takes `integer`),
  none newly required. A flat shape and a schema compare the same way. Only
  top-level fields and their types count: a narrower limit, a shorter `enum` or
  a change deeper inside still fits, and the migration brief shows it;
- each before hook still lets it change every field it could, with the same
  type;
- each scope is the recorded one, or one the install was already granted.

If it fits, it runs, and its record moves to the new version and what it uses
of that. If it doesn't, it MUST be kept and not run, as for any failed check,
with an error that names both versions, everything that is gone or changed,
and `graft migrate`. Its record stays as it was, so it runs again if the host
goes back.

Otherwise nothing is compared: section 5's checks apply, and the recorded
version stays the one the feature was installed for. A record with no
`surfaceVersion`, from a host that didn't save it, passes section 5's checks
and is then given the current one. A new install has nothing recorded to
compare with, so it gets section 5's checks only.

The check reads the code's declarations, not its calls: a feature that never
passes a removed optional field is refused too. Its brief says that code whose
calls already fit can stay the same: installing it again records the new
version. The host can't see a change of meaning: a field that keeps its
name and type, and now holds cents instead of dollars, passes. Such a change
SHOULD rename the capability or the field.

### Migrating a feature

The host saves its contract for each version it releases, as the JSON of
section 2. The command line prints it (`graft contract >
contracts/1.4.0.json`) and reads every JSON file in `contracts/`, next to the
host's `graft.dev.js`.

`graft migrate <feature.js> [--from 1.4.0]` (over MCP, `migrate`) writes a
**brief** for an agent. It MUST NOT install or change anything. It compares
two contracts of this surface (by name): the current one, and the one the
feature was written for, which is, in order:
1. the version given with `--from`;
2. the `surfaceVersion` of the saved install request with the same hash, or
   the hash of the same code with or without a last newline, which agents
   drop when they copy it;
3. the newest saved version with another breaking part, and older than the
   current one;
4. the newest saved older version.

With no such contract, or code that doesn't load, it fails, naming the fix.
The brief is Markdown, and as JSON
`{ name, hash, from, to, fits, problems, changed, tried, markdown }`. It MUST
say:
- both versions, why it compares with that one, and whether the feature still
  fits, with the problems as `restore()` words them;
- each thing the feature uses that is gone, changed or newly deprecated, as it
  was and as it is, with its deprecation note and what that note names;
- what's new in the current version, and that other things changed;
- what to do: change only what's needed, or nothing if its calls already fit;
  keep the feature's `name`, its
  commands and what it stores; look for changed units and defaults; try it; ask a person
  to install it;
- the steps saved with its install request (`tried`), if any, as a
  `graft try` line, and its commands and events;
- its code, and the code's hash; over MCP, where the agent has just sent the
  code, only the hash.

The agent then edits the code, runs `graft try`, and requests an install
(section 10). A person approves it, installs it under the same name, and
uninstalls the old one.

## 13. Serving a surface

A host may serve its real app to its users' agents over MCP, so that an agent
on another machine can do, for one person, what developer mode does on the
host's: read the guide, try a feature on sample data, ask for an install, and
run what that person installed. In the reference SDKs this is `endpoint()`,
`serve()` and the `graft serve` command.

Two things are never served. Installing is a person's act, and so is approving
a call. Nothing an agent sends can do either.

### Signing in

Who is calling is the host's to say. `surface({ authenticate })` takes a
request's headers (names in lowercase) and returns the signed-in user's id, or
nothing. The host:
- MUST refuse to serve a surface without `authenticate`, naming it, and one
  without a developer mode;
- MUST ask `authenticate` on every request, and before reading the body: there
  are no sessions;
- MUST refuse a request when it returns nothing, throws, or takes over 5
  seconds. An answer of any other shape than the two here signs nobody in
  either: the request gets `500`, saying what `authenticate` should return.

It may also return `{ user, scopes }`, for a key limited to some scopes. What
that request runs, and everything the run causes, may then use only those
scopes, whatever a feature was granted: a capability, a before hook, a
`net:<domain>` or a `secret:<name>` that needs another MUST be refused, naming
the scope. The limit is the request's, not the feature's: another caller's run
of the same feature at the same moment has its own. Asking for an install stays
allowed, since a person answers it. No `scopes` means no limit, and an empty
list allows none. A hook that is skipped this way lets the action go ahead, as
any skipped hook does (section 7).

Graft doesn't issue, store or check tokens itself.

### The endpoint

One path takes MCP's Streamable HTTP. In Node, the function `endpoint()`
returns takes a web `Request` and returns a `Response`, or takes Node's
`(request, response)` and answers it, or takes a plain object. In Python it is
a function of `(method, headers, body)`, and an ASGI app. A body that something
else read first MUST be an error that says to mount the endpoint before it. It answers each POST with one JSON
object and never opens a stream. In this order, the host MUST:
1. answer `405` to anything but `POST`;
2. answer `403` to a request with an `Origin` header: browsers send one, and
   no web page is a client here;
3. answer `401` with `WWW-Authenticate: Bearer` when nobody is signed in,
   saying nothing about the app or its users;
4. answer `415` unless the body is `application/json`;
5. answer `429` when the user already has 4 requests running;
6. answer `413` to a body over 1 MiB, without reading the rest of it;
7. answer `400` to what isn't one JSON-RPC message in UTF-8, `202` with no
   body to a notification, and `200` to a request it handled, errors of the
   tools included.

Every answer carries `Cache-Control: no-store`.

It speaks both kinds of MCP. Versions up to `2025-11-25` start with
`initialize` (section 10). From `2026-07-28`, each request names its version
in `params._meta`, and the host MUST:
- answer `server/discover`, `tools/list` and `tools/call`, each result with
  `resultType: "complete"`, and the first two with `ttlMs: 0` and
  `cacheScope: "private"`, since they name the user;
- refuse with `400` and `-32020` when the headers `MCP-Protocol-Version`,
  `Mcp-Method` or, for `tools/call`, `Mcp-Name` (decoded if it is
  `=?base64?…?=`) are missing or differ from the body;
- refuse an unknown version with `400` and `-32022`, listing the ones it
  speaks, and an unknown method with `404` and `-32601`.

`graft mcp` answers both kinds too, over stdio.

### The tools

The four of section 10, and three on the real app, always for the signed-in
user:
- `guide` is the app's `GRAFT.md`, with how to try a feature;
- `try`, `migrate` and the check in `request_install` run in the developer
  mode. The reference SDKs run each call in a process of its own, which holds
  none of the real app's state: of the environment it gets only what it needs
  to run (`PATH`, `HOME`, the temporary folder, the locale and time zone) and
  the variables named `GRAFT_DEV_*`. They stop it after 60 seconds, when the
  caller hangs up, and when the server stops, and run one at a time for each
  user and two in all. The process cuts its answer down itself, and the server
  reads at most 4 MiB of it. `migrate` finds the version and the
  steps of the user's own installed features and requests;
- `features` `{}`: the user's running features with their commands and scopes,
  the ones `restore()` kept without running and why, and their install
  requests with each one's `status`;
- `run` `{ feature, command, input? }`: run a command of a running feature of
  theirs, by id, or by name if only one has it. The result is
  `{ ok, feature, id, command, result | error }`, clipped at 10,000 characters;
- `approvals` `{}`: the calls waiting for the user (section 6). Answering them
  is not a tool.

A feature of someone else's MUST look exactly like one that doesn't exist.

A failure of the host's own (its store, its developer mode, its files) is not
the agent's to read. The agent MUST be told only that the app had a problem,
and the details go to the host's log.

### Install requests

`request_install` checks the feature on the sample data as in section 10, then
keeps a request on the surface, in the host's store. It MUST be refused, with
nothing kept, when:
- the policy doesn't let this user grant a scope it needs;
- the developer mode is at another version than the app;
- the user already has 20 waiting for other features;
- the user's kept requests would together pass 2 MiB, after dropping their
  denied ones, oldest first.

A request holds what section 10's holds, with `id`, `user`, `at`, `source` and
`status`: `waiting` or `denied`. The host answers it:
- `installRequests(user?)` lists them, each with `replaces` (that user's
  installs of the same name) and `markdown`, the request for a person to read;
- `approveInstall(id, { user? })` installs exactly that code, with exactly
  those scopes and that name, through every check of section 5, with
  `install request <id>` as its origin. It records the steps it was tried
  with. As any install of that name, it replaces what the user had (section 5). An install that
  fails leaves the request waiting, and what's installed as it was;
- `denyInstall(id, { user? })` marks it denied, which `features` shows.

An id MUST only ever stand for what it first showed. A changed request for the
same feature takes a new id and replaces the old one, whose id stops working,
so nobody approves code they didn't see. Asking again for the same thing gives
the same request.

With `user`, the person answering, an id of somebody else's MUST be refused as
if it didn't exist. A host SHOULD pass it whenever the id comes from that
person's own screen. `approve` and `deny` (section 6) take it too.

The name, the commands, the reason and the steps are the agent's words. In
`markdown` each MUST be one line without control characters, with Markdown's
own characters escaped, and cut to a bounded length, so that none can pass for
what Graft says or bury it. Characters that show nothing or reorder text
(Unicode's format characters) are removed, and ones that only look like a
space become one. `&` and `@` are escaped, and so are `://` and `www.`, since
GitHub's Markdown makes links of bare addresses. The code sits in a fence
longer than any run of backticks in it. This holds for section 10's requests
too.

The error `approveInstall` gives is one plain line too, since a feature's own
words can be in it (a load error, an install check's veto).
`graft serve`'s terminal prints the agent's and the features' words as plain
lines, and up to 500 characters of a waiting call's input.

### What the host still has to do

- Serve it over TLS. `graft serve` listens on this machine only unless told
  otherwise, and warns when it isn't.
- Give out tokens that are long, random and revocable, and compare them in
  constant time. Graft doesn't slow down guessing.
- Keep real keys and data out of the developer mode: anyone who can sign in
  can run code there.
- Features run in the app's own process, off its main thread (section 4). One
  that spins uses a core for up to the CPU limit each time, so lower `limits`
  where many people share a machine.

## 14. Screens

A host may serve ready-made screens to its users over HTTP: in the reference
SDKs, `panel()` and the `<graft-panel>` element. The paths and fields are the
SDK's own. What such a host must do:

- **Who.** The user MUST come only from the app's own session. An id in a
  request that belongs to somebody else MUST be refused as if it didn't exist,
  for every action. A sign-in check that throws, takes too long or returns
  anything but a user's id MUST sign nobody in.
- **From where.** An action MUST be refused unless the browser says it comes
  from the app's own site (`Sec-Fetch-Site: same-origin`, or an `Origin` whose
  host is the request's `Host`), and also when it says nothing. Answers MUST NOT
  be readable, framed or cached by others.
- **What is shown.** The app's own errors MUST NOT be, in answers or in the log.
  An approval MUST show its whole input, or offer no yes. Offering to run the
  command again after a yes MUST show that command's whole input too, since it
  does more than the call: an agent may have written it. A failed run MUST show
  its own error, not another run's question. Before saying what code would
  replace, the host MUST look at what other processes installed. Long results are cut,
  and say so. Names, reasons and results are a feature's or an agent's own
  words: they MUST be shown as text, marked as theirs, without characters that
  hide or reorder.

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
- **Queued jobs:** `cause()` and `causedBy(cause, fn)` carry what led to a job
  through a queue (section 7).
- **`graft try`** takes `"$step1.id"` in a step's JSON and `--zone`, numbers
  steps as they were given, and names the app's own file and line when loading
  its developer mode fails (section 10).
- **Words for people:** `label` on capabilities, events and before hooks (section
  2), and `explain` for what an approval's input stands for (section 6).
  Approvals gained `label` and `explanation`; texts say "the user", not the id.
- **Uninstalling deletes what a feature saved** (section 5), where it used to
  stay under the feature's name, listed nowhere. `forget(user)` deletes
  everything kept for a user. Storage of named features uninstalled before this
  is still in the store, under keys that start with `["<user>","name",`.
- **Several processes on one store:** with a store that has `swap`, an install,
  an uninstall or an answer in one process holds in the others, and scheduled
  events fire once (section 5, Several processes). Approvals are saved, so
  listing and answering them became asynchronous.
- **Inputs from a schema:** a capability's `input` may be a JSON Schema, or a
  schema object the host already has, such as zod's or a Pydantic model
  (section 2, Inputs from a schema). The contract then carries the JSON Schema.
- **Which code ran:** each install records `hash` (SHA-256 of the source) and
  an optional `origin`, and every audit entry carries `featureHash`
  (section 5).
- **Limits in the contract:** `limits` gives the default time, memory and call
  limits, and GRAFT.md states them, so a feature can tell whether its work
  fits.
- **Developer mode:** a host may offer `devMode`, and `graft try` (both SDKs)
  runs a feature there on fresh sample data, with steps in order, and reports
  what happened (section 10). `--call` calls the host's capabilities directly,
  to look at the sample data or set it up. The contract gained `devMode`, and
  GRAFT.md a "Trying a feature" section when it's true. This replaces Actual's
  own `try.js`. GRAFT.md also says a command with nothing to do returns a
  message rather than throwing (section 3, Commands).
- **Developer mode over MCP:** `graft mcp` (both SDKs) serves `guide`, `try`
  and `request_install` to an agent over stdio. `request_install` never
  installs: it saves the code and a request for exactly the scopes the feature
  uses, for a person to approve (section 10, Over MCP).
- **Graft's own surface:** a host may pass `extensions: { user }` and get
  `app.extensions`, where extensions are ordinary features that check each
  install (`before.feature.install`) and receive the audit log
  (`audit.written`), with `flush()` to wait for them, and a developer mode
  of its own for `graft try --extensions` (section 11). There, installs,
  refused installs and uninstalls are audit entries too (`graft.install`,
  `graft.uninstall`, with origin, grant, outcome and each check's answer),
  and capability names starting with `graft.` are reserved.
- **Versions:** installs record the surface's version and what they use of it;
  capabilities, events and before hooks may be `deprecated`; after a breaking
  version `restore()` runs the features that still fit and keeps the rest,
  naming `graft migrate`, which briefs an agent from saved contracts
  (section 12). A surface's `version` must now be three numbers. `graft mcp`
  gained `migrate`, and install requests `surfaceVersion` and `tried`.
- **Serving a surface:** a host may pass `authenticate`, and `graft serve`
  (both SDKs) serves its real app to its users' agents over MCP's Streamable
  HTTP (section 13). It adds the tools `features`, `run` and `approvals`.
  Install requests are kept on the surface, and only a person's
  `approveInstall` installs one. `approve` and `deny` gained `user`. `graft
  mcp` now also answers MCP `2026-07-28`.
- **`"*"` keeps what's listed next to it (fix):** in 0.2 hosts, `"*"` replaced
  the whole grant list, so `["*", "net:api.example.com"]` silently dropped the
  domain. Now the other entries are kept, each still checked by the policy.

- **What opening a surface on an app asked of its host (changed):** a feature
  isn't told of what it caused (section 7); a run stopped for its limits no
  longer stops the feature for good (section 4); `inspect`, `kept`, `user` on
  `uninstall`, and an install that replaces its name (section 5); installs are
  audit entries on every surface, and `internal` marks errors that aren't for
  users (section 6); `authenticate` may limit a caller's scopes (section 13).
- **A feature doesn't hold up the host (changed):** not with a loop, and not
  with what it hands over, which is bounded (section 4.7).
- **Screens:** what a host that serves them must do (section 14), and an
  approval's `run`, the command to run again after a yes (section 6).

## Changes in 0.2

Network access, storage, time and scheduled events (section 8) came from the
Actual Budget proof of concept, where an agent built six features from the
contract alone (see `examples/actual-budget/RESULTS.md`). Event handlers now
run one at a time in install order.

## Open questions after 0.3

- **Optional secrets:** a feature that works with or without a key (ntfy's
  public topics) must still be granted the secret to install.
- **Approval from event handlers:** a yes is used only when the same call is
  made again. A feature that merges on an event and has no command to rerun
  (Actual #8768 v1) never uses its yes. A fresh agent (#5651 v2) worked
  around it by asking from the handler and using the yes from a command.
- **More of Graft for extensions:** give-back formatters and developer-mode
  sample data aren't seams yet. Installs on Graft's own surface (the
  extensions themselves) are entries in its own audit log, not the app's.
- **Provenance:** `origin` is whatever the installer says. A check can tie
  code to a reviewed repository only through hashes the owner imports;
  signatures from the repository are the later step.
- **Asking before a call that would fail:** approval is checked before the
  capability runs, so a call the capability will refuse (Actual's merge of two
  different amounts) still asks, and fails only after the yes.

- UI slots: declarative descriptions of buttons, panels and views that the host
  renders.
- **Updating an installed feature:** installing a name again replaces it
  (section 5). There is no way back yet; SHARING.md's update has one.
