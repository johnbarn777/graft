// A Graft surface over Actual Budget, built only on Actual's official API
// package (@actual-app/api). No fork, no changes to Actual itself.
import { randomUUID } from "node:crypto";
import * as actual from "@actual-app/api";
import { surface } from "../../src/index.js";

const READ = "budget:read";

async function payeeIndex() {
  const payees = await actual.getPayees();
  return new Map(payees.map((p) => [p.id, p]));
}

/** The day `d` falls on in `zone`, or in the zone the app runs in. */
function localDay(d = new Date(), zone) {
  if (!zone) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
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
    notes: t.notes || null,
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

/**
 * @param {object} [options]
 * @param {(user: string) => string | undefined} [options.timeZone]  Each user's IANA time zone, from Actual's user settings.
 * @param {typeof fetch} [options.fetch]  How features reach ntfy.sh. Dev mode passes a fake.
 * @param {Map | object} [options.store]  Where installs and features' storage are kept.
 * @param {Map | object} [options.secretStore]  Where users' ntfy tokens are kept.
 * @param {Function} [options.devMode]  Developer mode, for graft try (see graft.dev.js).
 * @param {string} [options.version]  The release of the surface: VERSION, or NEXT (see `next` below).
 */
/** Who runs this Actual server, and installs extensions on Graft's own surface. */
export const OWNER = "owner";

/** The surface's release now, and the next, breaking one. Each one's contract is saved in contracts/. */
export const VERSION = "1.1.0";
export const NEXT = "2.0.0";

const centsOnly = (amount) => {
  if (!Number.isInteger(amount)) throw new Error("amount must be an integer number of cents");
};

async function addTransaction({ accountId, date, amount, payee, categoryId, notes, cleared }) {
  centsOnly(amount);
  if (!(await actual.getAccounts()).some((a) => a.id === accountId)) throw new Error(`There's no account with id "${accountId}". Use an id from accounts.list`);
  const id = randomUUID();
  await actual.addTransactions(accountId, [{ id, date, amount, payee_name: payee, category: categoryId, notes, cleared }]);
  return id;
}

/** Release 2.0.0's capabilities: what 1.1.0 deprecated is gone, and transactions.update takes a null category. */
function next({ "app.today": _today, "transactions.add": _add, "transactions.update": update, ...kept }) {
  const { clearCategory, ...input } = update.input;
  return {
    ...kept,
    "transactions.update": {
      ...update,
      does:
        "Change fields of a transaction. Returns { ok: true }. categoryId is a category's id, or null to remove the category. " +
        "payeeId must be a payee from payees.list: this surface can't create or change transfers.",
      input: { ...input, categoryId: "any?" },
      run: ({ categoryId, ...fields }) => {
        if (categoryId !== undefined && categoryId !== null && typeof categoryId !== "string") throw new Error("categoryId must be a category's id, or null to remove the category");
        return update.run({ ...fields, ...(categoryId === null ? { clearCategory: true } : { categoryId }) });
      },
    },
  };
}

export const actualSurface = ({ timeZone, fetch, store, secretStore, devMode, authenticate, version = VERSION } = {}) => {
  const graft = surface({
    // Graft's own surface on Actual, for whoever runs this Actual server: extensions there check each install
    // and receive the audit log (extensions/install-guard.js and extensions/audit-export.js).
    extensions: {
      user: OWNER,
      network: ["ntfy.sh", "http-intake.logs.datadoghq.com"],
      secrets: {
        ntfy: { domain: "ntfy.sh", does: "The owner's ntfy access token (tk_...), for notices to their phone through ntfy.sh." },
        datadog: {
          domain: "http-intake.logs.datadoghq.com",
          header: "DD-API-KEY",
          does: "The owner's Datadog API key, for sending Actual's audit log to Datadog Logs (POST /api/v2/logs, a JSON list of logs).",
        },
      },
    },
    name: "Actual Budget",
    about:
      "Actual is an envelope budgeting app: every dollar of income is assigned to a category each month. " +
      "All money amounts are integers in cents: -1250 means $12.50 spent, 300000 means $3,000.00 received. " +
      "Dates are strings: days are \"YYYY-MM-DD\", months are \"YYYY-MM\". Actual stores no currency: show amounts with " +
      "the symbol the user uses ($ in the sample budget). On-budget accounts feed the budget; " +
      "off-budget (tracking) accounts, such as loans or assets, only track a balance and their transactions have no category.",
    version,
    schedule: true,
    timeZone,
    network: ["ntfy.sh"],
    secrets: {
      ntfy: {
        domain: "ntfy.sh",
        does:
          "Your ntfy access token (tk_...), for push notifications to your phone through ntfy.sh. " +
          "Send to `https://ntfy.sh/<topic>` with the message as the body; ntfy's own headers (Title, Priority, Tags, Click) work. " +
          "The user stores the token in Actual's settings.",
      },
    },
    ...(fetch && { fetch }),
    ...(store && { store }),
    ...(secretStore && { secretStore }),
    ...(devMode && { devMode }),
    ...(authenticate && { authenticate }),
    capabilities: (version === NEXT ? next : (c) => c)({
      "app.today": {
        does: "Today's date: { day: \"YYYY-MM-DD\", month: \"YYYY-MM\" }. The same as graft.time.now; kept for older features.",
        deprecated: "Use graft.time.now; this goes in 2.0",
        scope: READ,
        effect: "read",
        run: (_, { user }) => {
          const day = localDay(graft.now(), timeZone?.(user));
          return { day, month: day.slice(0, 7) };
        },
      },
      "accounts.list": {
        does:
          "List accounts: [{ id, name, offBudget, closed, balance }]. balance is in cents as of Actual's real today: " +
          "future-dated transactions are not included. For a balance on another day, sum transactions.list up to that day.",
        scope: READ,
        effect: "read",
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
        effect: "read",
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
        effect: "read",
        run: async () => (await actual.getPayees()).filter((p) => !p.transfer_acct).map((p) => ({ id: p.id, name: p.name })),
      },
      "payees.merge": {
        does: "Merge payees into one: every transaction of the mergeIds payees moves to targetId, and those payees are deleted.",
        scope: "payees:write",
        effect: "destructive",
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
          "transferAccountId is set when the transaction is a transfer to or from another account, otherwise null. " +
          "notes is null when there are none (an empty note too). " +
          "A pending charge the bank hasn't settled yet has cleared: false.",
        scope: READ,
        effect: "read",
        input: { from: "string", to: "string", accountId: "string?" },
        run: listTransactions,
      },
      "transactions.create": {
        does:
          "Create a transaction in an account. Returns { id }, the new transaction's id. amount is in cents. cleared defaults to " +
          "false, as for one typed into Actual: pass cleared: true for one that's settled. payee reuses the payee with that name if one exists, " +
          "otherwise creates it; an account's name makes an ordinary payee, not a transfer (this surface can't make transfers). " +
          "Leave categoryId out for off-budget accounts. On an on-budget account, a transaction without a category " +
          "counts toward no category and doesn't change toBudget.",
        scope: "transactions:write",
        input: { accountId: "string", date: "string", amount: "number", payee: "string?", categoryId: "string?", notes: "string?", cleared: "boolean?" },
        run: async ({ cleared = false, ...t }) => ({ id: await addTransaction({ ...t, cleared }) }),
      },
      "transactions.add": {
        deprecated: "Use transactions.create, with cleared: true to keep the default here; this goes in 2.0",
        does:
          "Add a transaction to an account. Returns { ok: true, id }, the new transaction's id. cleared defaults to true. payeeName reuses the payee with that name if one exists, " +
          "otherwise creates it; an account's name makes an ordinary payee, not a transfer (this surface can't make transfers). " +
          "Leave categoryId out for off-budget accounts. On an on-budget account, a transaction without a category " +
          "counts toward no category and doesn't change toBudget.",
        scope: "transactions:write",
        input: { accountId: "string", date: "string", amount: "number", payeeName: "string?", categoryId: "string?", notes: "string?", cleared: "boolean?" },
        run: async ({ payeeName, cleared = true, ...t }) => ({ ok: true, id: await addTransaction({ ...t, payee: payeeName, cleared }) }),
      },
      "transactions.update": {
        does:
          "Change fields of a transaction. Returns { ok: true }. To remove its category, pass clearCategory: true. " +
          "payeeId must be a payee from payees.list: this surface can't create or change transfers.",
        scope: "transactions:write",
        input: { id: "string", date: "string?", amount: "number?", payeeId: "string?", categoryId: "string?", clearCategory: "boolean?", notes: "string?", cleared: "boolean?" },
        run: async ({ id, date, amount, payeeId, categoryId, clearCategory, notes, cleared }) => {
          if (clearCategory && categoryId) throw new Error("Pass either categoryId or clearCategory, not both");
          if (clearCategory) categoryId = null;
          if (amount !== undefined) centsOnly(amount);
          if (payeeId !== undefined && (await payeeIndex()).get(payeeId)?.transfer_acct) {
            throw new Error("That payee is a transfer to another account, and this surface can't create or change transfers. Use a payee from payees.list.");
          }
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
          "If their amounts differ (a pending charge and its tipped version), pass amount: the amount to keep. Both take it " +
          "only as part of the merge, so nothing changes until the merge happens. Actual keeps the one the bank imported " +
          "(else the one with an importedPayee, else the earlier one), with its own date and amount, fills its empty payee, " +
          "category and notes from the other, marks it cleared if either was, and deletes the other. Returns { keptId }.",
        scope: "transactions:write",
        effect: "destructive",
        input: { firstId: "string", secondId: "string", amount: "number?" },
        run: async ({ firstId, secondId, amount }) => {
          if (amount !== undefined) centsOnly(amount);
          const { data: found } = await actual.aqlQuery(actual.q("transactions").filter({ id: { $oneof: [firstId, secondId] } }).select(["id", "amount"]));
          if (found.length !== 2 || firstId === secondId) throw new Error("firstId and secondId must be two different transactions from transactions.list");
          if (amount === undefined && found[0].amount !== found[1].amount) {
            throw new Error("The two amounts differ. Pass amount, the amount to keep (for a tipped charge, the cleared one's), and merge again.");
          }
          if (amount !== undefined) for (const t of found) await actual.updateTransaction(t.id, { amount });
          try {
            return { keptId: await actual.mergeTransactions([firstId, secondId]) };
          } catch (error) {
            if (amount !== undefined) for (const t of found) await actual.updateTransaction(t.id, { amount: t.amount });
            throw error;
          }
        },
      },
      "budget.month": {
        does:
          "Get one month of the budget: { month, toBudget, categories: [{ id, name, group, budgeted, spent, balance }] }. " +
          "spent is negative when money went out. Overspending carries forward: money a category overspent in one " +
          "month comes out of the next month's toBudget.",
        scope: READ,
        effect: "read",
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
          centsOnly(amount);
          await actual.setBudgetAmount(month, categoryId, amount);
          return { ok: true };
        },
      },
    }),
    before: {
      "transactions.import": {
        means:
          "Transactions from the bank are about to be imported, before any payee is created. Payload: " +
          "`{ accountId, accountName, transactions: [{ date, amount, payee_name, imported_payee, imported_id, cleared }] }`. " +
          "To change any of them, return the full list: transactions you leave out are skipped. Each keeps its imported_id; " +
          "you may change payee_name, date, amount, cleared and notes, and add no transactions. payee_name is matched to an " +
          "existing payee's exact name; any other name creates a new payee. If Actual can't accept the list, it imports the original.",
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
