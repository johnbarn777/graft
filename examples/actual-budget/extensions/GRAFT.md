# Building features for Graft

Graft's own surface on Actual Budget. Extensions are features installed here: they can check each feature before it's installed on Actual Budget, and receive Actual Budget's audit log. An extension runs as the user who installed it here, whatever triggered it: its storage is that user's in commands, events and checks alike.

This file is the complete contract for writing features on Graft (surface version 0.3.1, graft/0.3).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

```js
export const name = "My feature";

// Every Graft capability you call must be listed here. Built-ins (time, storage, net) need no listing.
export const needs = ["features.list"];

// Domains you call with graft.net.fetch. The user must grant each one as "net:<domain>".
export const network = ["ntfy.sh"];

// Keys the user stored with Graft, which it adds to your requests. You never see them.
// The user must grant each one as "secret:<name>". Remove this line if you use none.
export const secrets = ["ntfy"];

// Commands appear in Graft's UI. Declare each one's input with the capability input types:
// Graft shows a form for it, and refuses input that doesn't fit before run is called.
export const commands = {
  "Do the thing": {
    does: "One sentence the user sees next to the command.",
    input: { note: "string?" },
    run: async (input) => {
      const result = await graft.features.list({ /* … */ });
      return result;
    },
  },
};

// Event handlers run when something happens in Graft.
export const on = {
  "audit.written": async (payload) => {
    console.log("got", payload);
  },
};
```

## Rules

