// Actual Budget issue #6714: "Asset depreciation / value tracking over time".
// Set up once per asset (tracking) account; on the first of every month it posts
// the depreciation for the month that just ended, either straight-line (a fixed
// amount) or declining-balance (a percentage of the current value), never going
// below an optional floor. Settings and a log of posted months live in
// graft.storage. All amounts are in cents, like the rest of Actual.

export const name = "Asset depreciation";

export const needs = ["accounts.list", "transactions.list", "transactions.add"];

const PAYEE = "Depreciation";

const key = (accountId) => `asset:${accountId}`;

function addMonths(month, n) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}

function lastDay(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

async function findAccount(nameOrId) {
  const accounts = await graft.accounts.list();
  const account = accounts.find((a) => a.id === nameOrId || a.name === nameOrId);
  if (!account) throw new Error(`No account named "${nameOrId}". Accounts: ${accounts.map((a) => a.name).join(", ")}`);
  return account;
}

async function trackedAssets() {
  const keys = await graft.storage.keys();
  const assets = [];
  for (const k of keys.filter((k) => k.startsWith("asset:"))) {
    assets.push(await graft.storage.get({ key: k }));
  }
  return assets;
}

function monthlyAmount(asset, value) {
  const raw = asset.method === "straight" ? asset.amount : Math.round((value * asset.ratePercent) / 100);
  return Math.max(0, Math.min(raw, value - asset.floor));
}

// The account's value at the end of `day`, summed from the ledger. (accounts.list
// balances are "as of today", which can lag the scheduler's clock.)
async function valueOn(accountId, day) {
  const txns = await graft.transactions.list({ from: "1900-01-01", to: day, accountId });
  return txns.reduce((sum, t) => sum + t.amount, 0);
}

// Posts every month from the one after the last posted (or the start month)
// through `upTo`. A month that already has a depreciation entry is never posted again.
async function catchUp(asset, upTo) {
  const account = (await graft.accounts.list()).find((a) => a.id === asset.accountId);
  if (!account || account.closed) return;
  const last = asset.posted.at(-1);
  for (let month = last ? addMonths(last.month, 1) : asset.startMonth; month <= upTo; month = addMonths(month, 1)) {
    const date = lastDay(month);
    const sameDay = await graft.transactions.list({ from: date, to: date, accountId: asset.accountId });
    const already = sameDay.find((t) => t.payeeName === PAYEE);
    const amount = already ? already.amount : -monthlyAmount(asset, await valueOn(asset.accountId, date));
    if (!already && amount < 0) {
      await graft.transactions.add({
        accountId: asset.accountId, date, amount, payeeName: PAYEE, cleared: true,
        notes: `${asset.method === "straight" ? "Straight-line" : "Declining-balance"} depreciation for ${month}`,
      });
    }
    asset.posted.push({ month, date, amount });
    await graft.storage.set({ key: key(asset.accountId), value: asset });
    console.log(`${asset.name} ${month}: ${already ? "already posted" : amount < 0 ? "posted" : "at floor, nothing posted"} ${amount}, value now ${await valueOn(asset.accountId, date)}`);
  }
}

export const commands = {
  // { account: "Car", method: "straight", amount: 25000, floor?: 500000 }
  // { account: "Car", method: "declining", ratePercent: 2, floor?: 500000 }
  "Track asset depreciation": async ({ account: nameOrId, method, amount, ratePercent, floor = 0 }) => {
    const account = await findAccount(nameOrId);
    if (!account.offBudget) throw new Error(`"${account.name}" is on-budget. Depreciation is for off-budget (tracking) asset accounts.`);
    if (method === "straight" && !(Number.isInteger(amount) && amount > 0)) throw new Error("Straight-line needs amount: a positive whole number of cents per month, e.g. 25000 for $250.00.");
    if (method === "declining" && !(ratePercent > 0 && ratePercent < 100)) throw new Error("Declining-balance needs ratePercent per month between 0 and 100, e.g. 2 for 2%.");
    if (method !== "straight" && method !== "declining") throw new Error('method must be "straight" or "declining".');
    const { month } = await graft.time.now();
    const asset = {
      accountId: account.id, name: account.name, method, floor,
      ...(method === "straight" ? { amount } : { ratePercent }),
      startMonth: month, posted: [],
    };
    await graft.storage.set({ key: key(account.id), value: asset });
    return { tracking: asset, firstPosting: `${lastDay(month)}, posted on ${addMonths(month, 1)}-01` };
  },

  "Stop tracking asset": async ({ account: nameOrId }) => {
    const account = await findAccount(nameOrId);
    if (!(await graft.storage.get({ key: key(account.id) }))) return { ok: false, message: `"${account.name}" is not tracked.` };
    await graft.storage.delete({ key: key(account.id) });
    return { ok: true, stopped: account.name, note: "Posted depreciation stays in the account." };
  },

  "List tracked assets": async () => {
    const { day } = await graft.time.now();
    const assets = await trackedAssets();
    for (const a of assets) a.currentValue = await valueOn(a.accountId, day);
    return assets;
  },

  // { account: "Car", value: 2600000 }: posts one adjustment today so the balance equals value.
  "True up to market value": async ({ account: nameOrId, value }) => {
    if (!Number.isInteger(value) || value < 0) throw new Error("value must be the market value in cents, e.g. 2600000 for $26,000.00.");
    const account = await findAccount(nameOrId);
    const { day } = await graft.time.now();
    const amount = value - (await valueOn(account.id, day));
    if (amount === 0) return { ok: true, message: "Already at that value." };
    await graft.transactions.add({ accountId: account.id, date: day, amount, payeeName: "Market value adjustment", notes: `True-up to market value ${value / 100}`, cleared: true });
    return { ok: true, adjustment: amount, newValue: value };
  },
};

export const on = {
  "every.month": async (payload) => {
    const justEnded = addMonths(payload?.month ?? (await graft.time.now()).month, -1);
    for (const asset of await trackedAssets()) {
      await catchUp(asset, justEnded);
    }
  },
};
