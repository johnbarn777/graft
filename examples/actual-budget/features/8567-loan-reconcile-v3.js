export const name = "Loan Reconcile";
export const needs = ["accounts.list", "transactions.list", "transactions.create", "categories.list"];

const money = (cents) => {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return sign + "$" + dollars + "." + String(abs % 100).padStart(2, "0");
};
const toCents = (dollars) => Math.round(dollars * 100);

export const commands = {
  "Loan Reconcile": {
    does: "Enter the loan balance your bank shows (and, if you know it, the interest charged): adds the Interest Charge that makes the loan account match.",
    input: { account: "string", balance: "number", interest: "number?", date: "string?", category: "string?" },
    run: async (input) => {
      const accounts = await graft.accounts.list();
      const wanted = input.account.trim().toLowerCase();
      const account = accounts.find((a) => !a.closed && a.name.toLowerCase() === wanted);
      if (!account) {
        const names = accounts.filter((a) => !a.closed).map((a) => a.name).join(", ");
        throw new Error(`No open account named "${input.account}". Your accounts: ${names}.`);
      }
      const day = input.date || (await graft.time.now()).day;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`date must look like 2026-12-15, not "${day}".`);

      const transactions = await graft.transactions.list({ from: "1900-01-01", to: day, accountId: account.id });
      const current = transactions.reduce((sum, t) => sum + t.amount, 0);
      if (current > 0) {
        throw new Error(`${account.name} has a positive balance (${money(current)}), so it isn't a loan. Pick the loan account.`);
      }
      const target = -Math.abs(toCents(input.balance));
      const gap = target - current;

      const key = "last:" + account.id;
      const last = await graft.storage.get({ key });
      let since = "";
      if (last && last.day < day) {
        const payments = transactions.filter((t) => t.date > last.day && t.amount > 0).reduce((s, t) => s + t.amount, 0);
        const principal = target - last.balance;
        since = ` Since ${last.day}: payments ${money(payments)}, principal paid ${money(principal)}, interest ${money(payments - principal)}.`;
      }

      if (gap === 0) {
        await graft.storage.set({ key, value: { day, balance: target } });
        return `${account.name} already shows ${money(-target)} owed on ${day}: nothing to add.${since}`;
      }
      if (gap > 0) {
        throw new Error(`${account.name} shows ${money(-current)} owed on ${day}, but the bank says ${money(-target)}: ${money(gap)} less. Interest can't lower a loan, so a payment is probably missing or dated after ${day}. Add it, then reconcile again.`);
      }
      if (input.interest !== undefined && toCents(Math.abs(input.interest)) !== -gap) {
        throw new Error(`To reach ${money(-target)} owed, ${account.name} needs ${money(-gap)} of interest, not ${money(toCents(Math.abs(input.interest)))}. Check the balance, the interest, and that every payment up to ${day} is in Actual; or leave interest out to add ${money(-gap)}.`);
      }

      // cleared: true keeps the charge settled, as transactions.add did by default.
      const tx = { accountId: account.id, date: day, amount: gap, payee: "Interest Charge", cleared: true,
        notes: `Loan Reconcile: bank balance ${money(-target)} owed` };
      let categoryNote = "";
      if (!account.offBudget) {
        const categories = await graft.categories.list();
        const catName = (input.category || "Loan Interest").toLowerCase();
        const category = categories.find((c) => !c.isIncome && c.name.toLowerCase() === catName);
        if (category) tx.categoryId = category.id;
        else if (input.category) throw new Error(`No expense category named "${input.category}".`);
        else categoryNote = ' It has no category: there is no "Loan Interest" category, so pass category to pick one.';
        if (category) categoryNote = ` Categorized as ${category.name}.`;
      }
      await graft.transactions.create(tx);
      await graft.storage.set({ key, value: { day, balance: target } });
      return `Added an Interest Charge of ${money(-gap)} to ${account.name} on ${day}; it now shows ${money(-target)} owed, matching your bank.${categoryNote}${since}`;
    },
  },
};