# Architecture

## Three nouns

| Noun | Who writes it | What it is |
| --- | --- | --- |
| **Surface** | The company | The seams of an app: *capabilities* features can call, and *events* features can react to. |
| **Feature** | A user, a team, or their coding agent | Plain JavaScript that declares what it `needs` and adds `commands` and `on` handlers. |
| **Grant** | The user installing it, within company policy | The scopes a feature may use. |

Everything else is detail.

```
   Company's app                                    Sandbox (one per feature)
 ┌──────────────────────────┐                     ┌──────────────────────────┐
 │  private code, models,   │                     │  feature.js              │
 │  data, licensed libs     │                     │                          │
 │          ▲               │                     │  graft.notes.list()  ────┼──┐
 │          │ run()         │   JSON in, JSON out │                          │  │
 │  ┌───────┴────────────┐  │ ◀───────────────────┼──────────────────────────┼──┘
 │  │  Surface           │  │   checked: needs,   │  commands, on handlers   │
 │  │  capabilities      │  │   grant, policy,    │                          │
 │  │  events  ──────────┼──┼──▶ input shape      │  no network, no files,   │
 │  └────────────────────┘  │   audited           │  no imports, CPU + memory│
 └──────────────────────────┘                     │  limits                  │
                                                  └──────────────────────────┘
```

## Trust model

A feature can never do more than the person who installed it.

1. **Nothing by default.** Features run in a QuickJS WebAssembly sandbox. There
   is no `fetch`, no `require`, no file system, no clock tricks into the host.
   The only way out is `graft.*`.
2. **Declared.** A feature lists the capabilities it `needs`. Calling anything
   else fails, even if the scope was granted.
3. **Granted.** Each capability belongs to a scope (`notes:read`). The user
   grants scopes at install time. The company's `canGrant` policy decides which
   scopes which users may grant. It is checked at install *and* on every call,
   so revoking access takes effect immediately, and it fails closed: only a
   literal `true` allows. `"*"` expands to concrete scopes, each one checked.
4. **Acting as the user.** Every capability receives `{ user, feature }`, so the
   host applies its normal per-user authorization. Events are only delivered to
   features installed by the user they concern.
5. **Checked at the boundary.** Inputs are validated against the capability's
   declared shape; unknown fields and prototype keys (`__proto__`,
   `constructor`, `prototype`, at any depth) are rejected. Data crosses as JSON
   only, so no host object, function or prototype ever enters the sandbox.
6. **Bounded.** Each feature has its own WebAssembly instance. CPU time,
   wall-clock time, memory, and capability calls are limited per run, and
   capability calls are only accepted while a command or event handler is
   running. A feature that times out is stopped for good until reinstalled.
7. **Quiet about internals.** A capability that throws a plain `Error` sends its
   message to the feature. Any other error (a driver error, a `TypeError`)
   reaches the feature as "internal error"; the detail stays in the audit log.
8. **Recorded.** Every capability call, refused ones included, is written to the
   audit log: who, which feature (by host-assigned id), which capability,
   outcome, and duration. Logs and entries are size-bounded.

## The agent contract

`surface.describe()` renders `GRAFT.md`: what the app is, every capability with
its input shape and scope, every event, the rules of the sandbox, and a feature
template. This file is the whole API as far as a coding agent is concerned. Put
it in a repo, point Claude or any agent at it, and ask for a feature.

`surface.contract` is the same information as JSON, for tools.

## Lifecycle

```
describe ──▶ write feature ──▶ install (grant) ──▶ run command / receive event ──▶ uninstall
 GRAFT.md      agent or human     checks needs,        sandboxed, audited
                                  scopes, policy
```

## What v0 is and isn't

v0 is an in-process Node library: a company embeds it, users' features run in
sandboxes next to the app. That's enough to prove the model end to end.

### Roadmap

1. **Contract versioning.** Surfaces declare versions and deprecations;
   `graft migrate` asks an agent to update features to a new surface version.
2. **UI slots.** Let features add buttons, panels and views in named places in
   the host's UI, rendered by the host from declarative descriptions.
3. **Expose over the network.** The same surface served over HTTP and as an MCP
   server, so features can live outside the host's process and agents can
   explore surfaces live.
4. **Registry.** Share features across a team, an org, or publicly, with review
   and approval workflows for companies.
5. **More languages for hosts.** Python and Go host SDKs speaking the same
   contract.
6. **Scaffolding.** `npx graft new feature` and `npx graft add` to cut setup to
   one command on each side.
