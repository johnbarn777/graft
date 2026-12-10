# Feature proposal: Defer prepaid expense

> Built on Actual Budget (surface 0.1.1, graft/0.1) and given back by its author.
> Maintainers: integrate it, take inspiration from it, or close it. It runs sandboxed today and needs nothing from you.

**Why:** Annual insurance made October look overspent and the other months look free. This spreads it over the months it covers.

**Original request:** https://github.com/actualbudget/actual/issues/9362

## What it does

- **Commands:** "Defer transaction"
- **Reacts to:** nothing

## What it touches

| Capability | Scope | Calls | Failures |
| --- | --- | --- | --- |
| `accounts.list` | `budget:read` | 1 | 0 |
| `transactions.list` | `budget:read` | 1 | 0 |
| `transactions.add` | `transactions:write` | 13 | 0 |
| `transactions.update` | `transactions:write` | 1 | 0 |

## Real use

- Installed 2026-12-10T03:55:42.449Z, last run 2026-12-10T03:55:42.449Z
- 1 run, 0 failed: command Defer transaction ×1

## Code

```js
// Issue #9362: Defer a prepaid expense over several months.
// "Defer transaction" spreads one payment (e.g. annual insurance) evenly over N months.
// The original stays untouched in its account (so it still matches the bank). In an
// on-budget holding account ("Prepaid Expenses" by default, which you create once) it adds
// one +total entry that cancels the original's spending, then one -share entry per month,
// all in the original category. Leftover cents go on the first months.
// Graft cannot create accounts or real transfers, so the +total entry stands in for the transfer.

export const name = "Defer prepaid expense";
export const needs = ["accounts.list", "transactions.list", "transactions.add", "transactions.update"];

const MARK = "[deferred";

function addMonths(month, k) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + k, 1));
  return d.toISOString().slice(0, 7);
}

// Split total into n shares that add up exactly; extra cents go on the first shares.
function shares(total, n) {
  const sign = total < 0 ? -1 : 1;
  const abs = Math.abs(total);
  const base = Math.floor(abs / n);
  const extra = abs - base * n;
  return Array.from({ length: n }, (_, i) => sign * (base + (i < extra ? 1 : 0)));
}

async function findTransaction(input) {
  // Search every transaction; ids, payee, date and amount narrow it down.
  const all = await graft.transactions.list({ from: "2000-01-01", to: "2099-12-31" });
  if (input.transactionId) return all.find((t) => t.id === input.transactionId);
  const matches = all.filter(
    (t) =>
      !(t.notes || "").startsWith("Deferral of") &&
      (!input.date || t.date === input.date) &&
      (!input.payee || (t.payeeName || "").toLowerCase() === input.payee.toLowerCase()) &&
      (input.amount === undefined || t.amount === input.amount),
  );
  if (matches.length > 1) {
    throw new Error(`${matches.length} transactions match; add date/amount or pass transactionId: ` +
      matches.map((t) => `${t.id} ${t.date} ${t.payeeName} ${t.amount}`).join("; "));
  }
  return matches[0];
}

export const commands = {
  // input: { transactionId? | payee?, date?, amount?, months: number, startMonth?: "YYYY-MM", holdingAccount?: string }
  "Defer transaction": async (input) => {
    const months = input.months;
    if (!Number.isInteger(months) || months < 2 || months > 120) {
      throw new Error("months must be a whole number between 2 and 120");
    }
    if (!input.transactionId && !input.payee && !input.date) {
      throw new Error("Say which transaction: transactionId, or payee and/or date (and amount if needed)");
    }
    const tx = await findTransaction(input);
    if (!tx) throw new Error("No matching transaction found");
    if (!tx.categoryId) throw new Error("Categorize the transaction first; the deferred entries reuse its category");
    if ((tx.notes || "").includes(MARK)) {
      return { status: "already deferred", transaction: tx.id, notes: tx.notes };
    }

    const holdingName = input.holdingAccount || "Prepaid Expenses";
    const accounts = await graft.accounts.list();
    const holding = accounts.find((a) => a.name === holdingName && !a.closed);
    if (!holding) {
      throw new Error(`No open account named "${holdingName}". Create an on-budget account with that name ` +
        `(Graft features cannot create accounts), or pass holdingAccount.`);
    }
    if (holding.offBudget) throw new Error(`"${holdingName}" must be on-budget so the budget sees the monthly spending`);
    if (holding.id === tx.accountId) throw new Error("The holding account must differ from the payment's account");

    const label = `${tx.payeeName || "payment"} ${tx.date}`;
    const startMonth = input.startMonth || tx.date.slice(0, 7);
    const parts = shares(tx.amount, months);

    // 1. Cancel the original's spending in its category (stands in for a transfer).
    await graft.transactions.add({
      accountId: holding.id, date: tx.date, amount: -tx.amount, payeeName: tx.payeeName || undefined,
      categoryId: tx.categoryId, notes: `Deferral of ${label}: prepaid in`,
    });
    // 2. One share per month, on the payment date in its own month, else on the 1st.
    const entries = [];
    for (let i = 0; i < months; i++) {
      const month = addMonths(startMonth, i);
      const date = month === tx.date.slice(0, 7) ? tx.date : `${month}-01`;
      await graft.transactions.add({
        accountId: holding.id, date, amount: parts[i], payeeName: tx.payeeName || undefined,
        categoryId: tx.categoryId, notes: `Deferral of ${label} (${i + 1}/${months})`,
      });
      entries.push({ date, amount: parts[i] });
    }
    // 3. Mark the original so the command will not defer it twice.
    const notes = `${tx.notes ? tx.notes + " " : ""}${MARK} over ${months} months to ${holdingName}]`;
    await graft.transactions.update({ id: tx.id, notes });

    return {
      status: "deferred",
      original: { id: tx.id, date: tx.date, payee: tx.payeeName, amount: tx.amount },
      holdingAccount: holdingName,
      monthlyAmount: parts[parts.length - 1],
      entries,
      check: { sumOfShares: parts.reduce((a, b) => a + b, 0), original: tx.amount },
    };
  },
};
```

