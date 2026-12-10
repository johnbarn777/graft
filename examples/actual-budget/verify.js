// Independent check of the agent-built features. Each check starts from a fresh
// copy of the sample budget, runs the feature, then reads the budget directly
// through the host (not through the feature) to confirm what really changed.
//
//   node verify.js
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import * as actual from "@actual-app/api";
import { openActual, USER } from "./host.js";
import { listTransactions } from "./surface.js";

const read = (f) => readFile(new URL(`features/${f}`, import.meta.url), "utf8");
const all = () => listTransactions({ from: "2026-01-01", to: "2027-12-31" });
// Actual's balance excludes future-dated entries unless given a cutoff, so check as of the end of 2027.
const balance = async (name) => actual.getAccountBalance((await actual.getAccounts()).find((a) => a.name === name).id, new Date("2028-01-01"));
const spent = async (month, category) => (await actual.getBudgetMonth(month)).categoryGroups.flatMap((g) => g.categories).find((c) => c.name === category).spent;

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

  async "8768 learn payees from imported names"(graft, app) {
    await graft.install(await read("8768-payee-learning.js"), { user: USER, grant: ["*"] });
    const { deliveries } = await app.bankSync();
    assert.ok(deliveries.every((d) => d.ok), JSON.stringify(deliveries));
    const synced = (await all()).filter((t) => t.date >= "2026-12-06");
    const byRaw = Object.fromEntries(synced.map((t) => [t.importedPayee, t.payeeName]));
    assert.equal(byRaw["STARBUCKS 09876"], "Starbucks");
    assert.equal(byRaw["SAFEWAY #455"], "Safeway");
    assert.equal(byRaw["SPOTIFY P1A2B3"], "Spotify");
    const names = (await actual.getPayees()).map((p) => p.name);
    assert.ok(!names.includes("Starbucks 09876") && !names.includes("Safeway #455"), "variant payees cleaned up");
    return "3 new bank-text variants landed on their existing payees; no duplicate payees left";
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
    for (const day of [[2027, 0, 1], [2027, 0, 1], [2027, 1, 1], [2027, 2, 1]]) {
      const at = new Date(...day, 9);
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
    await app.bankSync();
    const blue = (await all()).filter((t) => t.payeeName === "Blue Door Cafe" && t.date >= "2026-12-01");
    assert.deepEqual(blue.map((t) => t.amount), [-5040], "pending $42.00 + posted $50.40 became one $50.40");
    await f.run("Match tipped transactions", {});
    const pho = (await all()).filter((t) => t.payeeName === "PHO HOA");
    assert.equal(pho.length, 1);
    assert.equal(pho[0].amount, -3600);
    return "Blue Door merged on sync; PHO HOA pair merged on command; tipped amounts kept";
  },

  async "8768 + 5651 together on one sync"(graft, app) {
    await graft.install(await read("8768-payee-learning.js"), { user: USER, grant: ["*"] });
    await graft.install(await read("5651-tip-merge.js"), { user: USER, grant: ["*"] });
    const { deliveries } = await app.bankSync();
    assert.ok(deliveries.every((d) => d.ok), JSON.stringify(deliveries));
    const synced = (await all()).filter((t) => t.date >= "2026-12-05");
    assert.equal(synced.filter((t) => t.payeeName === "Blue Door Cafe").length, 1);
    assert.equal(synced.find((t) => t.importedPayee === "STARBUCKS 09876")?.payeeName, "Starbucks");
    return "both features handled the same import without stepping on each other";
  },
};

let failed = 0;
for (const [name, check] of Object.entries(checks)) {
  const app = await openActual();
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
