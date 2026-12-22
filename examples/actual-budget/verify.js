// Independent check of the agent-built features. Each check starts from a fresh
// copy of the sample budget, runs the feature, then reads the budget directly
// through the host (not through the feature) to confirm what really changed.
//
//   node verify.js
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import * as actual from "@actual-app/api";
import { openActual, USER, atUserTime, SAMPLE_NTFY_TOKEN, SAMPLE_DATADOG_KEY } from "./host.js";
import { household } from "./seed.js";
import { listTransactions, NEXT, OWNER, VERSION } from "./surface.js";
import { endpoint } from "../../src/index.js";

const read = (f) => readFile(new URL(`features/${f}`, import.meta.url), "utf8");
const readExtension = (f) => readFile(new URL(`extensions/${f}`, import.meta.url), "utf8");
const all = () => listTransactions({ from: "2026-01-01", to: "2027-12-31" });
const WAITING = /waiting for approval/;

/** The user says yes to every call waiting for it, then the command runs again, until it goes through. Returns the yeses. */
async function approveAndRerun(graft, feature, command, input = {}) {
  let yeses = 0;
  for (let round = 0; round < 5; round++) {
    for (const a of (await graft.approvals(USER)).filter((a) => a.status === "waiting")) {
      await graft.approve(a.id);
      yeses++;
    };
    try {
      await feature.run(command, input);
      return yeses;
    } catch (error) {
      if (!WAITING.test(error.message)) throw error;
    }
  }
  throw new Error(`"${command}" still waits for approval after 5 yeses`);
}
// Actual's balance excludes future-dated entries unless given a cutoff, so check as of the end of 2027.
const balance = async (name) => actual.getAccountBalance((await actual.getAccounts()).find((a) => a.name === name).id, new Date("2028-01-01"));
const spent = async (month, category) => (await actual.getBudgetMonth(month)).categoryGroups.flatMap((g) => g.categories).find((c) => c.name === category).spent;

const STATE_FARM = { payee: "State Farm", date: "2026-10-03", months: 12 };
const v1Commands = {};

/** Four features a user installs and uses: two that 2.0.0 breaks, and two it doesn't. */
async function useFeatures(graft, { loan = "8567-loan-reconcile-v2.js", defer = "9362-defer-prepaid-v3.js" } = {}) {
  await actual.createAccount({ name: "Prepaid Expenses" }, 0);
  const install = async (file, name, grant = ["*"]) => graft.install(await read(file), { user: USER, name, grant });
  const writes = ["budget:read", "transactions:write"];
  const f = {
    "Loan Reconcile": await install(loan, "Loan Reconcile", writes),
    "Defer prepaid expenses": await install(defer, "Defer prepaid expenses", writes),
    "Payee learning": await install("8768-payee-learning-v2.js", "Payee learning"),
    Alerts: await install("9400-attention-push.js", "Alerts", ["*", "net:ntfy.sh", "secret:ntfy"]),
  };
  const kept = ["Loan Reconcile", "Defer prepaid expenses"];
  if (graft.version === VERSION) {
    for (const { id, command, does, input } of graft.commands(USER)) if (kept.some((name) => f[name].id === id)) v1Commands[command] = { does, input };
  }
  const owed = -(await balance("Car Loan"));
  await f["Loan Reconcile"].run("Loan Reconcile", { account: "Car Loan", balance: (owed + 7203) / 100 });
  await f["Defer prepaid expenses"].run("Defer a payment", STATE_FARM);
  return { kept, moved: ["Alerts", "Payee learning"], ids: Object.fromEntries(Object.entries(f).map(([name, x]) => [name, x.id])) };
}

/** An agent on another machine: one tool call over HTTP with `token`, as graft serve answers it. */
const overHttp = (respond, token) => async (name, args = {}) => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const r = await respond({ method: "POST", headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body });
  return r.status === 200 ? JSON.parse(r.body).result : { status: r.status };
};

/** How to open Actual for a check that isn't on the sample budget. */
const opening = {
  "#8598 possible duplicates, over graft serve": {
    fill: household,
    authenticate: (headers) => ({ "Bearer sams-token": "sam", "Bearer kims-token": "kim" })[headers.authorization] ?? null,
  },
};

