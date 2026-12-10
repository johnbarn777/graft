// Issue #5651: Merge a pre-tip pending transaction with its posted (tipped) version.
// When a bank import brings a cleared transaction, look in the same account for an uncleared
// one from the same payee, up to 5 days earlier, whose amount is the same or up to 35% smaller
// (the tip). Merge the two, and keep the category and notes the user gave the pending one.
// "Match tipped transactions" does the same for transactions already in the budget
// (dryRun: true only lists the pairs).

export const name = "Tip merge";
export const needs = ["transactions.list", "transactions.merge", "transactions.update"];

const MAX_DAYS = 5;
const MAX_TIP = 0.35;

function shiftDay(day, days) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function normalize(text) {
  return (text || "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").split(" ").filter((w) => w && !/\d/.test(w)).join(" ");
}

function samePayee(a, b) {
  return (a.payeeId && a.payeeId === b.payeeId) || (a.importedPayee && normalize(a.importedPayee) === normalize(b.importedPayee));
}

// Is `posted` the tipped version of `pending`?
function isTipped(pending, posted) {
  if (pending.accountId !== posted.accountId || pending.cleared || !posted.cleared) return false;
  if (pending.amount >= 0 || posted.amount >= 0) return false; // only spending gets tipped
  if (posted.date < pending.date || posted.date > shiftDay(pending.date, MAX_DAYS)) return false;
  const before = -pending.amount;
  const after = -posted.amount;
  return after >= before && after <= Math.round(before * (1 + MAX_TIP)) && samePayee(pending, posted);
}

// Pair each posted transaction with the closest pending one; each pending is used once.
function findPairs(pendings, posteds) {
  const used = new Set();
  const pairs = [];
  for (const posted of posteds) {
    const candidates = pendings
      .filter((p) => !used.has(p.id) && isTipped(p, posted))
      .sort((a, b) => b.date.localeCompare(a.date) || a.amount - b.amount); // latest, then smallest tip
    if (!candidates.length) continue;
    used.add(candidates[0].id);
    pairs.push({ pending: candidates[0], posted });
  }
  return pairs;
}

async function mergePairs(pairs) {
  const results = [];
  for (const { pending, posted } of pairs) {
    // merge only accepts equal amounts, so first raise the pending one to the tipped total.
    await graft.transactions.update({ id: pending.id, amount: posted.amount });
    const { keptId } = await graft.transactions.merge({ firstId: pending.id, secondId: posted.id });
    // Keep what the user already entered on the pending one if the kept one lacks it.
    const kept = (await graft.transactions.list({ from: pending.date, to: posted.date, accountId: posted.accountId }))
      .find((t) => t.id === keptId);
    const fix = {};
    if (kept && !kept.categoryId && pending.categoryId) fix.categoryId = pending.categoryId;
    if (kept && !kept.notes && pending.notes) fix.notes = pending.notes;
    if (Object.keys(fix).length) await graft.transactions.update({ id: keptId, ...fix });
    results.push({
      payee: posted.payeeName, pending: { date: pending.date, amount: pending.amount },
      posted: { date: posted.date, amount: posted.amount }, tip: pending.amount - posted.amount,
      keptId, copied: Object.keys(fix),
    });
  }
  return results;
}

export const on = {
  "transactions.imported": async ({ transactions }) => {
    const posteds = transactions.filter((t) => t.cleared && t.amount < 0);
    if (!posteds.length) return { merged: [] };
    const dates = posteds.map((t) => t.date).sort();
    const ids = new Set(transactions.map((t) => t.id));
    const nearby = await graft.transactions.list({
      from: shiftDay(dates[0], -MAX_DAYS), to: dates.at(-1), accountId: transactions[0].accountId,
    });
    const pendings = nearby.filter((t) => !t.cleared && !ids.has(t.id));
    const merged = await mergePairs(findPairs(pendings, posteds));
    console.log(`Tip merge: merged ${merged.length} pair(s)`, JSON.stringify(merged));
    return { merged };
  },
};

export const commands = {
  // input: { from?: "YYYY-MM-DD", to?: "YYYY-MM-DD" (default: last 60 days), dryRun?: boolean }
  "Match tipped transactions": async (input) => {
    const to = input.to || today();
    const from = input.from || shiftDay(to, -60);
    const all = await graft.transactions.list({ from, to: shiftDay(to, MAX_DAYS) });
    const pairs = findPairs(all.filter((t) => !t.cleared && t.date <= to), all.filter((t) => t.cleared));
    if (input.dryRun) {
      return { dryRun: true, pairs: pairs.map(({ pending, posted }) => ({ payee: posted.payeeName,
        pending: [pending.date, pending.amount], posted: [posted.date, posted.amount] })) };
    }
    return { merged: await mergePairs(pairs) };
  },
};
