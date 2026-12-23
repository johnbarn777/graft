# Building features for Actual Budget

Actual is an envelope budgeting app: every dollar of income is assigned to a category each month. All money amounts are integers in cents: -1250 means $12.50 spent, 300000 means $3,000.00 received. Dates are strings: days are "YYYY-MM-DD", months are "YYYY-MM". Actual stores no currency: show amounts with the symbol the user uses ($ in the sample budget). On-budget accounts feed the budget; off-budget (tracking) accounts, such as loans or assets, only track a balance and their transactions have no category.

This file is the complete contract for writing features on Actual Budget (surface version 1.1.0, graft/0.3).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

```js
export const name = "My feature";

// Every Actual Budget capability you call must be listed here. Built-ins (time, storage, net) need no listing.
export const needs = ["accounts.list"];

// Domains you call with graft.net.fetch. The user must grant each one as "net:<domain>".
export const network = ["ntfy.sh"];

// Keys the user stored with Actual Budget, which it adds to your requests. You never see them.
// The user must grant each one as "secret:<name>". Remove this line if you use none.
export const secrets = ["ntfy"];

// Commands appear in Actual Budget's UI. Declare each one's input with the capability input types:
// Actual Budget shows a form for it, and refuses input that doesn't fit before run is called.
export const commands = {
  "Do the thing": {
    does: "One sentence the user sees next to the command.",
    input: { note: "string?" },
    run: async (input) => {
      const result = await graft.accounts.list();
      return result;
    },
  },
};

// Event handlers run when something happens in Actual Budget.
export const on = {
  "transactions.imported": async (payload) => {
    console.log("got", payload);
  },
};
```

## Rules

