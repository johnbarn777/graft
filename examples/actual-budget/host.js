// Runs Actual headless on a fresh copy of the sample budget and opens a Graft
// surface on it. Each call gets its own throwaway data folder.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as actual from "@actual-app/api";
import { actualSurface, listTransactions, OWNER } from "./surface.js";
import { seed, nextBankSync } from "./seed.js";

export const USER = "me";

/**
 * The sample user's time zone, as Actual's user settings would hold it. Samoa (UTC−11) is behind every
 * server: Actual computes balances from the server's own clock and leaves out future-dated entries, so a
 * user ahead of the server would see "today's" entries missing. That's Actual's to fix, not Graft's.
 */
export const USER_ZONE = "Pacific/Pago_Pago";

/** A sample ntfy token, stored for the sample user. Features never see it; dev mode checks it's sent. */
export const SAMPLE_NTFY_TOKEN = "tk_sampletokenforgraftdevmode00";

/** A sample Datadog API key, stored for the owner on Graft's own surface. The audit exporter never sees it. */
export const SAMPLE_DATADOG_KEY = "dd0123456789abcdef0123456789abcd";

/** The instant it is `hour`:00 on `day` ("YYYY-MM-DD") in the sample user's time zone. */
export function atUserTime(day, hour = 9) {
  const [y, m, d] = day.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d, hour);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: USER_ZONE, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(guess)).map((p) => [p.type, p.value]),
  );
  const shown = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  return new Date(guess - (shown - guess));
}

/** A stand-in for ntfy.sh: it records what was sent and answers like ntfy does. Public topics take anonymous posts. */
function fakeNtfy(sent) {
  return async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const topic = new URL(url).pathname.slice(1);
    const authorized = headers.authorization === `Bearer ${SAMPLE_NTFY_TOKEN}`;
    const entry = { url, method: init.method ?? "GET", headers, body: init.body ?? null, authorized, status: 200 };
    sent.push(entry);
    const answer = (status, body) => ((entry.status = status), Response.json(body, { status }));
    if (sent.down) return (entry.outage = true), answer(503, { code: 50301, http: 503, error: "service unavailable" });
    if (headers.authorization && !authorized) return answer(401, { code: 40101, http: 401, error: "unauthorized" });
    if (!/^[\w-]{1,64}$/.test(topic) || entry.method !== "POST") return answer(400, { code: 40001, http: 400, error: "invalid request" });
    return Response.json({ id: `n${sent.length}`, time: Math.floor(Date.now() / 1000), event: "message", topic, message: String(init.body ?? "") });
  };
}

/** A stand-in for Datadog's log intake: it records each batch and answers like Datadog does. `down` makes it refuse. */
function fakeDatadog(logs) {
  return async (url, init = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const entry = { url, keyed: headers["dd-api-key"] === SAMPLE_DATADOG_KEY, body: init.body ?? null, status: 202 };
    logs.push(entry);
    const answer = (status, body) => ((entry.status = status), Response.json(body, { status }));
    if (logs.down) return answer(503, { errors: [{ status: "503", title: "Service Unavailable" }] });
    if (!entry.keyed) return answer(403, { errors: [{ status: "403", title: "Forbidden" }] });
    if (new URL(url).pathname !== "/api/v2/logs" || init.method !== "POST") return answer(404, { errors: [{ status: "404", title: "Not Found" }] });
    return answer(202, {});
  };
}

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

/** What before hooks changed in a bank import, by imported_id, for dev mode to show. */
function importChanges(original, incoming) {
  const byId = new Map(incoming.map((t) => [t.imported_id, t]));
  return original.flatMap((t) => {
    const now = byId.get(t.imported_id);
    if (!now) return [{ imported_id: t.imported_id, skipped: true }];
    const fields = Object.fromEntries(Object.keys({ ...t, ...now }).filter((k) => t[k] !== now[k]).map((k) => [k, { from: t[k] ?? null, to: now[k] ?? null }]));
    return Object.keys(fields).length ? [{ imported_id: t.imported_id, ...fields }] : [];
  });
}

function hush() {
  const original = { log: console.log, info: console.info, debug: console.debug, warn: console.warn, error: console.error };
  const quiet = (fn) => (...args) => {
    const first = typeof args[0] === "string" ? args[0] : "";
    if (first.startsWith("[Breadcrumb]") || first.startsWith("Loading fresh") || first.startsWith("Syncing") || first.startsWith("cloudStorage") || first.startsWith("Performing transaction") || first.startsWith("Debug data") || first.startsWith("Loaded spreadsheet")) return;
    fn(...args);
  };
  for (const key of Object.keys(original)) console[key] = quiet(original[key]);
  return () => Object.assign(console, original);
}

/**
 * Opens Actual on a fresh sample budget, with the surface at release `version`. For graft serve, `budget` is a folder
 * that keeps a budget between runs (filled by `fill` the first time), `store` keeps its installs, and `authenticate`
 * says whose request it is.
 */
export async function openActual({ version, budget, fill = seed, store = new Map(), authenticate } = {}) {
  const restore = hush();
  const dataDir = budget ?? (await mkdtemp(join(tmpdir(), "graft-actual-")));
  if (budget) await mkdir(budget, { recursive: true });
  await actual.init({ dataDir });
  const [saved] = budget ? await actual.getBudgets() : [];
  if (saved) await actual.loadBudget(saved.id);
  else await actual.runImport(budget ? "My Finances" : "Graft PoC", fill);
  const sent = [];
  const logs = [];
  const ntfy = fakeNtfy(sent);
  const datadog = fakeDatadog(logs);
  const fetch = (url, init) => (new URL(url).hostname === "http-intake.logs.datadoghq.com" ? datadog : ntfy)(url, init);
  const open = async (version) => {
    const opened = actualSurface({ timeZone: (user) => (user === USER ? USER_ZONE : undefined), fetch, store, version, authenticate });
    await opened.setSecret(USER, "ntfy", SAMPLE_NTFY_TOKEN);
    await opened.extensions.setSecret(OWNER, "ntfy", SAMPLE_NTFY_TOKEN);
    await opened.extensions.setSecret(OWNER, "datadog", SAMPLE_DATADOG_KEY);
    return opened;
  };
  let graft = await open(version);

  /** Restart Actual with its surface at another release: the same budget, installs and storage. Returns the new surface. */
  async function upgrade(to) {
    await graft.flush();
    graft.close();
    return (graft = await open(to));
  }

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
    const changes = problem ? [] : importChanges(batch.transactions, incoming);
    const result = await actual.importTransactions(account.id, incoming);
    const dates = batch.transactions.map((t) => t.date).sort();
    const added = new Set(result.added);
    const transactions = (await listTransactions({ accountId: account.id, from: dates[0], to: dates.at(-1) })).filter((t) => added.has(t.id));
    const deliveries = await graft.emit("transactions.imported", { accountId: account.id, accountName: account.name, transactions }, { user: USER });
    return { before: asked.deliveries, changes, ignoredChange: problem, imported: transactions, deliveries };
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await graft.flush();
    graft.close();
    await actual.shutdown();
    if (!budget) await rm(dataDir, { recursive: true, force: true });
    restore();
  }

  return { graft, upgrade, bankSync, close, sent, logs };
}
