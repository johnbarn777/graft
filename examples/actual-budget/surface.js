// A Graft surface over Actual Budget, built only on Actual's official API
// package (@actual-app/api). No fork, no changes to Actual itself.
import * as actual from "@actual-app/api";
import { surface } from "../../src/index.js";

const READ = "budget:read";

async function payeeIndex() {
  const payees = await actual.getPayees();
  return new Map(payees.map((p) => [p.id, p]));
}

function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function simplify(t, payees) {
  return {
    id: t.id,
    accountId: t.account,
    date: t.date,
    amount: t.amount,
    payeeId: t.payee,
    payeeName: payees.get(t.payee)?.name ?? null,
    importedPayee: t.imported_payee ?? null,
    categoryId: t.category ?? null,
    notes: t.notes ?? null,
    cleared: Boolean(t.cleared),
    transferAccountId: payees.get(t.payee)?.transfer_acct ?? null,
  };
}

export async function listTransactions({ accountId, from, to }) {
  const accounts = accountId ? [{ id: accountId }] : await actual.getAccounts();
  const payees = await payeeIndex();
  const all = [];
  for (const account of accounts) {
    for (const t of await actual.getTransactions(account.id, from, to)) {
      if (!t.is_parent) all.push(simplify(t, payees));
    }
  }
  return all.sort((a, b) => a.date.localeCompare(b.date));
}