const checks = {
  async "9362 defer a prepaid expense"(graft) {
    await actual.createAccount({ name: "Prepaid Expenses" }, 0);
    const checkingBefore = await balance("Checking");
    const f = await graft.install(await read("9362-defer-prepaid.js"), { user: USER, grant: ["*"] });
    await f.run("Defer transaction", { payee: "State Farm", months: 12 });
    const months = ["2026-10", "2026-11", "2026-12", "2027-01", "2027-06", "2027-09"];
    for (const m of months) assert.equal(await spent(m, "Insurance"), -10000, `Insurance spent in ${m}`);
    assert.equal(await balance("Checking"), checkingBefore, "the real payment is untouched");
    assert.equal(await balance("Prepaid Expenses"), 0, "holding account nets to zero after 12 months");
    const again = await f.run("Defer transaction", { payee: "State Farm", months: 12 });
    assert.match(JSON.stringify(again), /already deferred/);
    return "Oct 2026 – Sep 2027 each show $100.00 of Insurance; rerun refused";
  },

  async "9362 v2: defer with declared inputs, rerun safe, undo restores the budget (Graft 0.3, command inputs)"(graft) {
    await actual.createAccount({ name: "Prepaid Expenses" }, 0);
    const months = ["2026-10", "2026-11", "2026-12", "2027-01", "2027-06", "2027-09", "2027-10"];
    const spentBefore = await Promise.all(months.map((m) => spent(m, "Insurance")));
    const checkingBefore = await balance("Checking");
    const f = await graft.install(await read("9362-defer-prepaid-v2.js"), { user: USER, grant: ["*"] });
    const command = graft.commands(USER).find((c) => c.command === "Defer a prepaid expense");
    assert.equal(command.input.months, "number", "the command declares its input");
    await assert.rejects(f.run("Defer a prepaid expense", { payee: "State Farm", months: "12" }), /"months" should be a number/);
    await f.run("Defer a prepaid expense", { payee: "State Farm", months: 12 });
    const after = await Promise.all(months.map((m) => spent(m, "Insurance")));
    assert.deepEqual(after, [-10000, -10000, -10000, -10000, -10000, -10000, 0], "Oct 2026 – Sep 2027 show $100.00 each");
    assert.equal(await balance("Checking"), checkingBefore, "the real payment is untouched");
    assert.equal(await balance("Prepaid Expenses"), 0, "holding account nets to zero after 12 months");
    const count = (await all()).length;
    await assert.rejects(f.run("Defer a prepaid expense", { payee: "State Farm", months: 12 }), /13 payments to "State Farm" match/);
    assert.match(JSON.stringify(await f.run("Defer a prepaid expense", { payee: "State Farm", date: "2026-10-03", amount: -120000, months: 12 })), /Nothing new/);
    assert.equal((await all()).length, count, "rerun adds nothing");
    await f.run("Undo a deferral", { payee: "State Farm", date: "2026-10-03" });
    assert.deepEqual(await Promise.all(months.map((m) => spent(m, "Insurance"))), spentBefore, "undo puts the budget back");
    return "declared input checked before running; 12 × $100 of Insurance; rerun adds nothing (by payee alone it asks which payment); undo restores every month";
  },

  async "9362 v3: preview, defer, rerun, undo, redo (built with graft try from GRAFT.md alone)"(graft) {
    const months = ["2026-10", "2026-11", "2026-12", "2027-01", "2027-06", "2027-09", "2027-10"];
    const spentBefore = await Promise.all(months.map((m) => spent(m, "Insurance")));
    const checkingBefore = await balance("Checking");
    const f = await graft.install(await read("9362-defer-prepaid-v3.js"), { user: USER, grant: ["*"] });
    const input = { payee: "State Farm", date: "2026-10-03", months: 12 };
    await assert.rejects(f.run("Defer a payment", input), /Prepaid Expenses/, "without the account it names the fix");
    await actual.createAccount({ name: "Prepaid Expenses" }, 0);
    const count = (await all()).length;
    await f.run("Preview a deferral", input);
    assert.equal((await all()).length, count, "preview changes nothing");
    await f.run("Defer a payment", input);
    assert.deepEqual(await Promise.all(months.map((m) => spent(m, "Insurance"))), [-10000, -10000, -10000, -10000, -10000, -10000, 0], "Oct 2026 – Sep 2027 show $100.00 each");
    assert.equal(await balance("Checking"), checkingBefore, "the real payment's account is untouched");
    assert.equal(await balance("Prepaid Expenses"), 0, "holding account nets to zero after 12 months");
    const deferred = (await all()).length;
    await f.run("Defer a payment", input);
    assert.equal((await all()).length, deferred, "rerun adds nothing");
    await f.run("Undo a deferral", { payee: "State Farm", date: "2026-10-03" });
    assert.deepEqual(await Promise.all(months.map((m) => spent(m, "Insurance"))), spentBefore, "undo puts the budget back");
    assert.equal(await balance("Checking"), checkingBefore);
    await f.run("Defer a payment", input);
    assert.equal((await all()).length, deferred, "deferring again reuses the undone rows");
    assert.equal(await spent("2027-06", "Insurance"), -10000);
    return "names the missing account; preview changes nothing; 12 × $100 of Insurance; rerun adds nothing; undo restores every month; redo adds no rows";
  },

  async "8567 loan interest from the lender's balance"(graft) {
    const f = await graft.install(await read("8567-loan-reconcile.js"), { user: USER, grant: ["*"] });
    await f.run("Reconcile loan", { account: "Car Loan", balance: -1695570 });
    assert.equal(await balance("Car Loan"), -1695570);
    const interest = (await all()).filter((t) => t.amount === -30570);
    assert.equal(interest.length, 1, "one interest charge of $305.70");
    await f.run("Reconcile loan", { account: "Car Loan", balance: -1695570 });
    assert.equal((await all()).filter((t) => t.amount === -30570).length, 1, "rerun adds nothing");
    return "added one $305.70 interest charge; loan matches lender; rerun added nothing";
  },

  async "8567 v2: Loan Reconcile, with only the scopes its install request asked for (built over graft mcp, no files)"(graft) {
    const f = await graft.install(await read("8567-loan-reconcile-v2.js"), { user: USER, grant: ["budget:read", "transactions:write"] });
    const owed = -(await balance("Car Loan"));
    const bank = (owed + 7203) / 100;
    const before = new Set((await all()).map((t) => t.id));
    const count = before.size;
    await f.run("Loan Reconcile", { account: "Car Loan", balance: bank, interest: 72.03 });
    assert.equal(await balance("Car Loan"), -(owed + 7203), "the loan matches the bank");
    const added = (await all()).filter((t) => !before.has(t.id));
    assert.equal(added.length, 1, "one transaction");
    assert.equal(added[0].amount, -7203, "of $72.03 interest");
    await f.run("Loan Reconcile", { account: "car loan", balance: bank });
    assert.equal((await all()).length, count + 1, "rerun adds nothing");
    await assert.rejects(f.run("Loan Reconcile", { account: "Car Loan", balance: bank - 10 }), /less/, "a lower balance means a missing payment");
    await assert.rejects(f.run("Loan Reconcile", { account: "Car", balance: 1 }), /isn't a loan/, "an asset isn't a loan");
    await assert.rejects(f.run("Loan Reconcile", { account: "Car Loan", balance: bank + 1, interest: 50 }), /needs \$1\.00 of interest/, "a wrong interest names the right one");
    assert.equal((await all()).length, count + 1, "refusals change nothing");
    return "with budget:read and transactions:write only: one $72.03 interest charge; loan matches the bank; rerun adds nothing; a lower balance, an asset or a wrong interest is refused and changes nothing";
  },

  async "8768 learn payees from imported names: its payee merge waits for a yes (Graft 0.3, approval)"(graft, app) {
    await graft.install(await read("8768-payee-learning.js"), { user: USER, grant: ["*"] });
    const { deliveries } = await app.bankSync();
    assert.ok(deliveries.length === 1 && !deliveries[0].ok && WAITING.test(deliveries[0].error), JSON.stringify(deliveries));
    const [asked, ...more] = await graft.approvals(USER);
    assert.ok(asked && !more.length && asked.capability === "payees.merge" && asked.status === "waiting", JSON.stringify(await graft.approvals(USER)));
    const names = (await actual.getPayees()).map((p) => p.name);
    assert.ok(names.includes("Starbucks 09876") && names.includes("Safeway #455"), "no payee merged without a yes");
    return "the variant payees' merge waits for the user's yes, and nothing is merged before it; v1 merges only from its event handler, so nothing runs it again after a yes (v2 creates no payees, so it needs none)";
  },

  async "8768 v2: payees learned before import, so none are created (Graft 0.3, before hooks)"(graft, app) {
    const payeesBefore = (await actual.getPayees()).map((p) => p.name).sort();
    await graft.install(await read("8768-payee-learning-v2.js"), { user: USER, grant: ["*"] });
    const { before, imported, ignoredChange } = await app.bankSync();
    assert.ok(before.length === 1 && before[0].ok && before[0].changed && !ignoredChange, JSON.stringify(before));
    const byRaw = Object.fromEntries(imported.map((t) => [t.importedPayee, t.payeeName]));
    assert.deepEqual(byRaw, { "BLUE DOOR CAFE": "Blue Door Cafe", "STARBUCKS 09876": "Starbucks", "SAFEWAY #455": "Safeway", "SPOTIFY P1A2B3": "Spotify" });
    assert.deepEqual(imported.map((t) => [t.date, t.amount]), [["2026-12-06", -5040], ["2026-12-07", -585], ["2026-12-07", -10244], ["2026-12-08", -1199]], "dates and amounts untouched");
    assert.deepEqual((await actual.getPayees()).map((p) => p.name).sort(), payeesBefore, "no payee was created, so none needs merging");
    return "4 imports filed under existing payees before import; not one payee created";
  },

  async "8768 v2: a mapping the user stored applies to the next import"(graft, app) {
    const f = await graft.install(await read("8768-payee-learning-v2.js"), { user: USER, grant: ["*"] });
    await f.run("Map bank payee", { match: "/^SAFEWAY/", payee: "Blue Door Cafe" });
    const { imported } = await app.bankSync();
    assert.equal(imported.find((t) => t.importedPayee === "SAFEWAY #455").payeeName, "Blue Door Cafe", "the user's mapping beats what was learned");
    assert.equal(imported.find((t) => t.importedPayee === "STARBUCKS 09876").payeeName, "Starbucks");
    return "a stored regex mapping overrides the learned payee on the next sync";
  },

  async "9400 attention alerts: once a day at the user's 9:00, key added by Actual (Graft 0.3, secrets and time zones)"(graft, app) {
    graft.now = () => atUserTime("2026-12-11", 7);
    const f = await graft.install(await read("9400-attention-push.js"), { user: USER, grant: ["*", "net:ntfy.sh", "secret:ntfy"] });
    await f.run("Set up attention alerts", { topic: "budget-alerts-check" });
    const at = async (day, hour) => {
      graft.now = () => atUserTime(day, hour);
      return graft.tick();
    };
    await at("2026-12-11", 8);
    assert.equal(app.sent.length, 0, "nothing before the user's 9:00 (in UTC that's 19:00, on another day for most servers)");
    const nine = await at("2026-12-11", 9);
    assert.ok(nine.every((d) => d.ok), JSON.stringify(nine));
    assert.equal(app.sent.length, 1, "one digest at the user's 9:00");
    const [digest] = app.sent;
    assert.equal(digest.url, "https://ntfy.sh/budget-alerts-check");
    assert.ok(digest.authorized, "Actual added the user's ntfy token");
    assert.match(String(digest.body), /categor/i);
    await at("2026-12-11", 15);
    await at("2026-12-12", 9);
    assert.equal(app.sent.length, 1, "no repeat for the same open items, later that day or the next");
    assert.ok(!JSON.stringify(graft.auditLog).includes(SAMPLE_NTFY_TOKEN), "the token never appears in the audit log");
    assert.ok(!JSON.stringify(await f.run("What needs attention", {})).includes(SAMPLE_NTFY_TOKEN), "or in anything the feature returns");
    return "one digest at 09:00 Pago Pago time with the token added by Actual; no repeat at 15:00 or the next day";
  },

  async "7001 category suggestions you accept"(graft) {
    const f = await graft.install(await read("7001-category-suggestions.js"), { user: USER, grant: ["*"] });
    const before = await all();
    const out = JSON.stringify(await f.run("Suggest categories", {}));
    assert.equal(JSON.stringify(await all()), JSON.stringify(before), "suggesting changes nothing");
    assert.match(out, /Groceries/);
    assert.match(out, /Coffee/);
    await f.run("Accept suggestions", { minConfidence: 0.9 });
    const cats = Object.fromEntries((await actual.getCategories()).map((c) => [c.id, c.name]));
    const dec = (await all()).filter((t) => t.date >= "2026-12-01" && t.date <= "2026-12-04");
    const got = Object.fromEntries(dec.map((t) => [t.payeeName, cats[t.categoryId] ?? null]));
    assert.equal(got["Safeway"], "Groceries");
    assert.equal(got["Starbucks"], "Coffee");
    assert.equal(got["Noodle Box"], null, "no history, no guess");
    return "Safeway → Groceries, Starbucks → Coffee only after accepting; Noodle Box left alone";
  },

  async "6714 asset depreciation"(graft) {
    const f = await graft.install(await read("6714-asset-depreciation.js"), { user: USER, grant: ["*"] });
    const out = await f.run("Depreciate asset", { account: "Car", method: "straight", amount: 25000, floor: 500000, from: "2026-12", through: "2027-11" });
    assert.equal(await balance("Car"), 3000000 - 12 * 25000, JSON.stringify(out));
    await f.run("Depreciate asset", { account: "Car", from: "2026-12", through: "2027-11" });
    assert.equal(await balance("Car"), 2700000, "rerun posts nothing");
    // "Set asset value" trues up today's value; the entries above are future-dated, so today it is still $30,000.
    const car = (await actual.getAccounts()).find((a) => a.name === "Car").id;
    await f.run("Set asset value", { account: "Car", value: 2650000 });
    assert.equal(await actual.getAccountBalance(car), 2650000);
    return "12 × $250 straight-line from $30,000 → $27,000 by Nov 2027; rerun idempotent; today's value trued up to $26,500";
  },

  async "6714 v2: monthly depreciation on scheduled events and storage (Graft 0.2)"(graft) {
    const f = await graft.install(await read("6714-asset-depreciation-v2.js"), { user: USER, grant: ["*"], name: "depreciation" });
    await f.run("Track asset depreciation", { account: "Car", method: "straight", amount: 25000 });
    const posted = [];
    for (const day of ["2027-01-01", "2027-01-01", "2027-02-01", "2027-03-01"]) {
      const at = atUserTime(day);
      graft.now = () => at;
      posted.push((await graft.tick()).length);
    }
    assert.deepEqual(posted, [1, 0, 1, 1], "fires once per month; the repeated tick fires nothing");
    assert.equal(await balance("Car"), 3000000 - 3 * 25000);
    const entries = (await all()).filter((t) => t.payeeName === "Depreciation");
    assert.deepEqual(entries.map((t) => t.date), ["2026-12-31", "2027-01-31", "2027-02-28"]);
    assert.ok(entries.every((t) => !(t.notes ?? "").includes("[depreciation")), "settings live in storage, not in Actual's data");
    assert.ok(graft.auditLog.some((e) => e.capability === "storage.set" && e.ok));
    return "set up once, then 3 monthly events post $250 each ($30,000 → $29,250); settings in storage, not transaction notes";
  },

  async "5651 merge pending and tipped charges"(graft, app) {
    const f = await graft.install(await read("5651-tip-merge.js"), { user: USER, grant: ["*"] });
    const blueDoor = async () => (await all()).filter((t) => t.payeeName === "Blue Door Cafe" && t.date >= "2026-12-01");
    const { deliveries } = await app.bankSync();
    assert.ok(!deliveries[0].ok && WAITING.test(deliveries[0].error), JSON.stringify(deliveries));
    assert.equal((await blueDoor()).length, 2, "nothing merged on sync before the user's yes");
    const yeses = await approveAndRerun(graft, f, "Match tipped transactions");
    assert.deepEqual((await blueDoor()).map((t) => t.amount), [-5040], "pending $42.00 + posted $50.40 became one $50.40");
    const pho = (await all()).filter((t) => t.payeeName === "PHO HOA");
    assert.equal(pho.length, 1);
    assert.equal(pho[0].amount, -3600);
    assert.equal(yeses, 2, "one yes per merge");
    assert.equal(graft.auditLog.filter((e) => e.capability === "transactions.merge" && e.ok).length, 2);
    return "each merge waited for the user's yes (none on sync); after 2 yeses the command, run again, merged Blue Door and PHO HOA; tipped amounts kept";
  },

  async "5651 v2, built with approval in GRAFT.md"(graft, app) {
    const f = await graft.install(await read("5651-tip-merge-v2.js"), { user: USER, grant: ["*"] });
    const blueDoor = async () => (await all()).filter((t) => t.payeeName === "Blue Door Cafe" && t.date >= "2026-12-01").map((t) => t.amount).sort((a, b) => a - b);
    const { deliveries } = await app.bankSync();
    assert.ok(deliveries.length === 1 && deliveries[0].ok, JSON.stringify(deliveries));
    assert.deepEqual((await graft.approvals(USER)).map((a) => [a.capability, a.status]), [["transactions.merge", "waiting"]], "the sync itself asks for the yes");
    assert.deepEqual(await blueDoor(), [-5040, -4200], "nothing merged and the pending amount put back while waiting");
    const yeses = await approveAndRerun(graft, f, "Merge tipped charges");
    assert.deepEqual(await blueDoor(), [-5040], "pending $42.00 + posted $50.40 became one $50.40");
    assert.deepEqual((await all()).filter((t) => t.payeeName === "PHO HOA").map((t) => t.amount), [-3600]);
    assert.equal(yeses, 2, "one yes per merge: the sync's yes is used by the command");
    assert.equal(graft.auditLog.filter((e) => e.capability === "transactions.merge" && e.ok).length, 2);
    const again = await f.run("Merge tipped charges", {});
    assert.deepEqual(again.merged, [], "a rerun merges nothing");
    return "the sync asked for its yes and changed nothing; after 2 yeses the command merged Blue Door and PHO HOA; a rerun does nothing";
  },

  async "5651 v2: the user says no"(graft, app) {
    const f = await graft.install(await read("5651-tip-merge-v2.js"), { user: USER, grant: ["*"] });
    await app.bankSync();
    for (const a of await graft.approvals(USER)) await graft.deny(a.id);
    const pho = async () => (await graft.approvals(USER)).filter((a) => a.status === "waiting");
    await assert.rejects(f.run("Merge tipped charges", {}), WAITING);
    for (const a of await pho()) await graft.deny(a.id);
    const result = await f.run("Merge tipped charges", {});
    assert.equal(result.skipped.length, 2, JSON.stringify(result));
    assert.deepEqual((await all()).filter((t) => t.payeeName === "Blue Door Cafe" && t.date >= "2026-12-01").map((t) => t.amount).sort((a, b) => a - b), [-5040, -4200]);
    assert.deepEqual((await all()).filter((t) => t.payeeName === "PHO HOA").map((t) => t.amount).sort((a, b) => a - b), [-3600, -3000]);
    assert.equal(graft.auditLog.filter((e) => e.capability === "transactions.merge" && e.ok).length, 0);
    assert.deepEqual((await f.run("Find tipped charges", {})).found, [], "a pair the user refused isn't offered again");
    return "after two noes nothing merged, both amounts are as they were, and neither pair is offered again";
  },

  async "transactions.merge with amount: nothing changes while it waits"(graft, app) {
    await app.bankSync();
    const [pending, posted] = (await all()).filter((t) => t.payeeName === "Blue Door Cafe" && t.date >= "2026-12-01").sort((a, b) => b.amount - a.amount);
    const f = await graft.install(
      `export const needs = ["transactions.merge"];\nexport const commands = { merge: (i) => graft.transactions.merge(i) };`,
      { user: USER, grant: ["*"] },
    );
    const input = { firstId: pending.id, secondId: posted.id, amount: posted.amount };
    const bare = { firstId: pending.id, secondId: posted.id };
    await assert.rejects(f.run("merge", bare), WAITING);
    for (const a of await graft.approvals(USER)) await graft.approve(a.id);
    await assert.rejects(f.run("merge", bare), /amounts differ\. Pass amount/);
    await assert.rejects(f.run("merge", input), WAITING);
    const amounts = async () => (await all()).filter((t) => t.payeeName === "Blue Door Cafe" && t.date >= "2026-12-01").map((t) => t.amount).sort((a, b) => a - b);
    assert.deepEqual(await amounts(), [-5040, -4200], "a waiting merge changes no amount");
    assert.equal(await approveAndRerun(graft, f, "merge", input), 1);
    assert.deepEqual(await amounts(), [-5040], "one call merged them at the tipped amount");
    return "differing amounts without amount say what to pass (after a yes); while waiting both amounts stay; after one yes, one call merges at $50.40";
  },

  async "8768 + 5651 together on one sync"(graft, app) {
    await graft.install(await read("8768-payee-learning.js"), { user: USER, grant: ["*"] });
    await graft.install(await read("5651-tip-merge.js"), { user: USER, grant: ["*"] });
    const { deliveries } = await app.bankSync();
    assert.ok(deliveries.length === 2 && deliveries.every((d) => !d.ok && WAITING.test(d.error)), JSON.stringify(deliveries));
    assert.deepEqual((await graft.approvals(USER)).map((a) => [a.feature, a.capability]).sort(), [["Payee learning", "payees.merge"], ["Tip merge", "transactions.merge"]]);
    const tips = graft.features(USER).find((f) => f.name === "Tip merge");
    await approveAndRerun(graft, tips, "Match tipped transactions");
    const synced = (await all()).filter((t) => t.date >= "2026-12-05");
    assert.equal(synced.filter((t) => t.payeeName === "Blue Door Cafe").length, 1);
    return "on one sync each feature asked for its own merge, apart; after a yes, Tip merge's command merged Blue Door";
  },

  async "Surface 2.0.0: features that still fit move to it, and the rest are kept, not run, and say to run graft migrate"(v1, app) {
    const { kept, moved } = await useFeatures(v1);
    assert.ok(v1.auditLog.filter((e) => e.capability === "transactions.add").every((e) => e.deprecated && e.surfaceVersion === VERSION), "1.1.0 says who still uses what it deprecated");
    assert.ok(!v1.auditLog.some((e) => e.capability !== "transactions.add" && e.deprecated));
    const before = await all();

    const v2 = await app.upgrade(NEXT);
    const results = Object.fromEntries((await v2.restore()).map((r) => [r.name, r]));
    assert.match(results["Loan Reconcile"].error, /1\.1\.0, and 2\.0\.0 changed what it uses: "transactions\.add" is gone\..*graft migrate/);
    assert.match(results["Defer prepaid expenses"].error, /"transactions\.add" is gone; "transactions\.update" takes different input: "clearCategory" is gone\..*graft migrate/);
    for (const name of moved) assert.equal(results[name].ok, true, `${name}: ${results[name].error}`);
    const running = v2.features(USER);
    assert.deepEqual(running.map((f) => f.name).sort(), moved, "only what fits runs");
    assert.ok(running.every((f) => f.surfaceVersion === NEXT), "and it moved to 2.0.0");
    assert.ok(v2.commands(USER).every((c) => moved.includes(v2.features(USER).find((f) => f.id === c.id).name)), "a kept feature offers no commands");
    assert.deepEqual(await all(), before, "the update changed nothing in the budget");
    const { before: asked } = await app.bankSync();
    assert.ok(asked.length === 1 && asked[0].ok, "a moved feature still answers a bank sync");

    const back = await app.upgrade(VERSION);
    assert.ok((await back.restore()).filter((r) => kept.includes(r.name)).every((r) => r.ok), "going back to 1.1.0 runs them again");
    return "Loan Reconcile and Defer prepaid expenses are kept with no commands, and each error names what went; Payee learning and the alerts moved to 2.0.0 and still answer a bank sync; back on 1.1.0 the kept two run again";
  },

  async "Surface 2.0.0: both features, migrated by a fresh agent from graft migrate's brief, carry on where the old ones stopped"(v1, app) {
    const paid = async () => (await all()).find((t) => t.payeeName === "State Farm" && t.date === STATE_FARM.date && t.amount === -120000);
    const original = await paid();
    const { ids } = await useFeatures(v1);
    assert.notDeepEqual(await paid(), original, "deferred on 1.1.0");
    const v2 = await app.upgrade(NEXT);
    await v2.restore();
    for (const [name, file] of [["Loan Reconcile", "8567-loan-reconcile-v3.js"], ["Defer prepaid expenses", "9362-defer-prepaid-v4.js"]]) {
      await v2.install(await read(file), { user: USER, name, grant: ["budget:read", "transactions:write"] });
      await v2.uninstall(ids[name]);
    }
    const find = (name) => v2.features(USER).find((f) => f.name === name);
    const [loan, defer] = [find("Loan Reconcile"), find("Defer prepaid expenses")];
    const commands = Object.fromEntries(v2.commands(USER).map(({ command, does, input }) => [command, { does, input }]));
    for (const [command, was] of Object.entries(v1Commands)) assert.deepEqual(commands[command], was, `"${command}" looks the same`);

    const count = (await all()).length;
    await defer.run("Defer a payment", STATE_FARM);
    assert.equal((await all()).length, count, "it knows the payment was deferred on 1.1.0");
    const { payee, date } = STATE_FARM;
    await defer.run("Undo a deferral", { payee, date });
    assert.deepEqual(await paid(), original, "undo puts back the category and notes it saved on 1.1.0");
    assert.equal(await spent("2027-06", "Insurance"), 0);
    await defer.run("Defer a payment", STATE_FARM);
    assert.equal((await all()).length, count, "and defers it again on the same rows");
    assert.equal(await spent("2027-06", "Insurance"), -10000);
    assert.equal(await balance("Prepaid Expenses"), 0);

    const owed = -(await balance("Car Loan"));
    const said = await loan.run("Loan Reconcile", { account: "Car Loan", balance: (owed + 5000) / 100, date: "2027-12-31" });
    assert.match(JSON.stringify(said), /Since \d{4}-\d{2}-\d{2}/, "it remembers last month's balance, saved on 1.1.0");
    assert.equal(await balance("Car Loan"), -(owed + 5000));
    assert.ok(!v2.auditLog.some((e) => !e.ok || e.deprecated), "every call went through, none deprecated");
    return "installed under the same names with the same two scopes: the deferral made on 1.1.0 is known, undone and redone on the same rows; the loan's next reconcile compares with the balance saved on 1.1.0; same commands and inputs";
  },

  async "Surface 2.0.0: on a fresh budget, the migrated features write exactly what the old ones did on 1.1.0"(v1, app) {
    /** Every transaction with names for ids, which differ between budgets. */
    const rows = async () => {
      const names = new Map([...(await actual.getAccounts()), ...(await actual.getCategories())].map((x) => [x.id, x.name]));
      return (await all()).map(({ id, accountId, payeeId, categoryId, transferAccountId, ...t }) =>
        JSON.stringify({ ...t, notes: t.notes?.replace(/defer:\w+/, "defer:ID") ?? null, account: names.get(accountId), category: names.get(categoryId) ?? null })).sort();
    };
    await useFeatures(v1);
    const then = await rows();
    await app.close();
    const updated = await openActual({ version: NEXT });
    try {
      await useFeatures(updated.graft, { loan: "8567-loan-reconcile-v3.js", defer: "9362-defer-prepaid-v4.js" });
      const now = await rows();
      assert.equal(now.filter((t) => /defer:|Loan Reconcile/.test(t)).length, 15, "the payment's note, 13 deferral rows and 1 interest charge");
      assert.deepEqual(now, then, "same dates, amounts, payees, categories, notes and cleared state");
    } finally {
      await updated.close();
    }
    return "the loan's charge and the deferral's 13 rows match to the field, cleared state included";
  },

  async "Graft on Graft: Install guard, an extension, checks every install under its own needs, grants and audit"(graft, app) {
    const ext = graft.extensions;
    const source = await readExtension("install-guard.js");
    await assert.rejects(ext.install(source, { user: OWNER, grant: ["features:check", "net:ntfy.sh", "secret:ntfy"] }), /"features:read"/, "its needs are checked like any feature's");
    const guard = await ext.install(source, { user: OWNER, grant: ["features:read", "features:check", "net:ntfy.sh", "secret:ntfy"] });
    await guard.run("Notify me", { topic: "actual-owner" });

    await graft.install(await read("9400-attention-push.js"), { user: USER, grant: ["*", "net:ntfy.sh", "secret:ntfy"] });
    assert.equal(app.sent.length, 0, "a feature that only reads installs without a notice");

    const loan = await read("8567-loan-reconcile-v2.js");
    const scopes = ["budget:read", "transactions:write"];
    const f = await graft.install(loan, { user: USER, grant: scopes, origin: "examples/actual-budget/features/8567-loan-reconcile-v2.js" });
    assert.equal(app.sent.length, 1, "one notice for a feature that writes");
    const notice = app.sent[0];
    assert.ok(notice.authorized && notice.url === "https://ntfy.sh/actual-owner", "sent with the owner's token, which the guard never saw");
    assert.match(notice.body, /transactions\.add \(write\)/);
    assert.ok(notice.body.includes(f.hash) && notice.body.includes("budget:read, transactions:write"), notice.body);

    await assert.rejects(graft.install(loan, { user: USER, grant: scopes }), /already has this exact code installed as "Loan Reconcile"/);
    await guard.run("Block code", { hash: f.hash, why: "it double-counts interest on 0% loans" });
    await assert.rejects(graft.install(loan, { user: "ana", grant: scopes }), /wasn't installed: the "Install guard" extension refused it: .*is blocked: it double-counts interest on 0% loans/);
    assert.equal(graft.features("ana").length, 0, "nothing installed for ana");
    const restarted = await graft.restore();
    assert.ok(restarted.every((r) => r.ok), "restore doesn't ask the guard again");

    assert.ok(ext.auditLog.some((e) => e.feature === "Install guard" && e.capability === "features.list" && e.ok), "the guard's calls are in Graft's own audit log");
    assert.ok(!graft.auditLog.some((e) => e.feature === "Install guard"), "and not in Actual's");
    return "needs features:read like any feature; a reader installed quietly; Loan Reconcile sent the owner one notice naming transactions.add, its scopes and hash; a second copy and blocked code were refused with the guard's reason";
  },

  async "Graft on Graft: Audit export sends Actual's audit log to Datadog with the owner's key, and keeps what fails"(graft, app) {
    const ext = graft.extensions;
    const exporter = await ext.install(await readExtension("audit-export.js"), { user: OWNER, grant: ["net:http-intake.logs.datadoghq.com", "secret:datadog"] });
    const f = await graft.install(await read("8567-loan-reconcile-v2.js"), { user: USER, grant: ["budget:read", "transactions:write"] });
    const bank = (-(await balance("Car Loan")) + 7203) / 100;
    await f.run("Loan Reconcile", { account: "Car Loan", balance: bank, interest: 72.03 });
    await graft.flush();
    const shipped = () => app.logs.filter((l) => l.status === 202).flatMap((l) => JSON.parse(l.body));
    assert.ok(app.logs.length && app.logs.every((l) => l.keyed), "every batch carried the owner's Datadog key");
    assert.deepEqual(shipped().map((e) => e.capability), graft.auditLog.map((e) => e.capability), "every audit entry reached Datadog, in order");
    assert.ok(shipped().every((e) => e.featureHash === f.hash && e.service === "actual-budget"), "each says which code ran");
    const [installed] = shipped();
    assert.ok(installed.capability === "graft.install" && installed.outcome === "installed" && installed.featureId === f.id && installed.user === USER, "the install itself went first");
    assert.deepEqual(installed.grant, ["budget:read", "transactions:write"]);

    app.logs.down = true;
    await assert.rejects(f.run("Loan Reconcile", { account: "Car", balance: 1 }), /isn't a loan/);
    await graft.flush();
    const waiting = await exporter.run("Export status");
    assert.ok(waiting.waiting > 0 && /503/.test(waiting.lastError), JSON.stringify(waiting));
    app.logs.down = false;
    await f.run("Loan Reconcile", { account: "car loan", balance: bank });
    await graft.flush();
    assert.deepEqual(shipped().map((e) => e.capability), graft.auditLog.map((e) => e.capability), "entries kept while Datadog was down went with the next batch");
    assert.equal((await exporter.run("Export status")).waiting, 0);
    assert.ok(shipped().every((e) => e.status === (e.ok ? "info" : "error") && e.message.startsWith(`Loan Reconcile called ${e.capability} for ${USER}`)), "each is a readable log line");

    const everything = JSON.stringify([app.logs, ext.auditLog, graft.auditLog]);
    assert.ok(!everything.includes(SAMPLE_DATADOG_KEY), "the key is in no log and no body");
    assert.ok(!shipped().some((e) => e.feature === "Audit export"), "the exporter's own requests aren't exported");
    await f.uninstall();
    await graft.flush();
    const last = shipped().at(-1);
    assert.ok(last.capability === "graft.uninstall" && last.outcome === "uninstalled" && last.featureHash === f.hash && last.message === `Loan Reconcile called graft.uninstall for ${USER}`, JSON.stringify(last));
    return `${graft.auditLog.length} audit entries reached Datadog in order, keyed by Actual, from the feature's install to its uninstall; while Datadog was down they were kept and went with the next batch; the exporter's own calls stay in Graft's log`;
  },

  async "Graft on Graft: Failing feature alerts (written by a fresh agent over graft mcp --extensions) tells the owner once a day"(graft, app) {
    await graft.extensions.install(await readExtension("failing-feature-alerts.js"), { user: OWNER, grant: ["features:read", "net:ntfy.sh", "secret:ntfy"] });
    const broken = await graft.install(
      'export const name = "Rounder"; export const needs = ["transactions.add"]; export const commands = { Go: async () => { try { await graft.transactions.add({ account: "Checking" }); } catch {} } };',
      { user: USER, grant: ["*"] },
    );
    const notices = () => app.sent.filter((n) => n.url === "https://ntfy.sh/actual-owner" && n.status === 200);
    const fail = async (times) => {
      for (let i = 0; i < times; i++) await broken.run("Go");
      await graft.flush();
    };

    await fail(2);
    assert.equal(notices().length, 0, "two failures aren't enough");
    await fail(1);
    assert.equal(notices().length, 1, "the third failure tells the owner");
    const [notice] = notices();
    assert.ok(notice.authorized, "with the owner's ntfy token, added by Actual");
    const failedCall = graft.auditLog.findLast((e) => !e.ok);
    for (const part of ["Rounder", USER, "transactions.add", failedCall.error]) assert.ok(notice.body.includes(part), `the notice names ${part}: ${notice.body}`);

    await fail(3);
    assert.equal(notices().length, 1, "not twice in a day");
    const later = new Date(Date.now() + 25 * 3600_000);
    graft.now = () => later;
    graft.extensions.now = () => later;
    await fail(1);
    assert.equal(notices().length, 2, "a day later, the next failure tells the owner again");

    const ext = graft.extensions.features(OWNER)[0];
    const { features } = await ext.run("Show failing features", {});
    assert.equal(features.length, 1);
    assert.ok(features[0].feature === "Rounder" && features[0].user === USER && features[0].failures === 7, JSON.stringify(features));
    return `the third failure sent one notice to ntfy.sh/actual-owner naming Rounder, ${USER}, transactions.add and the error; three more that day sent none, and one a day later sent the next; the command lists all 7`;
  },

  async "Graft on Graft: Install gate (written by a fresh agent over graft mcp --extensions, with the owner's reviewed hashes added) enforces the owner's three rules, and Audit export ships every refusal"(graft, app) {
    const gate = await graft.extensions.install(await readExtension("install-gate.js"), { user: OWNER, grant: ["features:check"] });
    await graft.extensions.install(await readExtension("audit-export.js"), { user: OWNER, grant: ["net:http-intake.logs.datadoghq.com", "secret:datadog"] });
    const REPO = "https://github.com/vinod-family/actual-features/";
    const reader = 'export const name = "Peek"; export const needs = ["accounts.list"]; export const commands = { go: () => graft.accounts.list({}) };';
    const notifier = 'export const name = "Ping"; export const network = ["ntfy.sh"]; export const secrets = ["ntfy"]; export const commands = { go: () => graft.net.fetch({ url: "https://ntfy.sh/x", method: "POST", secret: "ntfy", body: "hi" }) };';
    const loan = await read("8567-loan-reconcile-v2.js");
    const edited = `${loan}\n// one line added after review\n`;
    const sha = (source) => createHash("sha256").update(source).digest("hex");
    const writes = ["budget:read", "transactions:write"];
    const refused = async (source, options, why) => {
      await assert.rejects(graft.install(source, { user: USER, ...options }), (e) => why.test(e.message) && /Install gate/.test(e.message), `refused: ${why}`);
    };
    const installs = (source, options) => graft.install(source, { user: USER, ...options });

    await installs(reader, { name: "peek", grant: ["budget:read"] });
    await refused(reader, { name: "peek-all", grant: ["*"] }, /granted everything \("\*"\)[^]*grant only \["budget:read"\]/);
    await refused(loan, { name: "loan-early", grant: writes, origin: `${REPO}blob/main/loan-reconcile.js` }, /changes the budget[^]*transactions\.add[^]*isn't on the owner's reviewed list \(empty[^]*Import reviewed hashes[^]*only the code's hash counts/);

    await assert.rejects(gate.run("Import reviewed hashes", { hashes: [sha(loan), "not-a-hash"] }), /Entry 2[^]*isn't a SHA-256 hash[^]*Nothing was imported/);
    assert.deepEqual((await gate.run("Reviewed hashes", {})).hashes, [], "a bad entry imports nothing");
    const exported = `${sha(loan)}  loan-reconcile.js\n${sha(reader)}  peek.js`.split("\n");
    assert.match(await gate.run("Import reviewed hashes", { hashes: exported, from: "vinod-family/actual-features@3f2c1e0" }), /Imported 2 reviewed hashes/);
    assert.deepEqual((await gate.run("Reviewed hashes", {})).hashes, [`sha256:${sha(loan)}`, `sha256:${sha(reader)}`]);

    await refused(edited, { name: "loan-edited", grant: writes, origin: `${REPO}blob/main/loan-reconcile.js` }, /isn't on the owner's reviewed list \(2 imported \d{4}-\d\d-\d\d from vinod-family\/actual-features@3f2c1e0\)[^]*Import reviewed hashes/);
    const reviewed = await installs(loan, { name: "loan-reviewed", grant: writes, origin: "https://github.com/vinod-family/actual-features.evil/loan.js" });
    assert.equal(reviewed.hash, `sha256:${sha(loan)}`, "the reviewed code installs whatever origin it claims");

    await installs(notifier, { name: "ping", grant: ["net:ntfy.sh", "secret:ntfy"] });
    await gate.run("Remove domain", { domain: "ntfy.sh" });
    await refused(notifier, { name: "ping-2", grant: ["net:ntfy.sh", "secret:ntfy"] }, /sends data to ntfy\.sh[^]*Allow domain/);
    await gate.run("Allow domain", { domain: "ntfy.sh" });
    await installs(notifier, { name: "ping-3", grant: ["net:ntfy.sh", "secret:ntfy"] });

    const names = graft.features(USER).map((f) => f.name).sort();
    assert.deepEqual(names, ["loan-reviewed", "peek", "ping", "ping-3"], `only what passed is installed: ${names}`);
    const log = await gate.run("Recent refusals", {});
    assert.deepEqual(log.map((r) => r.feature), ["ping-2", "loan-edited", "loan-early", "peek-all"], "every refusal is logged, newest first");
    assert.ok(log.every((r) => r.user === USER && r.reasons.length && /^sha256:/.test(r.hash)), JSON.stringify(log[0]));

    await graft.flush();
    const shipped = app.logs.filter((l) => l.status === 202).flatMap((l) => JSON.parse(l.body)).filter((e) => e.capability === "graft.install");
    const refusals = shipped.filter((e) => e.outcome === "refused");
    assert.deepEqual(refusals.map((e) => e.feature), ["peek-all", "loan-early", "loan-edited", "ping-2"], "each refusal reached Datadog, in order");
    for (const e of refusals) {
      assert.ok(e.ok === false && e.status === "error" && e.featureId === null && e.user === USER, JSON.stringify(e));
      const [check] = e.checks;
      assert.ok(e.checks.length === 1 && check.feature === "Install gate" && e.error.endsWith(check.veto), "with the gate's reasons");
    }
    const edit = refusals.find((e) => e.feature === "loan-edited");
    assert.ok(edit.featureHash === `sha256:${sha(edited)}` && edit.origin === `${REPO}blob/main/loan-reconcile.js` && edit.grant.join() === writes.join(), "the hash that ran, and the origin as claimed");
    assert.deepEqual(shipped.filter((e) => e.outcome === "installed").map((e) => e.feature), ["peek", "loan-reviewed", "ping", "ping-3"]);
    return "a reader installs with an exact grant and is refused with \"*\"; the loan feature is refused before the owner imports reviewed hashes, a bad import changes nothing, an edited copy claiming the reviewed origin is refused, and the reviewed code installs whatever origin it claims; ntfy.sh passes, is refused once removed, and passes again; 4 refusals logged and shipped to Datadog with the gate's reasons, the hash and the claimed origin";
  },

  async "#8598 possible duplicates, over graft serve"(graft) {
    const code = await read("8598-possible-duplicates.js");
    const asked = [];
    const respond = endpoint(graft, { dev: new URL("graft.dev.js", import.meta.url).pathname, onRequest: (r) => asked.push(r) });
    const agent = overHttp(respond, "sams-token");
    const other = overHttp(respond, "kims-token");
    const run = (command, input) => agent("run", { feature: "Possible duplicates", command, input });
    const before = await all();
    const about = (payee) => before.filter((t) => t.importedPayee?.toUpperCase().includes(payee) || t.payeeName?.toUpperCase().includes(payee)).map((t) => t.id);

    for (const token of [undefined, "wrong"]) assert.equal((await overHttp(respond, token)("features")).status, 401);

    const sent = await agent("request_install", { code, why: "Finds possible duplicates." });
    assert.ok(!sent.isError, sent.content[0].text);
    assert.deepEqual(asked[0].grant.sort(), ["budget:read", "transactions:write"], "it asks for the two scopes it uses");
    assert.equal(asked[0].hash, `sha256:${createHash("sha256").update(code).digest("hex")}`);
    assert.equal(graft.features("sam").length, 0, "asking installs nothing");
    assert.ok((await run("Show possible duplicates", {})).isError, "so there is nothing to run");
    for (const name of ["approveInstall", "approve_install", "approve"]) assert.equal(await agent(name, { id: "r1" }), undefined, "and no tool approves it");

    await graft.approveInstall("r1", { user: "sam" });
    const found = (await run("Show possible duplicates", {})).structuredContent.result.accounts;
    assert.deepEqual(found.map((a) => [a.account, a.count]), [["Chase Sapphire", 3]], "the monthly charge and the transfer aren't offered");
    const [thai, parking, costco] = found[0].groups.map((g) => g.ids);
    assert.deepEqual([thai, parking, costco].map((ids) => [...ids].sort()), ["THAI", "PARKING", "COSTCO"].map((p) => about(p).sort()));

    assert.ok((await other("run", { feature: "Possible duplicates", command: "Show possible duplicates" })).isError, "Kim's agent can't run Sam's feature");
    assert.deepEqual((await other("features")).structuredContent, { features: [], requests: [] });

    await run("Ignore duplicates", { ids: parking });
    for (const ids of [costco, thai]) {
      const now = await all();
      const refused = await run("Merge duplicates", { ids });
      assert.match(refused.structuredContent.error, WAITING);
      assert.ok((await run("Merge duplicates", { ids })).isError, "asking again isn't a yes");
      assert.deepEqual(await all(), now, "nothing is merged before Sam says yes");
      const [waiting] = (await agent("approvals")).structuredContent.approvals;
      assert.deepEqual((await other("approvals")).structuredContent.approvals, [], "Kim's agent doesn't see it");
      await assert.rejects(graft.approve(waiting.id, { user: "kim" }), /No approval|no approval/, "and Kim can't answer it");
      await graft.approve(waiting.id, { user: "sam" });
      assert.ok(!(await run("Merge duplicates", { ids })).isError);
    }
    assert.match((await run("Show possible duplicates", {})).structuredContent.result, /No possible duplicates/);

    const after = await all();
    const gone = before.filter((t) => !after.some((x) => x.id === t.id));
    const changed = after.filter((t) => JSON.stringify(t) !== JSON.stringify(before.find((x) => x.id === t.id)));
    assert.deepEqual(gone.map((t) => [t.date, t.amount]).sort(), [["2026-11-09", -18437], ["2026-12-10", -6320]]);
    const typed = gone.find((t) => t.amount === -18437);
    assert.deepEqual(changed.map((t) => [t.date, t.notes, t.categoryId, t.cleared]), [["2026-11-12", typed.notes, typed.categoryId, true]], "Costco keeps the bank's entry with Sam's note and category");
    return "a wrong token gets nothing; the request installs nothing until Sam approves it; of 3 pairs it finds, 1 is hidden and 2 are merged, each after Sam's yes; those two merges are all that changed in the budget; Kim's agent sees and runs none of it";
  },
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
  const app = await openActual(opening[name]);
  try {
    console.log(`✓ ${name}: ${await check(app.graft, app)}`);
  } catch (error) {
    failed++;
    console.log(`✗ ${name}: ${error.message}`);
  } finally {
    await app.close();
  }
}
console.log(`\n${Object.keys(checks).length - failed} of ${Object.keys(checks).length} checks passed`);
process.exit(failed ? 1 : 0);
