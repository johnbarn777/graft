# Graft conformance suite

A host SDK is **Graft-compatible** when it passes every MUST-level case here.
The cases are JSON, so an SDK in any language can run them: features are always
JavaScript (spec section 3), and everything around them is plain data.

```bash
npm run conformance
python python/conformance_runner.py
```

There are two runners over the same `cases/` folder: [runner.js](runner.js) for
JavaScript and [conformance_runner.py](../python/conformance_runner.py) for Python,
600 and 900 lines. Both SDKs pass every case. A Go SDK writes its own
runner the same way. Don't copy or fork the cases.

[run.js](run.js) runs the JavaScript one in Node. To run it in a real browser, on
the page and in a web worker, start this and open the address it prints:

```bash
npm run conformance:browser
```

It runs every case except the 62 in `serve.json` that need `endpoint()` and all of
`panel.json`, which are Node's, those marked `threads`, and those marked `async` and `causes.json`, since browsers can't follow async work yet, plus two of its own ([browser/suite.js](browser/suite.js)).

## Layout

| File | Covers |
| --- | --- |
| `cases/sandbox.json` | Section 4: ambient authority, isolation, limits, timeouts |
| `cases/install.json` | Section 5: grants, policy, needs, events, network declarations, ids |
| `cases/provenance.json` | Section 5: each install's hash and origin, and `featureHash` in audit entries |
| `cases/approvals.json` | Section 6, Approval: calls that wait for a person's yes, approve, deny, expiry, bounds |
| `cases/restart.json` | Section 5, Restarts: installs saved, restored with the same ids and grants, checked again, kept on failure |
| `cases/causes.json` | Section 7, What a feature caused: who isn't told of an event or asked by a before hook, however the call that caused it ends |
| `cases/processes.json` | Section 5, Several processes: installs, uninstalls, approvals, storage and the schedule across processes that share one store |
| `cases/calls.json` | Section 6: the checks on each call, error sanitizing, audit |
| `cases/schemas.json` | Sections 2, 6 and 12: inputs given as JSON Schema: what they accept and refuse, the contract, GRAFT.md, versions |
| `cases/commands.json` | Section 3, Commands: declared inputs, checked at install and before each run |
| `cases/before.json` | Section 7, Before hooks: features that stop or change a host action first |
| `cases/events.json` | Section 7: per-user delivery, ordering |
| `cases/storage.json` | Section 8, Storage |
| `cases/time.json` | Section 8, Time |
| `cases/timezones.json` | Section 8, Time: each user's time zone, for `time.now` and scheduled events |
| `cases/network.json` | Section 8, Network (a fake network; nothing leaves the machine) |
| `cases/secrets.json` | Section 8, Secrets: keys the host adds to requests, never shown to features |
| `cases/schedule.json` | Section 8, Scheduled events (a fake clock) |
| `cases/surface.json` | Reserved names and allowlist validation |
| `cases/forget.json` | Section 5, Forgetting a user: one call deletes all that's kept for a user, whatever other processes are doing |
| `cases/devmode.json` | Section 10, Developer mode: `graft try` on the surface `devMode` returns, steps in order, the report |
| `cases/mcp.json` | Section 10, Over MCP: `graft mcp`'s tools, the request `request_install` saves without installing, JSON-RPC errors |
| `cases/extensions.json` | Section 11, Graft's own surface: extensions that check installs and receive the audit log |
| `cases/versions.json` | Section 12, Versions: the version each install records, deprecations, `restore()` after a breaking version, the migration brief |
| `cases/serve.json` | Section 13, Serving a surface: signing in, the endpoint, each user's own tools, install requests a person answers |
| `cases/panel.json` | Section 14, Screens: who may ask, from where, and what an answer holds |

## A case file

```json
{
  "about": "What this file covers.",
  "surface": { "...": "defaults for every case in the file" },
  "cases": [
    {
      "name": "what must be true, as a sentence",
      "spec": "6.3",
      "level": "must",
      "surface": { "...": "merged over the file's defaults" },
      "steps": [ { "install": "f", "source": "export const commands = {};" } ]
    }
  ]
}
```

`level` is `must` (the default) or `should`. A failing `should` case is a
warning, not a failure. `threads: true` marks a case that needs features off the
host's own thread, for a host that serves several people (section 4.7).

## The surface