- Call Graft only through the global `graft` object: `graft.<capability>(input)`, or `graft.call("<capability>", input)`.
- Every Graft capability you call must be in `needs`, and its scope must be granted at install.
- Capabilities are async: always `await` them. Inputs and results are plain JSON.
- A command is `{ does, input, run }`, or just an async function, which takes any input. Declare `input` whenever the command takes one: unknown, missing or mistyped fields are refused, and the error names the field.
- When a command has nothing to do (it already ran, or there's nothing to undo), return a message saying so. Throw only when the user has to change something, and say what.
- What a command returns is shown to the user. Return a short text, or a list of flat objects, which reads as a table.
- There is no `fetch`, `require`, `import`, file system, or timers. For the network, use `graft.net.fetch` with domains you declare in `network`.
- For the current date and hour, use `graft.time.now()`: the sandbox's own clock may not be in the user's time zone.
- There is no `Intl`, and `toLocaleString` doesn't localize: format numbers and dates yourself.
- To remember things between runs (settings, learned data), use `graft.storage`, not Graft's own data. Keys are 1–200 characters: letters, digits, `.`, `_`, `:` and `-`.
- `console.log` writes to the feature's log.
- Each command or event handler may run 5 s, use 32 MB and make 1000 calls (Graft may set other limits for a feature).
- Your feature acts as the user who installed it, and sees only what they can see.
- When several features handle the same event, they run one at a time, in install order. A feature isn't told of changes it made itself, or caused.

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
| `graft.features.list` | Lists the features installed on Actual Budget for a user, oldest first: [{ id, name, hash, origin, surfaceVersion, grant, installedAt }], surfaceVersion being the version of Actual Budget's surface it was installed for, grant the scopes the user granted. | `{ user: string }` | `features:read` |

Input types: `string`, `number`, `boolean`, `object`, `array`, `any`. A `?` marks an optional field. Unknown fields are rejected.

## Built-ins

Available to every feature, with no `needs` entry.

| Call | What it does | Input |
| --- | --- | --- |
| `graft.time.now` | The current time: { at, day: "YYYY-MM-DD", month: "YYYY-MM", hour: "HH", timeZone }. day, month and hour are in the user's time zone; at is UTC (ISO 8601). Use this instead of new Date(), which may be UTC. | — |
| `graft.storage.get` | Read a value this feature saved, or null. | `{ key: string }` |
| `graft.storage.set` | Save a JSON value under a key, replacing any old value. Private to this feature and user; 256 KB in total (a set that would exceed it fails and changes nothing). Calls run one at a time, so each one is atomic. Kept across updates of the feature, deleted when it is uninstalled. | `{ key: string, value: any }` |
| `graft.storage.delete` | Delete a saved key. | `{ key: string }` |
| `graft.storage.keys` | List the keys this feature saved. | — |
| `graft.net.fetch` | Make an HTTPS request to a domain this feature declared in `network` and the user granted. Returns { status, ok, headers, body } with body as text (parse JSON yourself). Redirects are not followed: a 3xx comes back with headers.location. Pass `secret` to have the app add the user's stored key for that secret's domain (see Secrets); you never see the key. | `{ url: string, method?: string, headers?: object, body?: string, secret?: string }` |

**Network:** Graft allows `ntfy.sh`, `http-intake.logs.datadoghq.com`. Only HTTPS on the default port. Cookies are never sent, responses are capped at 1 MB, and redirects are returned rather than followed. Network access is never granted by "*": the user grants each domain.

**Secrets:** keys the user stores with Graft. List the ones you use in `secrets`, and pass `secret: "<name>"` to `graft.net.fetch`: Graft adds the key to that request, in the header below, and only for the secret's own domain. Don't set that header yourself. Your feature never sees the key: if a response repeats it, it reads `[secret]`. If the user hasn't stored it yet, `graft.net.fetch` throws an error that says so, and nothing is sent. The user grants each secret as `"secret:<name>"`, never by "*".

| Secret | What it is | Sent only to | Header |
| --- | --- | --- | --- |
| `ntfy` | The owner's ntfy access token (tk_...), for notices to their phone through ntfy.sh. | `ntfy.sh` | `Authorization` |
| `datadog` | The owner's Datadog API key, for sending Actual's audit log to Datadog Logs (POST /api/v2/logs, a JSON list of logs). | `http-intake.logs.datadoghq.com` | `DD-API-KEY` |

## Events

| Event | What it means |
| --- | --- |
| `audit.written` | Features called capabilities on Actual Budget, or were installed, refused or uninstalled, or a user was forgotten. Payload: { entries, dropped }: the audit entries, oldest first, each { at, user, feature, featureId, featureHash, surfaceVersion, capability, ok, ms, deprecated?, error?, internal?, detail?, approval? }, and how many were dropped since the last delivery because over 1,000 were waiting. surfaceVersion is the version of Actual Budget's surface the feature was installed for; deprecated is true when the call goes away in a later version. Installs are entries too, with capability "graft.install" or "graft.uninstall" and also { outcome: "installed" \| "refused" \| "uninstalled", origin, grant, checks? }: featureId null when refused, error the refusal, checks each check's answer { feature, ok, veto?, error? }. "graft.forget", with outcome "forgotten" and no feature, says that everything kept for user was deleted: delete what you keep about them too. Up to 100 entries at a time, one delivery at a time, so one command's calls may arrive over several deliveries. |

## Before hooks

These run before Graft does something, and can stop it or change it. Add a handler to `on` under the name below; the user must grant its scope (no `needs` entry). Return nothing to let it go ahead, `{ veto: "why" }` to stop it (features after yours don't run; only the first 500 characters of "why" are kept, so put the fix first), or `{ change: { ... } }` with new values for the fields under "Can change". A value you give replaces the old one whole: to change one item in a list, return the full list. Graft checks a change like any input: other fields, unknown fields or wrong types make it ignore your answer, and so does a handler that fails. Handlers run one at a time, in install order, and each sees the changes made before it. Keep them quick: Graft is waiting.

| Handler | What is about to happen | Can change | Scope |
| --- | --- | --- | --- |
| `before.feature.install` | A feature is about to be installed on Actual Budget. Payload: { user, name, hash, origin, needs: [{ capability, scope, effect }], scopes, grant, network, secrets, commands, events, source }: scopes are the ones it uses; grant the ones the user is granting, sorted, starting with "*" if they grant everything (every scope it stands for is listed too, never network domains or secrets); origin where the person installing it says the code came from, as they gave it (Graft doesn't check it), or null; effect read, write or destructive. Veto it with a reason the person installing it reads, naming what to change; say nothing to let it through. | nothing (veto only) | `features:check` |

## Capabilities in Actual Budget

Features installed in Actual Budget call these. `before.feature.install` names the ones a feature needs, each with its scope and effect, and each audit entry names the one called. A feature you install with `--install` lists the ones it calls in `needs`, like any Actual Budget feature.

Features in Actual Budget may use these network domains, granted as `net:<domain>`: ntfy.sh. Secrets Actual Budget adds for them: `ntfy` (to ntfy.sh). Actual Budget refuses a feature that asks for others before your check sees it.

| Capability | Does | Scope | Effect | Input |
| --- | --- | --- | --- | --- |
| `app.today` | Today's date: { day: "YYYY-MM-DD", month: "YYYY-MM" }. The same as graft.time.now; kept for older features. **Deprecated:** Use graft.time.now; this goes in 2.0 | `budget:read` | read | — |
| `accounts.list` | List accounts: [{ id, name, offBudget, closed, balance }]. balance is in cents as of Actual's real today: future-dated transactions are not included. For a balance on another day, sum transactions.list up to that day. | `budget:read` | read | — |
| `categories.list` | List categories: [{ id, name, group, isIncome }]. | `budget:read` | read | — |
| `payees.list` | List payees: [{ id, name }]. | `budget:read` | read | — |
| `payees.merge` | Merge payees into one: every transaction of the mergeIds payees moves to targetId, and those payees are deleted. | `payees:write` | destructive | `{ targetId: string, mergeIds: array }` |
| `transactions.list` | List transactions between two days (inclusive), oldest first, from one account or all of them. For everything, use from: "1900-01-01". Returns [{ id, accountId, date, amount, payeeId, payeeName, importedPayee, categoryId, notes, cleared, transferAccountId }]. importedPayee is the raw text the bank sent; payeeName is what the user calls the payee. transferAccountId is set when the transaction is a transfer to or from another account, otherwise null. notes is null when there are none (an empty note too). A pending charge the bank hasn't settled yet has cleared: false. | `budget:read` | read | `{ from: string, to: string, accountId?: string }` |
| `transactions.create` | Create a transaction in an account. Returns { id }, the new transaction's id. amount is in cents. cleared defaults to false, as for one typed into Actual: pass cleared: true for one that's settled. payee reuses the payee with that name if one exists, otherwise creates it; an account's name makes an ordinary payee, not a transfer (this surface can't make transfers). Leave categoryId out for off-budget accounts. On an on-budget account, a transaction without a category counts toward no category and doesn't change toBudget. | `transactions:write` | write | `{ accountId: string, date: string, amount: number, payee?: string, categoryId?: string, notes?: string, cleared?: boolean }` |
| `transactions.add` | Add a transaction to an account. Returns { ok: true, id }, the new transaction's id. cleared defaults to true. payeeName reuses the payee with that name if one exists, otherwise creates it; an account's name makes an ordinary payee, not a transfer (this surface can't make transfers). Leave categoryId out for off-budget accounts. On an on-budget account, a transaction without a category counts toward no category and doesn't change toBudget. **Deprecated:** Use transactions.create, with cleared: true to keep the default here; this goes in 2.0 | `transactions:write` | write | `{ accountId: string, date: string, amount: number, payeeName?: string, categoryId?: string, notes?: string, cleared?: boolean }` |
| `transactions.update` | Change fields of a transaction. Returns { ok: true }. To remove its category, pass clearCategory: true. payeeId must be a payee from payees.list: this surface can't create or change transfers. | `transactions:write` | write | `{ id: string, date?: string, amount?: number, payeeId?: string, categoryId?: string, clearCategory?: boolean, notes?: string, cleared?: boolean }` |
| `transactions.merge` | Merge two transactions that are the same real purchase (for example a pending one and its cleared version). If their amounts differ (a pending charge and its tipped version), pass amount: the amount to keep. Both take it only as part of the merge, so nothing changes until the merge happens. Actual keeps the one the bank imported (else the one with an importedPayee, else the earlier one), with its own date and amount, fills its empty payee, category and notes from the other, marks it cleared if either was, and deletes the other. Returns { keptId }. | `transactions:write` | destructive | `{ firstId: string, secondId: string, amount?: number }` |
| `budget.month` | Get one month of the budget: { month, toBudget, categories: [{ id, name, group, budgeted, spent, balance }] }. spent is negative when money went out. Overspending carries forward: money a category overspent in one month comes out of the next month's toBudget. | `budget:read` | read | `{ month: string }` |
| `budget.set` | Set how much is budgeted (in cents) for a category in a month. Returns { ok: true }. | `budget:write` | write | `{ month: string, categoryId: string, amount: number }` |

## Trying a feature

Actual Budget has a developer mode, and `graft try --extensions` tries extensions in it: it installs yours on Graft's surface over a fresh copy of Actual Budget with sample data, as Actual Budget's owner, runs the steps you give it, and shows what happened. Nothing there touches anyone's real data. Try every change before you hand the extension over.

- `graft new --extensions my-feature.js` writes the template above to a new file, ready to try.
- `graft try --extensions` lists the steps you can use (Actual Budget's own, such as a sync, and two for extensions) and an overview of Actual Budget's sample data.
- `graft try --extensions my-feature.js` installs it and lists its commands and events.
- `graft try --extensions my-feature.js "Do the thing" '{"note":"hi"}'` runs a command with JSON input. A command named this way must come right after the file; anywhere else, use `--run`.
- `--run "Command" ['{...}']` runs another command. Steps run in the order given, all on the same sample data, so one run can set up, act and check.
- `--install '{"file":"other.js"}'` installs a feature in Actual Budget for its sample user (the user its audit entries name), so your `before.feature.install` handler runs: the step shows whether it was installed or refused, and each check's answer. Pass the code as `"source"` instead of a file, and `"grant"` (default `["*"]`) or `"origin"` as the person installing it would.
- `--app-run '{"command":"Do the thing","input":{}}'` runs a command of a feature `--install` installed, as the sample user. Its calls go to `audit.written`, and each step shows what reached your extension.
- `--call features.list ['{...}']` calls one of Graft's capabilities as the sample user would in Graft itself, with no grant or approval. Use it to look at the sample data, or set it up.
- `--emit <event> ['{...}']` sends one of Graft's events.
- `--before <hook> ['{...}']` asks your before hook, as in `--before feature.install`.
- `--tick 2027-01-02T21` moves the clock, Actual Budget's and Graft's, to 09:00 (or the hour given) of that day, and the steps after it run then: use it to check what your extension does a day later. `time.now` gives it in UTC and in the sample user's time zone.

The output shows each step's result, the sample data after the run, your feature's log and every call it made, and ends with `OK` or `FAILED`. The exit code is 1 if anything failed, even a step whose error you meant to test: read the error to check it. Every run starts fresh, so ids differ between runs: in a step's JSON, write `"$step1.id"` for the `id` in what step 1 returned, or `"$step1.0.id"` if that's a list. The sample user grants every scope (`"*"`), which never includes network domains or secrets: add them, as in `--grant "*,net:<domain>,secret:<name>"`. `--json` prints the same report as JSON, and `--give-back "why"` prints your feature as a proposal for Graft's maintainers. Run `graft` as `npx graft` in a Node app and `python -m graft` in a Python one, in the folder with Actual Budget's `graft.dev.js` or `graft.dev.py`.

## Installing

The person installing your feature grants the scopes it needs, for example: `["features:read"]`, plus `"net:<domain>"` for each network domain and `"secret:<name>"` for each secret.
Ask only for what you use.