export const actualSurface = () => {
  const graft = surface({
    name: "Actual Budget",
    about:
      "Actual is an envelope budgeting app: every dollar of income is assigned to a category each month. " +
      "All money amounts are integers in cents: -1250 means $12.50 spent, 300000 means $3,000.00 received. " +
      "Dates are strings: days are \"YYYY-MM-DD\", months are \"YYYY-MM\". On-budget accounts feed the budget; " +
      "off-budget (tracking) accounts, such as loans or assets, only track a balance and their transactions have no category.",
    version: "0.2.0",
    schedule: true,
    capabilities: {
      "app.today": {
        does: "Today's date: { day: \"YYYY-MM-DD\", month: \"YYYY-MM\" }. The same as graft.time.now; kept for older features.",
        scope: READ,
        run: () => ({ day: localDay(graft.now()), month: localDay(graft.now()).slice(0, 7) }),
      },
      "accounts.list": {
        does:
          "List accounts: [{ id, name, offBudget, closed, balance }]. balance is in cents as of Actual's real today: " +
          "future-dated transactions are not included. For a balance on another day, sum transactions.list up to that day.",
        scope: READ,
        run: async () =>
          Promise.all(
            (await actual.getAccounts()).map(async (a) => ({
              id: a.id,
              name: a.name,
              offBudget: Boolean(a.offbudget),
              closed: Boolean(a.closed),
              balance: await actual.getAccountBalance(a.id),
            })),
          ),
      },
      "categories.list": {
        does: "List categories: [{ id, name, group, isIncome }].",
        scope: READ,
        run: async () => {
          const groups = await actual.getCategoryGroups();
          return groups.flatMap((g) =>
            (g.categories ?? []).map((c) => ({ id: c.id, name: c.name, group: g.name, isIncome: Boolean(g.is_income) })),
          );
        },
      },
      "payees.list": {
        does: "List payees: [{ id, name }].",
        scope: READ,
        run: async () => (await actual.getPayees()).filter((p) => !p.transfer_acct).map((p) => ({ id: p.id, name: p.name })),
      },
      "payees.merge": {
        does: "Merge payees into one: every transaction of the mergeIds payees moves to targetId, and those payees are deleted.",
        scope: "payees:write",
        input: { targetId: "string", mergeIds: "array" },
        run: async ({ targetId, mergeIds }) => {
          if (!mergeIds.every((id) => typeof id === "string")) throw new Error("mergeIds must be an array of payee ids");
          await actual.mergePayees(targetId, mergeIds);
          return { targetId, merged: mergeIds.length };
        },
      },
      "transactions.list": {
        does:
          "List transactions between two days (inclusive), oldest first, from one account or all of them. " +
          "For everything, use from: \"1900-01-01\". Returns " +
          "[{ id, accountId, date, amount, payeeId, payeeName, importedPayee, categoryId, notes, cleared, transferAccountId }]. " +
          "importedPayee is the raw text the bank sent; payeeName is what the user calls the payee. " +
          "transferAccountId is set when the transaction is a transfer to or from another account, otherwise null.",
        scope: READ,
        input: { from: "string", to: "string", accountId: "string?" },
        run: listTransactions,
      },
      "transactions.add": {
        does:
          "Add a transaction to an account. Returns { ok: true }. payeeName reuses the payee with that name if one exists, " +
          "otherwise creates it. Leave categoryId out for off-budget accounts.",
        scope: "transactions:write",
        input: { accountId: "string", date: "string", amount: "number", payeeName: "string?", categoryId: "string?", notes: "string?", cleared: "boolean?" },
        run: async ({ accountId, date, amount, payeeName, categoryId, notes, cleared = true }) => {
          if (!Number.isInteger(amount)) throw new Error("amount must be an integer number of cents");
          await actual.addTransactions(accountId, [{ date, amount, payee_name: payeeName, category: categoryId, notes, cleared }]);
          return { ok: true };
        },
      },
      "transactions.update": {
        does: "Change fields of a transaction. Returns { ok: true }. To remove its category, pass clearCategory: true.",
        scope: "transactions:write",
        input: { id: "string", date: "string?", amount: "number?", payeeId: "string?", categoryId: "string?", clearCategory: "boolean?", notes: "string?", cleared: "boolean?" },
        run: async ({ id, date, amount, payeeId, categoryId, clearCategory, notes, cleared }) => {
          if (clearCategory && categoryId) throw new Error("Pass either categoryId or clearCategory, not both");
          if (clearCategory) categoryId = null;
          if (amount !== undefined && !Number.isInteger(amount)) throw new Error("amount must be an integer number of cents");
          const fields = Object.fromEntries(
            Object.entries({ date, amount, payee: payeeId, category: categoryId, notes, cleared }).filter(([, v]) => v !== undefined),
          );
          await actual.updateTransaction(id, fields);
          return { ok: true };
        },
      },
      "transactions.merge": {
        does:
          "Merge two transactions that are the same real purchase (for example a pending one and its cleared version). " +
          "Both must have the same amount: to merge a pending charge with its tipped version, first set the pending one's " +
          "amount with transactions.update. Actual keeps the better-sourced one and deletes the other. Returns { keptId }.",
        scope: "transactions:write",
        input: { firstId: "string", secondId: "string" },
        run: async ({ firstId, secondId }) => {
          try {
            return { keptId: await actual.mergeTransactions([firstId, secondId]) };
          } catch (error) {
            if (/different amounts/i.test(error.message)) {
              throw new Error("Both transactions must have the same amount. Set one's amount with transactions.update, then merge.");
            }
            throw error;
          }
        },
      },
      "budget.month": {
        does:
          "Get one month of the budget: { month, toBudget, categories: [{ id, name, group, budgeted, spent, balance }] }. " +
          "spent is negative when money went out.",
        scope: READ,
        input: { month: "string" },
        run: async ({ month }) => {
          const m = await actual.getBudgetMonth(month);
          return {
            month: m.month,
            toBudget: m.toBudget,
            categories: m.categoryGroups.flatMap((g) =>
              (g.categories ?? []).map((c) => ({ id: c.id, name: c.name, group: g.name, budgeted: c.budgeted ?? 0, spent: c.spent ?? 0, balance: c.balance ?? 0 })),
            ),
          };
        },
      },
      "budget.set": {
        does: "Set how much is budgeted (in cents) for a category in a month. Returns { ok: true }.",
        scope: "budget:write",
        input: { month: "string", categoryId: "string", amount: "number" },
        run: async ({ month, categoryId, amount }) => {
          if (!Number.isInteger(amount)) throw new Error("amount must be an integer number of cents");
          await actual.setBudgetAmount(month, categoryId, amount);
          return { ok: true };
        },
      },
    },
    before: {
      "transactions.import": {
        means:
          "Transactions from the bank are about to be imported, before any payee is created. Payload: " +
          "`{ accountId, accountName, transactions: [{ date, amount, payee_name, imported_payee, imported_id, cleared }] }`. " +
          "Change payee_name to an existing payee's name to file a transaction under it; leave out a transaction to skip it.",
        scope: "transactions:write",
        changes: { transactions: "array" },
      },
    },
    events: {
      "transactions.imported":
        "New transactions arrived from the bank. Payload: `{ accountId, accountName, transactions: [...] }`, " +
        "each transaction shaped like transactions.list returns.",
    },
  });
  return graft;
};