| Key | Meaning |
| --- | --- |
| `name` | Surface name. Default `"Test"`. |
| `version` | The surface version. Default: the SDK's. |
| `capabilities` | `{ "<name>": { scope, input?, does?, label?, effect?, deprecated?, behavior, explain? } }`. `explain` is a behavior too (below). `input` uses the shape types `string number boolean object array any`, with `?` for optional, or is a JSON Schema. |
| `events` | `{ "<event>": "description" }` |
| `before` | `{ "<action>": { means, scope?, changes? } }`, the before hooks, as the SDK takes them. |
| `network` | The surface's domain allowlist. |
| `schedule` | Whether the host runs scheduled events. |
| `limits` | `{ ms, memoryMB, calls }` for every feature. |
| `approve` | The effects that need approval, as the SDK takes them. Left out, the SDK's default (`["destructive"]`). |
| `clock` | The fake clock's start, `"YYYY-MM-DDTHH:MM"` in the host's local time, or with a trailing `Z` in UTC. Default `2026-12-09T09:00`. Time built-ins and scheduled events MUST read this clock. Every clock and tick value takes the same two forms. |
| `timeZone` | Either a zone name for every user, or `{ "<user>": zone }`: the runner turns this into a lookup function. A user that isn't listed gets nothing back, and `{ "throws": "message" }` makes the lookup throw. |
| `policy` | The `canGrant` policy, below. |
| `fetch` | The fake network, below. |
| `secrets` | `{ "<name>": { domain, does, header?, prefix? } }`, as the SDK takes them. Stored values live apart from `store`, and survive `restart`. |
| `devMode` | The host's developer mode: `{ user, actions?, show?, uses? }`. `uses` lists what it does before it returns, each `{ surface, emit?, restore? }` with `surface` `"host"` (the case's own), `"other"` (a new one over the case's store) or `"itself"` (the one it returns). It returns a new surface built from the same definition with its own empty stores, as `user` (default `"u"`; `null` returns no user). `show` is returned as is. Each action is `{ does, returns }` (returned as is), `{ does, throws: "msg" }`, or `{ does }` (returns `{ "Input": input }`). `{ "throws": "msg" }` makes devMode itself throw. |
| `authenticate` | How requests are signed in: `{ tokens: { "<token>": user } }` reads `Authorization: Bearer <token>` (`user` may be `{ user, scopes }`), `{ returns: v }` and `{ throws: "msg" }` do that for every request, and anything else is passed as it is. The surface then has no `devMode` itself: with one in the definition, the runner builds a separate developer-mode surface beside it, as a host's `graft.dev` file does. |
| `devVersion` | The version of that separate developer mode. Default: the surface's. |
| `panelUser` | What the panel's `user` does instead of reading the session: `{ returns: v }` or `{ throws: "msg" }`. |
| `panelLog` | The audit entries the panel's `log` returns, whoever asks. Default: the surface's own. |
| `extensions` | Graft's own surface's options, as the SDK takes them (`user`, `network`, `secrets`…), except `policy`, which the runner turns into its `canGrant` as above. `fetch` and `now` are left out, so the SDK's defaults (the case's fake network and clock) apply. Other keys are passed as they are, to check that they're refused. |

When the case gives `surfaceError: [words]` instead of steps, building the
surface must fail with a message that contains each word.

**Capability behaviors.** Each capability's `behavior` is one of:

| Behavior | What it does |
| --- | --- |
| `{ "return": v }` | Returns `v`. |
| `{ "echo": true }` | Returns the input. |
| `{ "echo": "field" }` | Returns one field of the input. |
| `{ "who": true }` | Returns `{ user, feature }` from the caller. |
| `{ "perUser": { "ana": v } }` | Returns the caller's entry. |
| `{ "append": "field" }` | Appends the field to a log shared by the case, and returns the whole log. |
| `{ "throw": "msg", code?, cause? }` | Throws a plain error. It must reach the feature. With `code`, an error the system made, or with `cause`, one made from another, it must not. An SDK whose language has no such thing throws its nearest. |
| `{ "throwInternal": "msg" }` | Throws any other error. Only "internal error" may reach the feature. |
| `{ "never": true }` | Never resolves. |
| `{ "emit": event }` or `{ "before": action }`, `payload?, user?, wait?, delayMs?` | Tells `user`'s features (default: the caller's), and returns the aliases of those that heard. `wait: false` returns nothing at once and does it unawaited, `delayMs` later if given. |
| `{ "queue": event }`, `user?` | Queues a job that will emit the event, with `cause()` saved in it as JSON. The step `work` does it. |
| `{ "unserializable": true }` | Returns a value that isn't JSON (a BigInt in Node, an arbitrary object in Python). |

**Policy.** One of these:

| Policy | Meaning |
| --- | --- |
| `{}` | Allow all. |
| `{ "deny": [{ user, scope }] }` | `"*"` matches any user or scope. |
| `{ "returns": v }` | Returns `v` for everything. |
| `{ "throws": true }` | Always throws. |
| `{ "never": true }` | Never answers. |
| `{ "async": true }` | Allows, but asynchronously. |

**Fake network.** A list of rules, and the first rule whose `urlPrefix` matches
the requested URL answers. A rule may set `status`, `headers`, `body`,
`bodyRepeat: { char, count }`, `delayMs`, or `fail: "<error code>"`. An
unmatched URL fails like a DNS error. The runner records each request:
`{ url, method, headers, body, followRedirects, sendsCookies }`.

