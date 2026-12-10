// Issue #6714: Asset depreciation / value tracking for off-budget (tracking) accounts.
// "Depreciate asset" posts one "Depreciation" entry per month, dated the month's last day,
// using declining balance (rate per month) or straight line (fixed amount per month), never
// going below a floor. Months already posted are skipped, so it is safe to rerun.
// The settings are written into each entry's notes, so after the first run every bank import
// catches up any finished months on its own ("set and forget"). Graft has no timer, so the
// catch-up only happens when an import arrives or the command is run.
// "Set asset value" trues the balance up (or down) to a market value you looked up.

export const name = "Asset depreciation";
export const needs = ["accounts.list", "transactions.list", "transactions.add"];

const TAG = "[depreciation";

function addMonths(month, k) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + k, 1)).toISOString().slice(0, 7);
}
function lastDay(month) {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Notes look like: "[depreciation 2027-01 declining 0.02 floor 0]" or "[depreciation 2027-01 straight 25000 floor 500000]"
function parseTag(notes) {
  const m = /\[depreciation (\d{4}-\d{2}) (declining|straight) ([\d.]+) floor (\d+)\]/.exec(notes || "");
  return m && { month: m[1], method: m[2], value: Number(m[3]), floor: Number(m[4]) };
}

async function findAccount(name) {
  const accounts = await graft.accounts.list();
  const account = accounts.find((a) => a.name === name);
  if (!account) throw new Error(`No account named "${name}". Accounts: ${accounts.map((a) => a.name).join(", ")}`);
  return account;
}

// Post missing months up to `through`. settings: { method, value, floor } or null to reuse the last entry's.
async function catchUp(account, settings, from, through) {
  if (!account.offBudget) throw new Error(`"${account.name}" is on-budget; depreciation belongs on an off-budget tracking account`);
  const history = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31", accountId: account.id });
  if (!history.length) throw new Error(`"${account.name}" has no transactions; add the purchase price first`);
  const tags = history.map((t) => parseTag(t.notes)).filter(Boolean);
  const done = new Set(tags.map((t) => t.month));
  const last = tags.at(-1);
  settings ??= last;
  if (!settings) return { account: account.name, posted: [], note: "no settings yet; run Depreciate asset with a method" };

  let month = from || (last ? addMonths(last.month, 1) : addMonths(history[0].date.slice(0, 7), 1));
  const posted = [];
  for (; month <= through; month = addMonths(month, 1)) {
    if (done.has(month)) continue;
    const date = lastDay(month);
    const value = history.filter((t) => t.date <= date).reduce((n, t) => n + t.amount, 0)
      + posted.filter((p) => p.date <= date).reduce((n, p) => n + p.amount, 0);
    const wanted = settings.method === "declining" ? Math.round(value * settings.value) : settings.value;
    const amount = -Math.max(0, Math.min(wanted, value - settings.floor));
    if (amount === 0) continue;
    const notes = `${TAG} ${month} ${settings.method} ${settings.value} floor ${settings.floor}]`;
    await graft.transactions.add({ accountId: account.id, date, amount, payeeName: "Depreciation", notes });
    posted.push({ date, amount, valueAfter: value + amount });
  }
  return { account: account.name, settings, posted, totalDepreciation: posted.reduce((n, p) => n + p.amount, 0) };
}

export const commands = {
  // input: { account, method?: "declining"|"straight", rate?: 0.02 (per month, declining),
  //          amount?: 25000 (cents per month, straight), floor?: cents, from?: "YYYY-MM", through?: "YYYY-MM" }
  // Without method, reuses the settings from the account's last depreciation entry.
  // through defaults to the last finished month.
  "Depreciate asset": async (input) => {
    const account = await findAccount(input.account);
    let settings = null;
    if (input.method === "declining") {
      if (!(input.rate > 0 && input.rate < 1)) throw new Error("declining needs rate between 0 and 1, e.g. 0.02 for 2% a month");
      settings = { method: "declining", value: input.rate, floor: input.floor || 0 };
    } else if (input.method === "straight") {
      if (!(Number.isInteger(input.amount) && input.amount > 0)) throw new Error("straight needs amount in cents per month, e.g. 25000");
      settings = { method: "straight", value: input.amount, floor: input.floor || 0 };
    } else if (input.method !== undefined) {
      throw new Error('method must be "declining" or "straight"');
    }
    const through = input.through || addMonths(today().slice(0, 7), -1);
    return catchUp(account, settings, input.from, through);
  },

  // input: { account, value: cents, date?: "YYYY-MM-DD" }
  "Set asset value": async (input) => {
    if (!Number.isInteger(input.value)) throw new Error("value must be the current market value in cents, e.g. 2450000");
    const account = await findAccount(input.account);
    const amount = input.value - account.balance;
    if (amount === 0) return { account: account.name, status: "already at that value" };
    await graft.transactions.add({ accountId: account.id, date: input.date || today(), amount,
      payeeName: "Market value adjustment", notes: `Trued up to ${input.value}` });
    return { account: account.name, status: "adjusted", from: account.balance, to: input.value, adjustment: amount };
  },
};

export const on = {
  // Any import is a chance to catch up finished months for assets that were set up before.
  "transactions.imported": async () => {
    const through = addMonths(today().slice(0, 7), -1);
    const results = [];
    for (const account of (await graft.accounts.list()).filter((a) => a.offBudget && !a.closed)) {
      try {
        const r = await catchUp(account, null, undefined, through);
        if (r.posted.length) results.push(r);
      } catch (e) {
        console.log(`Skipped ${account.name}: ${e.message}`);
      }
    }
    console.log("Depreciation catch-up:", JSON.stringify(results));
    return results;
  },
};
