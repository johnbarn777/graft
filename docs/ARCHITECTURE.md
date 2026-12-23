# Architecture

This describes the reference Node SDK. The rules every Graft-compatible host
follows are in [the Graft Protocol](SPEC.md).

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
   Commands that declare an input shape get the same check on their input
   before they run, against the shape read at install.
6. **Bounded.** Each feature has its own WebAssembly instance, entered off the
   app's own thread, so a loop holds up nobody else. CPU time,
   wall-clock time, memory, and capability calls are limited per run, and
   capability calls are only accepted while a command or event handler is
   running. A run that goes over is stopped, and the next one starts afresh; after
   3 stops in a row the feature stays stopped in that process.
7. **Quiet about internals.** A capability that throws a plain `Error` sends its
   message to the feature. Any other error (a driver error, a `TypeError`)
   or a plain one with a `code` or a `cause`, reaches the feature as "internal
   error"; the detail stays in the audit log.
8. **Keys stay with the host.** A user stores an API key with the host once.
   A feature granted `secret:<name>` can have it added to a request to that
   secret's one domain, never read it: echoes in responses read `[secret]`,
   and the audit log names the secret, not its value.
9. **Asked first, never jammed.** A host can ask a user's features before it
   acts (`before`). They can stop the action with a reason, or change only
   the fields the host allows; a handler that fails is skipped, so a broken
   feature never blocks the user. Neither hooks nor events reach the feature
   that caused them, so features don't loop or wait for themselves.
10. **Recorded.** Every capability call, refused ones included, and every install
   and uninstall is written to the
   audit log: who, which feature (by host-assigned id), which capability,
   outcome, and duration. Logs and entries are size-bounded.
11. **An agent asks, a person answers.** Served to agents (`graft serve`),
   every request is signed in by the host's own `authenticate`, and reaches
   only that user's features, within the key's scopes if it has fewer. An agent can ask for an install and run what's
   installed. Only a person, in the host's own UI, installs a feature or
   approves a destructive call. Agents' trial runs happen in a separate
   process on sample data.

## The agent contract

`surface.describe()` renders `GRAFT.md`: what the app is, every capability with
its input shape and scope, every event, the rules of the sandbox, and a feature
template. This file is the whole API as far as a coding agent is concerned. Put
it in a repo, point Claude or any agent at it, and ask for a feature.

`surface.contract` is the same information as JSON, for tools.

## Lifecycle

```
describe ──▶ write ──▶ try ──▶ install (grant) ──▶ run / receive events ──▶ give back
GRAFT.md     agent     dev mode   needs, scopes,     sandboxed, audited     proposal for
                       on sample  policy                                    maintainers
                       data
```

**Give back.** `feature.giveBack({ why, request })` packages a feature as a
Markdown proposal for the app's maintainers: what it does, the capabilities and
scopes it touches, how often it actually ran and failed (from the audit log),
and its code. Maintainers integrate it, take inspiration from it, or throw it
away. Until they decide, it costs them nothing.

## What the reference SDK is and isn't

The reference SDK is an in-process Node library. A company embeds it, and users'
features run in sandboxes next to the app. That's enough to prove the model end
to end, on a real app (`examples/actual-budget`), and against the language-neutral
conformance suite (`conformance/`).

Build phases, what's done, what's next, and the design decisions behind them
are in [DESIGN.md](DESIGN.md).