## Steps

Each step has one action key and an optional `expect`. Features are named by
the alias given in `install`.

| Step | Meaning |
| --- | --- |
| `install: alias, source, user?, grant?, name?, origin?, limits?` | Install a feature. `source` is a string or an array of lines. `user` defaults to `"u"`. |
| `installed: alias` | The feature as `{ id, name, user, hash, origin, surfaceVersion, grant }`, with `id` as its alias; check it with `expect.result` or `resultMatches`. Audit entries are matched with the spec's field names (`featureHash`), in every SDK. |
| `run: alias, command, input?` | Run a command. |
| `commands: user` | List the commands the host offers that user, as `{ feature: alias, command, does, input }`. Check them with `expect.result`. |
| `before: action, user?, payload?` | Ask the user's features before an action. The result is `{ payload, vetoed, deliveries }`, with features named by alias; check it with `expect.result`, `resultMatches` or `error`. `user: null` leaves the user out. |
| `secret: { user?, name, value }` | Store a user's secret value (`null` removes it). `user` defaults to `"u"`. |
| `secrets: user` | List the surface's secrets for that user, as `{ name, does, domain, stored }`. |
| `forget: user` | Delete everything kept for that user (`forget(user)`). |
| `uninstall: alias, user?` | Uninstall by id on the surface (`uninstall(id)`), as `user` if given, so it works on a feature a restore kept but didn't run. |
| `inspect: source` | What the code is and asks for, without installing it. |
| `kept: user, includes?` | The features a restore kept without running, as `{ feature: alias, name, error }`. `includes` lists words they must contain. |
| `restore: true` | Call `restore()`. The result is a list of `{ feature, ok, error? }`, with `feature` as the alias given at install; check it with `expect.result` or `resultMatches`. `expect.restoreErrors` maps an alias to words its error must contain: the feature must have been kept. Restored features can then be run by their alias. |
| `approvals: user \| true` | List approvals for that user (`true`: everyone's), in the spec's field names. Ids read `#1`, `#2`… in the order the approvals were asked for, in every SDK, and audit entries' `approval` uses the same names. |
| `approve: "#n"`, `deny: "#n"`, `user?` | Answer an approval, as `user` if given. The result is the approval as listed. |
| `emit: event, user?, payload?` | `expect.deliveries` lists the deliveries. |
| `tick: "YYYY-MM-DDTHH:MM" \| null` | Set the clock (or leave it), then deliver what's due. `expect.deliveries` lists the deliveries. |
| `clock: "YYYY-MM-DDTHH:MM"` | Move the clock without delivering. |
| `zones: { "<user>": zone }` | Change what the time zone lookup returns for these users. |
| `policy: {...}` | Replace the policy, to test revocation. |
| `restart: true` or `restart: { ...surface }` | Drop the surface and every feature, keep the store, and build a new surface. An object changes the surface definition from then on (for example, new `capabilities`). Nothing is restored until a `restore` step. |
| `sleep: ms` | Wait. |
| `mark: name` | Remember the current audit log length. |
| `audit: { since?, last?, where?, count? \| atLeast?, nowhere? }` | Partial matches on audit entries. `errorIncludes` matches a substring of `error`. `nowhere` is text no entry may contain. |
| `fetched: { count } \| { last } \| { lastHeaders } \| { peakAtMost }` | Check requests on the fake network. `lastHeaders` must equal the last request's headers exactly. |
| `store: { size?, nowhere? }` | Check the number of entries in the host's store (SHOULD-level only), or that no key or value in it or in the secret store contains a text. |
| `describe: { includes?, excludes? }` | GRAFT.md must contain each text in `includes` and none in `excludes`. |
| `contract: true` | The contract as JSON; check it with `expect.result` or `resultMatches`. |
| `try: source \| null, args?` | Run `graft try` programmatically on the surface: the SDK's own runner with `args` (what follows the file on the command line). The result is the report (SPEC section 10); check it with `resultMatches`, or `error` when the arguments or `devMode` are wrong. `null` lists the host's steps and sample data. |
| `new: "file.js"` | Make the feature `graft new file.js` would write, then try it with the arguments graft new suggests. The result is `{ name, args, report }`. |
| `mcp: message, includes?, excludes?` | Send one line to the SDK's MCP server for the surface (`graft mcp` without stdio; one server per surface until a restart, reading the contracts saved by `release` and the requests so far): the message as JSON, or a string sent as it is. In `params.arguments.code`, a list of lines is joined with newlines first. The result is the response, or `null` when there's none. `includes` lists words the text must contain, case-insensitive: the tool result's text, or the error's message. |
| `release: true` | Save the surface's contract as it is now, as a host does for each version it releases. |
| `migrate: source, from?, includes?, excludes?` | The migration brief for this code, from the contracts saved by `release` and the requests so far. The result is the brief; check it with `expect`. `includes` lists words its Markdown must contain, and `excludes` text it mustn't. |
| `requests: true, includes?` | What `request_install` handed the host's `save` so far, in the case: a list of `{ slug, source, request, markdown }`. `includes` lists words the Markdown must contain. |
| `serve: true` | Build the surface's endpoint. Use it with `expect.error` to check that a surface can't be served; the steps below build it themselves. |
| `http: { method?, as?, headers?, body?, repeat?, times? }` | Send the endpoint one request, without a socket. `method` defaults to `POST`, `as` is a token to send, and `body` is JSON, or a string sent as it is. `repeat: { char, count }` makes a big body. `times` sends that many at once, and the result is their sorted statuses. Otherwise the result is `{ status, headers, body }`. |
| `panel: { path, method?, as?, headers?, body? }`, `includes?`, `excludes?` | Ask the panel's `path` (`state`, `run` and so on) as its own page does: with `Host: app.example`, `Sec-Fetch-Site: same-origin`, `X-Graft: 1` and a JSON content type. `headers` changes those, and `null` leaves one out. `as` is who the app's session says is signed in. `method` defaults to `POST` with a body, else `GET`. A `body.id` may be a feature's alias or an approval's `#n`. The result is `{ status, headers, body }`. |
| `tool: name, args?, as?, pad?, includes?, excludes?` | Call a served tool with a signed-in request. `as` is the token, default `"t-ana"`. `pad: n` adds a comment of `n` characters to `args.code`. The result is the tool's result, and `includes` and `excludes` check its text. |
| `installRequests: user \| true` | List the install requests kept for that user (`true`: everyone's). |
| `approveInstall: id, as?, user?` | A person approves a request. `as` is the alias the installed feature gets, and `user` the person answering. |
| `denyInstall: id, user?` | A person denies one. |
| `authenticated: n` | `authenticate` has been asked `n` times in this case. |
| `cutShort: "uninstall" \| "forget" \| "replace", user, name, source, reads, value, nowhere` | Do it to the user's first feature (`replace`: install `source` as `name` again) with the store failing at its first use, then, over a fresh copy, at its second, and so on until it isn't reached. Each time, what still runs in a new process must get `value` from its command `reads`; and doing it again, doing so after a restart, or installing `name` again must leave nothing with the text `nowhere` once the features are uninstalled. A new install must not read what an uninstalled one saved. |
| `storeFails: text \| null, keys?` | From now on the host's store throws an error with this text (`null`: it works again), only for keys starting with `keys` if given. |
| `work: true, cause?` | Do every queued job, each in `causedBy()` with the cause saved in it, or with `cause`. The result is the aliases of those that heard, per job. |
| `sync: user` | Call `sync(user)`. The result is the aliases of the features that user then has in this process. |
| `together: [step, ...]` | Take several steps at the same moment: `install`, `run`, `uninstall`, `forget`, `tick`, `tool` or `approveInstall` (with `as`), each in its own `process`. The result is their outcomes, sorted: `"installed"`, `"uninstalled"`, `"forgotten"`, what the command or tool returned, how many deliveries the tick made, or `"error"`. |
| `flush: true` | Wait for `flush()`: every audit entry so far has reached the extensions. |

A step with `process: "name"` acts in that process of the host: a surface of its
own, built when it's first named, over the same store. Steps without it act in
`"main"`. Give such a case `"sharedStore": true`: its store then answers a
moment later, so processes get in each other's way, and has an atomic `swap`.

A step with `extensions: true` acts on Graft's own surface (`app.extensions`) instead of the app's: `install`, `secret`, `mark`, `audit`, `describe`, `contract`, `try`, `mcp`, `release` and `migrate`. A feature installed there is then run by its alias like any other.

**Expectations**

| Key | Meaning |
| --- | --- |
| `{ "ok": true }` | Must not fail. This is the default. |
| `{ "result": v }` | Exact JSON equality. |
| `{ "resultMatches": v }` | Every key in `v` must match, recursively. Arrays match in length and order. Extra keys are fine. |
| `{ "resultHasKeys": [k] }` | These keys must be present. |
| `{ "error": [words], "errorExcludes": [words] }` | Must fail. The message must contain each word and none of the excluded ones, case-insensitive. An empty list means any error. |

Deliveries are `{ feature: alias, ok, result? }`.

## Writing cases

- **A case states one rule, in its name.** Name the spec section in `spec`.
- **Prove the rule fails when broken.** Before adding a case, break the
  reference SDK in the way the case describes, and check the case catches it.
- **Only require words the spec makes a host say.** Use names of the thing
  refused (a capability, scope, domain or field) and "internal error". Exact
  wording is each host's choice.
