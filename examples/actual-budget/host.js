// Runs Actual headless on a fresh copy of the sample budget and opens a Graft
// surface on it. Each call gets its own throwaway data folder.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as actual from "@actual-app/api";
import { actualSurface, listTransactions } from "./surface.js";
import { seed, nextBankSync } from "./seed.js";

export const USER = "me";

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

  /** Simulate a bank sync: import new transactions, then tell the user's features. */
  async function bankSync(batch = nextBankSync) {
    const account = (await actual.getAccounts()).find((a) => a.name === batch.account);
    const result = await actual.importTransactions(account.id, batch.transactions);
    const dates = batch.transactions.map((t) => t.date).sort();
    const added = new Set(result.added);
    const transactions = (await listTransactions({ accountId: account.id, from: dates[0], to: dates.at(-1) })).filter((t) => added.has(t.id));
    const deliveries = await graft.emit("transactions.imported", { accountId: account.id, accountName: account.name, transactions }, { user: USER });
    return { imported: transactions, deliveries };
  }

  async function close() {
    graft.close();
    await actual.shutdown();
    await rm(dataDir, { recursive: true, force: true });
    restore();
  }

  return { graft, bankSync, close };
}
