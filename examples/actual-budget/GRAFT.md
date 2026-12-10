# Building features for Actual Budget

Actual is an envelope budgeting app: every dollar of income is assigned to a category each month. All money amounts are integers in cents: -1250 means $12.50 spent, 300000 means $3,000.00 received. Dates are strings: days are "YYYY-MM-DD", months are "YYYY-MM". On-budget accounts feed the budget; off-budget (tracking) accounts, such as loans or assets, only track a balance and their transactions have no category.

This file is the complete contract for writing features on Actual Budget (surface version 0.2.0, graft/0.3).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

```js
export const name = "My feature";

// Every Actual Budget capability you call must be listed here. Built-ins (time, storage) need no listing.
export const needs = ["app.today"];

// Commands appear in Actual Budget's UI. Declare each one's input with the capability input types:
// Actual Budget shows a form for it, and refuses input that doesn't fit before run is called.
export const commands = {
  "Do the thing": {
    does: "One sentence the user sees next to the command.",
    input: { note: "string?" },
    run: async (input) => {
      const result = await graft.app.today();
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
- There is no `fetch`, `require`, `import`, file system, or timers. There is no network access on this surface.
- For the current date, use `graft.time.now()`: the sandbox's own clock may not be in the user's time zone.
- To remember things between runs (settings, learned data), use `graft.storage`, not Actual Budget's own data.
- `console.log` works; output goes to the feature's log.
- Each command or event handler has a time and memory limit. Keep work small.
- Your feature acts as the user who installed it, and sees only what they can see.
- When several features handle the same event, they run one at a time, in install order.

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
| `graft.app.today` | Today's date: { day: "YYYY-MM-DD", month: "YYYY-MM" }. The same as graft.time.now; kept for older features. | — | `budget:read` |
| `graft.accounts.list` | List accounts: [{ id, name, offBudget, closed, balance }]. balance is in cents as of Actual's real today: future-dated transactions are not included. For a balance on another day, sum transactions.list up to that day. | — | `budget:read` |
| `graft.categories.list` | List categories: [{ id, name, group, isIncome }]. | — | `budget:read` |
| `graft.payees.list` | List payees: [{ id, name }]. | — | `budget:read` |
| `graft.payees.merge` | Merge payees into one: every transaction of the mergeIds payees moves to targetId, and those payees are deleted. | `{ targetId: string, mergeIds: array }` | `payees:write` |
| `graft.transactions.list` | List transactions between two days (inclusive), oldest first, from one account or all of them. For everything, use from: "1900-01-01". Returns [{ id, accountId, date, amount, payeeId, payeeName, importedPayee, categoryId, notes, cleared, transferAccountId }]. importedPayee is the raw text the bank sent; payeeName is what the user calls the payee. transferAccountId is set when the transaction is a transfer to or from another account, otherwise null. | `{ from: string, to: string, accountId?: string }` | `budget:read` |
| `graft.transactions.add` | Add a transaction to an account. Returns { ok: true }. payeeName reuses the payee with that name if one exists, otherwise creates it. Leave categoryId out for off-budget accounts. | `{ accountId: string, date: string, amount: number, payeeName?: string, categoryId?: string, notes?: string, cleared?: boolean }` | `transactions:write` |
| `graft.transactions.update` | Change fields of a transaction. Returns { ok: true }. To remove its category, pass clearCategory: true. | `{ id: string, date?: string, amount?: number, payeeId?: string, categoryId?: string, clearCategory?: boolean, notes?: string, cleared?: boolean }` | `transactions:write` |
| `graft.transactions.merge` | Merge two transactions that are the same real purchase (for example a pending one and its cleared version). Both must have the same amount: to merge a pending charge with its tipped version, first set the pending one's amount with transactions.update. Actual keeps the better-sourced one and deletes the other. Returns { keptId }. | `{ firstId: string, secondId: string }` | `transactions:write` |
| `graft.budget.month` | Get one month of the budget: { month, toBudget, categories: [{ id, name, group, budgeted, spent, balance }] }. spent is negative when money went out. | `{ month: string }` | `budget:read` |
| `graft.budget.set` | Set how much is budgeted (in cents) for a category in a month. Returns { ok: true }. | `{ month: string, categoryId: string, amount: number }` | `budget:write` |

Input types: `string`, `number`, `boolean`, `object`, `array`, `any`. A `?` marks an optional field. Unknown fields are rejected.

## Built-ins

Available to every feature, with no `needs` entry.

| Call | What it does | Input |
| --- | --- | --- |
| `graft.time.now` | The current time in the user's time zone: { at, day: "YYYY-MM-DD", month: "YYYY-MM", timeZone }. Use this instead of new Date(), which may be UTC. | — |
| `graft.storage.get` | Read a value this feature saved, or null. | `{ key: string }` |
| `graft.storage.set` | Save a JSON value under a key, replacing any old value. Private to this feature and user; 256 KB in total (a set that would exceed it fails and changes nothing). Calls run one at a time, so each one is atomic. Kept across updates of the feature. | `{ key: string, value: any }` |
| `graft.storage.delete` | Delete a saved key. | `{ key: string }` |
| `graft.storage.keys` | List the keys this feature saved. | — |

## Events

| Event | What it means |
| --- | --- |
| `transactions.imported` | New transactions arrived from the bank. Payload: `{ accountId, accountName, transactions: [...] }`, each transaction shaped like transactions.list returns. |

**Scheduled events** run without anyone using the app. A period missed while the app was down fires once, not once per missed period: compare `previous` with the current period to catch up. Delivery is at most once: a handler that fails is not retried, so keep track of finished work in `graft.storage`.

| Event | When |
| --- | --- |
| `every.hour` | Fires once per hour, soon after it starts (the app checks about every minute). Payload: `{ at, day, month, hour, timeZone, previous }` in the user's time zone: `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |
| `every.day` | Fires once per day, soon after it starts. Payload: `{ at, day, month, hour, timeZone, previous }` in the user's time zone: `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |
| `every.month` | Fires once per month, soon after it starts. Payload: `{ at, day, month, hour, timeZone, previous }` in the user's time zone: `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |

## Before hooks

These run before Actual Budget does something, and can stop it or change it. Add a handler to `on` under the name below; the user must grant its scope. Return nothing to let it go ahead, `{ veto: "why" }` to stop it (features after yours don't run), or `{ change: { ... } }` with new values for the fields under "Can change". Actual Budget checks a change like any input: other fields, unknown fields or wrong types make it ignore your answer, and so does a handler that fails. Handlers run one at a time, in install order, and each sees the changes made before it. Keep them quick: Actual Budget is waiting.

| Handler | What is about to happen | Can change | Scope |
| --- | --- | --- | --- |
| `before.transactions.import` | Transactions from the bank are about to be imported, before any payee is created. Payload: `{ accountId, accountName, transactions: [{ date, amount, payee_name, imported_payee, imported_id, cleared }] }`. Change payee_name to an existing payee's name to file a transaction under it; leave out a transaction to skip it. | `{ transactions: array }` | `transactions:write` |

## Installing

The person installing your feature grants the scopes it needs, for example: `["budget:read"]`.
Ask only for what you use.
