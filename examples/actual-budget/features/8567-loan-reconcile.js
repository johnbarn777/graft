// Issue #8567: Loan interest reconciliation from the lender's current balance.
// "Reconcile loan" takes the balance the lender reports (and/or the interest charged) and
// adds the "Interest Charge" transaction that makes the loan register match:
//   interest = Actual's balance - lender's balance   (both negative for a debt).
// Rerunning with the same balance adds nothing, because the register already matches.
// Graft exposes no bank-reported balance, so this cannot run automatically on sync.

export const name = "Loan reconcile";
export const needs = ["accounts.list", "categories.list", "transactions.list", "transactions.add"];

const PAYEE = "Interest Charge";

// Local calendar day; toISOString() would give the UTC day, which can be tomorrow.
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export const commands = {
  // input: { account: string, balance?: number (cents, negative for debt), interest?: number (cents, positive),
  //          date?: "YYYY-MM-DD", category?: string (default "Loan Interest") }
  "Reconcile loan": async (input) => {
    if (input.balance === undefined && input.interest === undefined) {
      throw new Error("Give the lender's current balance (cents, e.g. -1672203) and/or the interest charged (cents, e.g. 7203)");
    }
    const accounts = await graft.accounts.list();
    const loan = accounts.find((a) => a.name === input.account);
    if (!loan) throw new Error(`No account named "${input.account}". Accounts: ${accounts.map((a) => a.name).join(", ")}`);

    const date = input.date || today();
    // Interest increases the debt, so it is a negative amount on the loan account.
    const amount = input.balance !== undefined ? input.balance - loan.balance : -Math.abs(input.interest);

    const summary = { account: loan.name, actualBalance: loan.balance, lenderBalance: input.balance ?? null, date };
    if (amount === 0) return { ...summary, status: "already reconciled, nothing added" };
    if (amount > 0) {
      return { ...summary, status: "not added", reason: `The lender says you owe ${amount} cents less than Actual shows; ` +
        "that is not interest. Check for a missing payment or a wrong starting balance." };
    }
    if (input.balance !== undefined && input.interest !== undefined && -amount !== Math.abs(input.interest)) {
      summary.warning = `Interest you entered (${Math.abs(input.interest)}) differs from the balance gap (${-amount}); ` +
        "used the balance gap so the register matches the lender.";
    }

    // Interest-only mode: skip if the same charge was already recorded that day.
    if (input.balance === undefined) {
      const sameDay = await graft.transactions.list({ from: date, to: date, accountId: loan.id });
      if (sameDay.some((t) => t.payeeName === PAYEE && t.amount === amount)) {
        return { ...summary, status: "already recorded, nothing added" };
      }
    }

    const tx = { accountId: loan.id, date, amount, payeeName: PAYEE, notes: input.balance !== undefined
    ? `Loan reconcile: lender balance ${input.balance}` : "Loan reconcile: interest entered" };
    if (!loan.offBudget) {
      // On-budget loans need a category so the interest shows up as spending.
      const catName = input.category || "Loan Interest";
      const cat = (await graft.categories.list()).find((c) => c.name === catName);
      if (!cat) throw new Error(`No category named "${catName}"; pass category`);
      tx.categoryId = cat.id;
    }
    await graft.transactions.add(tx);
    return { ...summary, status: "added", interestCharge: amount, newBalance: loan.balance + amount };
  },
};
