// Runs Actual headless on a fresh copy of the sample budget and opens a Graft
// surface on it. Each call gets its own throwaway data folder.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as actual from "@actual-app/api";
import { actualSurface, listTransactions } from "./surface.js";
import { seed, nextBankSync } from "./seed.js";

export const USER = "me";

const IMPORT_FIELDS = { date: "string", amount: "number", payee_name: "string", imported_payee: "string", imported_id: "string", cleared: "boolean", notes: "string" };

/**
 * Graft checks that a before hook only changed `transactions`, and that it's an array. What's in it is
 * Actual's to check, like any input: only bank-import fields, on transactions that came from this sync.
 */
function importProblem(transactions, original) {
  const ids = new Set(original.map((t) => t.imported_id));
  for (const t of transactions) {
    if (!t || typeof t !== "object" || Array.isArray(t)) return "each transaction must be an object";
    for (const [key, value] of Object.entries(t)) {
      if (!Object.hasOwn(IMPORT_FIELDS, key)) return `unknown transaction field "${key}"`;
      if (typeof value !== IMPORT_FIELDS[key]) return `"${key}" should be a ${IMPORT_FIELDS[key]}`;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t.date ?? "") || !Number.isInteger(t.amount)) return "each transaction needs a YYYY-MM-DD date and an integer amount in cents";
    if (!ids.has(t.imported_id)) return "transactions can be changed or left out, not added";
  }
  return null;
}

function hush() {
  const original = { log: console.log, info: console.info, debug: console.debug, warn: console.warn, error: console.error };
  const quiet = (fn) => (...args) => {
    const first = typeof args[0] === "string" ? args[0] : "";
    if (first.startsWith("[Breadcrumb]") || first.startsWith("Loading fresh") || first.startsWith("Syncing") || first.startsWith("cloudStorage") || first.startsWith("Performing transaction") || first.startsWith("Debug data")) return;
    fn(...args);
  };
  for (const key of Object.keys(original)) console[key] = quiet(original[key]);
  return () => Object.assign(console, original);
}

export async function openActual() {
  const restore = hush();
  const dataDir = await mkdtemp(join(tmpdir(), "graft-actual-"));
  await actual.init({ dataDir });
  await actual.runImport("Graft PoC", seed);
  const graft = actualSurface();

  /**
   * Simulate a bank sync: ask the user's features first (they may change or stop the import),
   * import, then tell them what arrived.
   */
  async function bankSync(batch = nextBankSync) {
    const account = (await actual.getAccounts()).find((a) => a.name === batch.account);
    const asked = await graft.before("transactions.import", { accountId: account.id, accountName: account.name, transactions: batch.transactions }, { user: USER });
    if (asked.vetoed) return { before: asked.deliveries, vetoed: asked.vetoed, imported: [], deliveries: [] };
    const problem = importProblem(asked.payload.transactions, batch.transactions);
    const incoming = problem ? batch.transactions : asked.payload.transactions;
    const result = await actual.importTransactions(account.id, incoming);
    const dates = batch.transactions.map((t) => t.date).sort();
    const added = new Set(result.added);
    const transactions = (await listTransactions({ accountId: account.id, from: dates[0], to: dates.at(-1) })).filter((t) => added.has(t.id));
    const deliveries = await graft.emit("transactions.imported", { accountId: account.id, accountName: account.name, transactions }, { user: USER });
    return { before: asked.deliveries, ignoredChange: problem, imported: transactions, deliveries };
  }

  async function close() {
    graft.close();
    await actual.shutdown();
    await rm(dataDir, { recursive: true, force: true });
    restore();
  }

  return { graft, bankSync, close };
}