- Call Actual Budget only through the global `graft` object: `graft.<capability>(input)`, or `graft.call("<capability>", input)`.
- Every Actual Budget capability you call must be in `needs`, and its scope must be granted at install.
- Capabilities are async: always `await` them. Inputs and results are plain JSON.
- A command is `{ does, input, run }`, or just an async function, which takes any input. Declare `input` whenever the command takes one: unknown, missing or mistyped fields are refused, and the error names the field.
- When a command has nothing to do (it already ran, or there's nothing to undo), return a message saying so. Throw only when the user has to change something, and say what.
- What a command returns is shown to the user. Return a short text, or a list of flat objects, which reads as a table.
- There is no `fetch`, `require`, `import`, file system, or timers. For the network, use `graft.net.fetch` with domains you declare in `network`.
- For the current date and hour, use `graft.time.now()`: the sandbox's own clock may not be in the user's time zone.
- There is no `Intl`, and `toLocaleString` doesn't localize: format numbers and dates yourself.
- To remember things between runs (settings, learned data), use `graft.storage`, not Actual Budget's own data. Keys are 1–200 characters: letters, digits, `.`, `_`, `:` and `-`.
- `console.log` writes to the feature's log.
- Each command or event handler may run 5 s, use 32 MB and make 1000 calls (Actual Budget may set other limits for a feature).
- Your feature acts as the user who installed it, and sees only what they can see.
- When several features handle the same event, they run one at a time, in install order. A feature isn't told of changes it made itself, or caused.
- Don't use anything marked **Deprecated** below: it still works, but goes away in a later version. Use what its note says.

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
| `graft.app.today` | Today's date: { day: "YYYY-MM-DD", month: "YYYY-MM" }. The same as graft.time.now; kept for older features. **Deprecated:** Use graft.time.now; this goes in 2.0 | — | `budget:read` |
| `graft.accounts.list` | List accounts: [{ id, name, offBudget, closed, balance }]. balance is in cents as of Actual's real today: future-dated transactions are not included. For a balance on another day, sum transactions.list up to that day. | — | `budget:read` |
| `graft.categories.list` | List categories: [{ id, name, group, isIncome }]. | — | `budget:read` |
| `graft.payees.list` | List payees: [{ id, name }]. | — | `budget:read` |
| `graft.payees.merge` | Merge payees into one: every transaction of the mergeIds payees moves to targetId, and those payees are deleted. **Needs the user's approval each time.** | `{ targetId: string, mergeIds: array }` | `payees:write` |
| `graft.transactions.list` | List transactions between two days (inclusive), oldest first, from one account or all of them. For everything, use from: "1900-01-01". Returns [{ id, accountId, date, amount, payeeId, payeeName, importedPayee, categoryId, notes, cleared, transferAccountId }]. importedPayee is the raw text the bank sent; payeeName is what the user calls the payee. transferAccountId is set when the transaction is a transfer to or from another account, otherwise null. notes is null when there are none (an empty note too). A pending charge the bank hasn't settled yet has cleared: false. | `{ from: string, to: string, accountId?: string }` | `budget:read` |
| `graft.transactions.create` | Create a transaction in an account. Returns { id }, the new transaction's id. amount is in cents. cleared defaults to false, as for one typed into Actual: pass cleared: true for one that's settled. payee reuses the payee with that name if one exists, otherwise creates it; an account's name makes an ordinary payee, not a transfer (this surface can't make transfers). Leave categoryId out for off-budget accounts. On an on-budget account, a transaction without a category counts toward no category and doesn't change toBudget. | `{ accountId: string, date: string, amount: number, payee?: string, categoryId?: string, notes?: string, cleared?: boolean }` | `transactions:write` |
| `graft.transactions.add` | Add a transaction to an account. Returns { ok: true, id }, the new transaction's id. cleared defaults to true. payeeName reuses the payee with that name if one exists, otherwise creates it; an account's name makes an ordinary payee, not a transfer (this surface can't make transfers). Leave categoryId out for off-budget accounts. On an on-budget account, a transaction without a category counts toward no category and doesn't change toBudget. **Deprecated:** Use transactions.create, with cleared: true to keep the default here; this goes in 2.0 | `{ accountId: string, date: string, amount: number, payeeName?: string, categoryId?: string, notes?: string, cleared?: boolean }` | `transactions:write` |
| `graft.transactions.update` | Change fields of a transaction. Returns { ok: true }. To remove its category, pass clearCategory: true. payeeId must be a payee from payees.list: this surface can't create or change transfers. | `{ id: string, date?: string, amount?: number, payeeId?: string, categoryId?: string, clearCategory?: boolean, notes?: string, cleared?: boolean }` | `transactions:write` |
| `graft.transactions.merge` | Merge two transactions that are the same real purchase (for example a pending one and its cleared version). If their amounts differ (a pending charge and its tipped version), pass amount: the amount to keep. Both take it only as part of the merge, so nothing changes until the merge happens. Actual keeps the one the bank imported (else the one with an importedPayee, else the earlier one), with its own date and amount, fills its empty payee, category and notes from the other, marks it cleared if either was, and deletes the other. Returns { keptId }. **Needs the user's approval each time.** | `{ firstId: string, secondId: string, amount?: number }` | `transactions:write` |
| `graft.budget.month` | Get one month of the budget: { month, toBudget, categories: [{ id, name, group, budgeted, spent, balance }] }. spent is negative when money went out. Overspending carries forward: money a category overspent in one month comes out of the next month's toBudget. | `{ month: string }` | `budget:read` |
| `graft.budget.set` | Set how much is budgeted (in cents) for a category in a month. Returns { ok: true }. | `{ month: string, categoryId: string, amount: number }` | `budget:write` |

Input types: `string`, `number`, `boolean`, `object`, `array`, `any`. A `?` marks an optional field. Unknown fields are rejected.

**Approval:** `graft.payees.merge`, `graft.transactions.merge` need the user's yes for each call. A call doesn't wait for it: the first one throws an error containing "waiting for approval", and nothing happens. The user is shown the call and its input. Let that error end your command; if you catch it to undo an earlier step, throw it again. Once they approve, running the same command with the same input makes the same call go through, once. A call from an event handler asks too, but the handler isn't run again, so its yes is used only when a command makes the same call. If they say no, the call throws an error containing "said no": don't make that call again.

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

**Network:** Actual Budget allows `ntfy.sh`. Only HTTPS on the default port. Cookies are never sent, responses are capped at 1 MB, and redirects are returned rather than followed. Network access is never granted by "*": the user grants each domain.

**Secrets:** keys the user stores with Actual Budget. List the ones you use in `secrets`, and pass `secret: "<name>"` to `graft.net.fetch`: Actual Budget adds the key to that request, in the header below, and only for the secret's own domain. Don't set that header yourself. Your feature never sees the key: if a response repeats it, it reads `[secret]`. If the user hasn't stored it yet, `graft.net.fetch` throws an error that says so, and nothing is sent. The user grants each secret as `"secret:<name>"`, never by "*".

| Secret | What it is | Sent only to | Header |
| --- | --- | --- | --- |
| `ntfy` | Your ntfy access token (tk_...), for push notifications to your phone through ntfy.sh. Send to `https://ntfy.sh/<topic>` with the message as the body; ntfy's own headers (Title, Priority, Tags, Click) work. The user stores the token in Actual's settings. | `ntfy.sh` | `Authorization` |

## Events

| Event | What it means |
| --- | --- |
| `transactions.imported` | New transactions arrived from the bank. Payload: `{ accountId, accountName, transactions: [...] }`, each transaction shaped like transactions.list returns. |

**Scheduled events** run without anyone using the app. A period missed while the app was down fires once, not once per missed period: compare `previous` with the current period to catch up. Delivery is at most once: a handler that fails is not retried, so keep track of finished work in `graft.storage`.

| Event | When |
| --- | --- |
| `every.hour` | Fires once per hour, soon after it starts (the app checks about every minute). Payload: `{ at, day, month, hour, timeZone, previous }`, in the user's time zone except `at` (UTC): `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |
| `every.day` | Fires once per day, soon after it starts. Payload: `{ at, day, month, hour, timeZone, previous }`, in the user's time zone except `at` (UTC): `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |
| `every.month` | Fires once per month, soon after it starts. Payload: `{ at, day, month, hour, timeZone, previous }`, in the user's time zone except `at` (UTC): `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |

## Before hooks

These run before Actual Budget does something, and can stop it or change it. Add a handler to `on` under the name below; the user must grant its scope (no `needs` entry). Return nothing to let it go ahead, `{ veto: "why" }` to stop it (features after yours don't run; only the first 500 characters of "why" are kept, so put the fix first), or `{ change: { ... } }` with new values for the fields under "Can change". A value you give replaces the old one whole: to change one item in a list, return the full list. Actual Budget checks a change like any input: other fields, unknown fields or wrong types make it ignore your answer, and so does a handler that fails. Handlers run one at a time, in install order, and each sees the changes made before it. Keep them quick: Actual Budget is waiting.

| Handler | What is about to happen | Can change | Scope |
| --- | --- | --- | --- |
| `before.transactions.import` | Transactions from the bank are about to be imported, before any payee is created. Payload: `{ accountId, accountName, transactions: [{ date, amount, payee_name, imported_payee, imported_id, cleared }] }`. To change any of them, return the full list: transactions you leave out are skipped. Each keeps its imported_id; you may change payee_name, date, amount, cleared and notes, and add no transactions. payee_name is matched to an existing payee's exact name; any other name creates a new payee. If Actual can't accept the list, it imports the original. | `{ transactions: array }` | `transactions:write` |

## Trying a feature

Actual Budget has a developer mode: `graft try` installs your feature on a fresh copy of Actual Budget with sample data, runs the steps you give it, and shows what happened. Nothing there touches anyone's real data. Try every change before you hand the feature over.

- `graft new my-feature.js` writes the template above to a new file, ready to try.
- `graft try` lists Actual Budget's own steps (such as a sync) and an overview of its sample data.
- `graft try my-feature.js` installs it and lists its commands and events.
- `graft try my-feature.js "Do the thing" '{"note":"hi"}'` runs a command with JSON input. A command named this way must come right after the file; anywhere else, use `--run`.
- `--run "Command" ['{...}']` runs another command. Steps run in the order given, all on the same sample data, so one run can set up, act and check.
- `--call accounts.list ['{...}']` calls one of Actual Budget's capabilities as the sample user would in Actual Budget itself, with no grant or approval. Use it to look at the sample data, or set it up.
- `--emit <event> ['{...}']` sends one of Actual Budget's events.
- `--before <hook> ['{...}']` asks your before hook, as in `--before transactions.import`.
- `--tick 2027-01-01,2027-01-02T21` moves the clock to 09:00 (or the hour given) of each day, in the sample user's time zone, and fires the scheduled events that are due. `--zone Europe/London` gives them another zone, to try days its clocks change.
- `--approve` says yes, as the user would, to calls waiting for approval, then runs the command again with the same input; `--deny` says no.

The output shows each step's result, the sample data after the run, your feature's log and every call it made, and ends with `OK` or `FAILED`. The exit code is 1 if anything failed, even a step whose error you meant to test: read the error to check it. Every run starts fresh, so ids differ between runs: in a step's JSON, write `"$step1.id"` for the `id` in what step 1 returned, or `"$step1.0.id"` if that's a list. The sample user grants every scope (`"*"`), which never includes network domains or secrets: add them, as in `--grant "*,net:<domain>,secret:<name>"`. `--json` prints the same report as JSON, and `--give-back "why"` prints your feature as a proposal for Actual Budget's maintainers. Run `graft` as `npx graft` in a Node app and `python -m graft` in a Python one, in the folder with Actual Budget's `graft.dev.js` or `graft.dev.py`.

## Installing

The person installing your feature grants the scopes it needs, for example: `["budget:read"]`, plus `"net:<domain>"` for each network domain and `"secret:<name>"` for each secret.
Ask only for what you use.
