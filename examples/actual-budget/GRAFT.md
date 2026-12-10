# Building features for Actual Budget

Actual is an envelope budgeting app: every dollar of income is assigned to a category each month. All money amounts are integers in cents: -1250 means $12.50 spent, 300000 means $3,000.00 received. Dates are strings: days are "YYYY-MM-DD", months are "YYYY-MM". On-budget accounts feed the budget; off-budget (tracking) accounts, such as loans or assets, only track a balance and their transactions have no category.

This file is the complete contract for writing features on Actual Budget (surface version 0.1.1).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

```js
export const name = "My feature";

// Every capability you call must be listed here.
export const needs = ["app.today"];

// Commands appear in Actual Budget's UI. Each receives an input object and may return JSON.
export const commands = {
  "Do the thing": async (input) => {
    const result = await graft.app.today();
    return result;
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
- Every capability you call must be in `needs`, and its scope must be granted at install.
- Capabilities are async: always `await` them. Inputs and results are plain JSON.
- There is no `fetch`, `require`, `import`, file system, or timers. Only `graft` and standard JavaScript.
- `console.log` works; output goes to the feature's log.
- Each command or event handler has a time and memory limit. Keep work small.
- Your feature acts as the user who installed it, and sees only what they can see.

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
| `graft.app.today` | Today's date in the user's time zone: { day: "YYYY-MM-DD", month: "YYYY-MM" }. Use this, not new Date().toISOString(), which is UTC. | — | `budget:read` |
| `graft.accounts.list` | List accounts: [{ id, name, offBudget, closed, balance }]. balance is in cents as of today: future-dated transactions are not included yet. | — | `budget:read` |
| `graft.categories.list` | List categories: [{ id, name, group, isIncome }]. | — | `budget:read` |
| `graft.payees.list` | List payees: [{ id, name }]. | — | `budget:read` |
| `graft.payees.merge` | Merge payees into one: every transaction of the mergeIds payees moves to targetId, and those payees are deleted. | `{ targetId: string, mergeIds: array }` | `payees:write` |
| `graft.transactions.list` | List transactions between two days (inclusive), oldest first, from one account or all of them: [{ id, accountId, date, amount, payeeId, payeeName, importedPayee, categoryId, notes, cleared, transferAccountId }]. importedPayee is the raw text the bank sent; payeeName is what the user calls the payee. transferAccountId is set when the transaction is a transfer to or from another account, otherwise null. | `{ from: string, to: string, accountId?: string }` | `budget:read` |
| `graft.transactions.add` | Add a transaction to an account. Returns { ok: true }. payeeName reuses the payee with that name if one exists, otherwise creates it. Leave categoryId out for off-budget accounts. | `{ accountId: string, date: string, amount: number, payeeName?: string, categoryId?: string, notes?: string, cleared?: boolean }` | `transactions:write` |
| `graft.transactions.update` | Change fields of a transaction. Returns { ok: true }. To remove its category, pass clearCategory: true. | `{ id: string, date?: string, amount?: number, payeeId?: string, categoryId?: string, clearCategory?: boolean, notes?: string, cleared?: boolean }` | `transactions:write` |
| `graft.transactions.merge` | Merge two transactions that are the same real purchase (for example a pending one and its cleared version). Both must have the same amount: to merge a pending charge with its tipped version, first set the pending one's amount with transactions.update. Actual keeps the better-sourced one and deletes the other. Returns { keptId }. | `{ firstId: string, secondId: string }` | `transactions:write` |
| `graft.budget.month` | Get one month of the budget: { month, toBudget, categories: [{ id, name, group, budgeted, spent, balance }] }. spent is negative when money went out. | `{ month: string }` | `budget:read` |
| `graft.budget.set` | Set how much is budgeted (in cents) for a category in a month. Returns { ok: true }. | `{ month: string, categoryId: string, amount: number }` | `budget:write` |

Input types: `string`, `number`, `boolean`, `object`, `array`, `any`. A `?` marks an optional field. Unknown fields are rejected.

## Events

| Event | What it means |
| --- | --- |
| `transactions.imported` | New transactions arrived from the bank. Payload: `{ accountId, accountName, transactions: [...] }`, each transaction shaped like transactions.list returns. |

## Installing

The person installing your feature grants the scopes it needs, for example: `["budget:read"]`.
Ask only for what you use.
