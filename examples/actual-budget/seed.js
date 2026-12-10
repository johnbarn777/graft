// A realistic sample budget, Sep–Dec 2026, that recreates the situations
// described in the Actual feature requests the PoC targets.
import * as actual from "@actual-app/api";

const c = (dollars) => Math.round(dollars * 100);

export async function seed() {
  const checking = await actual.createAccount({ name: "Checking" }, c(4200));
  const visa = await actual.createAccount({ name: "Visa" }, 0);
  const loan = await actual.createAccount({ name: "Car Loan" }, c(-18000));
  await actual.createAccount({ name: "Car", offbudget: true }, c(30000));

  const groups = {};
  for (const [group, names] of Object.entries({
    Living: ["Groceries", "Dining", "Coffee"],
    Bills: ["Insurance", "Subscriptions", "Phone"],
    Debt: ["Loan Interest"],
  })) {
    const groupId = await actual.createCategoryGroup({ name: group });
    for (const name of names) groups[name] = await actual.createCategory({ name, group_id: groupId });
  }
  const income = (await actual.getCategories()).find((cat) => cat.name === "Income").id;
  const loanPayee = (await actual.getPayees()).find((p) => p.transfer_acct === loan).id;

  const t = (date, dollars, payee, imported, category, extra = {}) => ({
    date,
    amount: c(dollars),
    payee_name: payee,
    imported_payee: imported,
    category: category && groups[category],
    cleared: true,
    ...extra,
  });

  const months = ["2026-09", "2026-10", "2026-11"];
  const checkingTx = [];
  const visaTx = [];
  months.forEach((m, i) => {
    checkingTx.push(
      { ...t(`${m}-01`, 3200, "Acme Corp", "ACME CORP PAYROLL"), category: income },
      { ...t(`${m}-15`, 3200, "Acme Corp", "ACME CORP PAYROLL"), category: income },
      t(`${m}-05`, -65, "Telus", "TELUS MOBILITY", "Phone"),
      t(`${m}-06`, -98.4 - i * 7, "Safeway", "SAFEWAY #455", "Groceries"),
      t(`${m}-13`, -121.15 + i * 4, "Safeway", "SAFEWAY #455", "Groceries"),
      t(`${m}-21`, -64.3, "Trader Joe's", "TRADER JOE'S #12", "Groceries"),
      t(`${m}-27`, -88.9 + i, "Safeway", "SAFEWAY #455", "Groceries"),
      { date: `${m}-20`, amount: c(-450), payee: loanPayee, cleared: true },
    );
    visaTx.push(
      t(`${m}-09`, -15.49, "Netflix", "NETFLIX.COM", "Subscriptions"),
      t(`${m}-11`, -11.99, "Spotify", "SPOTIFY P1A2B3", "Subscriptions"),
      t(`${m}-03`, -5.75, "Starbucks", "STARBUCKS #1234", "Coffee"),
      t(`${m}-10`, -6.1, "Starbucks", "STARBUCKS 04567", "Coffee"),
      t(`${m}-17`, -5.95, "Starbucks", "STARBUCKS #1234", "Coffee"),
      t(`${m}-24`, -47.8 + i * 3, "Blue Door Cafe", "BLUE DOOR CAFE", "Dining"),
    );
  });
  checkingTx.push(t("2026-10-03", -1200, "State Farm", "STATE FARM INSURANCE", "Insurance", { notes: "Annual car insurance, Oct 2026 – Sep 2027" }));
  visaTx.push(
    t("2026-11-14", -30, "PHO HOA", "PHO HOA", null, { cleared: false }),
    t("2026-11-15", -36, "PHO HOA", "PHO HOA", "Dining"),
    t("2026-12-02", -91.3, "Safeway", "SAFEWAY #455", null),
    t("2026-12-03", -6.1, "Starbucks", "STARBUCKS #1234", null),
    t("2026-12-04", -20, "Noodle Box", "NOODLE BOX", null),
    t("2026-12-05", -42, "Blue Door Cafe", "BLUE DOOR CAFE", null, { cleared: false }),
  );

  await actual.addTransactions(checking, checkingTx, { runTransfers: true });
  await actual.addTransactions(visa, visaTx);

  for (const m of [...months, "2026-12"]) {
    for (const [name, dollars] of Object.entries({ Groceries: 450, Dining: 150, Coffee: 60, Subscriptions: 30, Phone: 65 })) {
      await actual.setBudgetAmount(m, groups[name], c(dollars));
    }
  }
}

/** What the next bank sync brings in: a tipped charge, a new payee variant, and more. */
export const nextBankSync = {
  account: "Visa",
  transactions: [
    { date: "2026-12-06", amount: c(-50.4), payee_name: "BLUE DOOR CAFE", imported_payee: "BLUE DOOR CAFE", imported_id: "sync-1", cleared: true },
    { date: "2026-12-07", amount: c(-5.85), payee_name: "STARBUCKS 09876", imported_payee: "STARBUCKS 09876", imported_id: "sync-2", cleared: true },
    { date: "2026-12-07", amount: c(-102.44), payee_name: "SAFEWAY #455", imported_payee: "SAFEWAY #455", imported_id: "sync-3", cleared: true },
    { date: "2026-12-08", amount: c(-11.99), payee_name: "SPOTIFY P1A2B3", imported_payee: "SPOTIFY P1A2B3", imported_id: "sync-4", cleared: true },
  ],
};
