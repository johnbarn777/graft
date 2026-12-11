// Tipped charges (Actual Budget issue #5651).
//
// At a restaurant the card is run before the tip is added, so the bank first
// sends a pending charge (say $42.00) and days later a cleared one with the tip
// ($50.40). Actual sees two amounts and keeps both. This feature finds such pairs
// (same account, same payee, the cleared one dated up to 10 days after the
// pending one and larger by at most 30%) and merges them into one cleared
// transaction with the final amount. The pending charge's category and notes
// carry over, so a charge you categorized while it was pending stays categorized.
//
// Merging needs your yes each time. After a bank sync the feature asks Actual for
// it on every pair it found; approve them, then run "Merge tipped charges" to
// finish. You can also run it any time: it finds the pairs itself.

export const name = "Tipped charges";

export const needs = ["transactions.list", "transactions.update", "transactions.merge", "categories.list"];

const DEFAULT_MAX_TIP_PERCENT = 30;
const DAYS_TO_POST = { earliest: -3, latest: 10 };
const LOOK_BACK_DAYS = 60;
const DECLINED_KEY = "declined";

const money = (cents) => {
  const abs = Math.abs(cents);
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${cents < 0 ? "-" : ""}$${dollars}.${String(abs % 100).padStart(2, "0")}`;
};

const dayNumber = (day) => Math.round(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10)) / 86400000);
const shiftDay = (day, days) => new Date((dayNumber(day) + days) * 86400000).toISOString().slice(0, 10);
const norm = (text) => (text || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

const samePayee = (a, b) =>
  (a.payeeId && a.payeeId === b.payeeId) ||
  (norm(a.importedPayee) && norm(a.importedPayee) === norm(b.importedPayee)) ||
  (norm(a.payeeName) && norm(a.payeeName) === norm(b.payeeName));

const pairKey = ({ pending, posted }) => `${pending.id}>${posted.id}`;

const describe = ({ pending, posted }) => {
  const tip = pending.amount - posted.amount;
  const percent = Math.round((tip / -pending.amount) * 1000) / 10;
  const payee = posted.payeeName || posted.importedPayee || "Unknown payee";
  return `${payee}: pending ${money(pending.amount)} on ${pending.date} + tip ${money(tip).replace("-", "")} (${percent}%) = cleared ${money(posted.amount)} on ${posted.date}`;
};

const byHand = (pair) => `${describe(pair)}: more than one charge fits, so merge this one by hand`;

// Pair each pending charge with the one cleared charge that is its tipped version.
// When two pairings fit equally well, neither is made: the user decides.
function findPairs(transactions, { maxTipPercent, declined, postedIds }) {
  const spending = transactions.filter((t) => t.amount < 0 && !t.transferAccountId);
  const pendings = spending.filter((t) => !t.cleared);
  const posteds = spending.filter((t) => t.cleared && (!postedIds || postedIds.has(t.id)));
  const candidates = [];
  for (const pending of pendings) {
    for (const posted of posteds) {
      if (posted.accountId !== pending.accountId || !samePayee(pending, posted)) continue;
      const gap = dayNumber(posted.date) - dayNumber(pending.date);
      const tip = pending.amount - posted.amount;
      if (gap < DAYS_TO_POST.earliest || gap > DAYS_TO_POST.latest) continue;
      if (tip <= 0 || tip > (-pending.amount * maxTipPercent) / 100) continue;
      const pair = { pending, posted, gap: Math.abs(gap), tip };
      if (!declined.includes(pairKey(pair))) candidates.push(pair);
    }
  }
  candidates.sort((a, b) => a.gap - b.gap || a.tip - b.tip || (a.pending.date < b.pending.date ? -1 : 1));
  const used = new Set();
  const pairs = [];
  const ambiguous = [];
  for (const c of candidates) {
    if (used.has(c.pending.id) || used.has(c.posted.id)) continue;
    const rivals = candidates.filter(
      (o) => o !== c && o.gap === c.gap && o.tip === c.tip &&
        (o.pending.id === c.pending.id || o.posted.id === c.posted.id) &&
        !used.has(o.pending.id) && !used.has(o.posted.id),
    );
    for (const p of [c, ...rivals]) used.add(p.pending.id).add(p.posted.id);
    (rivals.length ? ambiguous : pairs).push(c);
  }
  return { pairs, ambiguous };
}

async function look(maxTipPercent, postedIds) {
  const { day } = await graft.time.now();
  const transactions = await graft.transactions.list({ from: shiftDay(day, -LOOK_BACK_DAYS), to: shiftDay(day, DAYS_TO_POST.latest) });
  const declined = (await graft.storage.get({ key: DECLINED_KEY })) || [];
  return { ...findPairs(transactions, { maxTipPercent, declined, postedIds }), declined };
}

const checkPercent = (maxTipPercent = DEFAULT_MAX_TIP_PERCENT) => {
  if (!(maxTipPercent > 0 && maxTipPercent <= 100)) {
    throw new Error(`maxTipPercent must be above 0 and at most 100 (you gave ${maxTipPercent}). Leave it out to use ${DEFAULT_MAX_TIP_PERCENT}.`);
  }
  return maxTipPercent;
};

const isWaiting = (e) => /waiting for approval/i.test(String(e && e.message));
const isNo = (e) => /approv|declin|said no|refus/i.test(String(e && e.message)) && !isWaiting(e);

// Merge one pair. transactions.merge needs equal amounts, so the pending charge
// takes the tipped amount first; if the merge doesn't happen, it gets its own back.
// Returns the kept transaction, "declined", or throws (waiting for approval, or a failure).
async function mergePair(pair, declined) {
  const { pending, posted } = pair;
  await graft.transactions.update({ id: pending.id, amount: posted.amount });
  let keptId;
  try {
    ({ keptId } = await graft.transactions.merge({ firstId: pending.id, secondId: posted.id }));
  } catch (e) {
    await graft.transactions.update({ id: pending.id, amount: pending.amount });
    if (!isNo(e)) throw e;
    declined.push(pairKey(pair));
    await graft.storage.set({ key: DECLINED_KEY, value: declined });
    return "declined";
  }
  const range = { from: shiftDay(pending.date, -LOOK_BACK_DAYS), to: shiftDay(posted.date, LOOK_BACK_DAYS), accountId: posted.accountId };
  let kept = (await graft.transactions.list(range)).find((t) => t.id === keptId);
  const keep = {};
  if (kept && !kept.categoryId && pending.categoryId) keep.categoryId = pending.categoryId;
  if (kept && !kept.notes && pending.notes) keep.notes = pending.notes;
  if (Object.keys(keep).length) {
    await graft.transactions.update({ id: keptId, ...keep });
    kept = { ...kept, ...keep };
  }
  return kept || { id: keptId };
}

export const commands = {
  "Find tipped charges": {
    does: "List pending card charges whose cleared version came back larger because of a tip. Changes nothing.",
    input: { maxTipPercent: "number?" },
    run: async ({ maxTipPercent } = {}) => {
      const percent = checkPercent(maxTipPercent);
      const { pairs, ambiguous } = await look(percent);
      const how = maxTipPercent === undefined ? "" : ` with maxTipPercent ${percent}`;
      return {
        found: pairs.map(describe),
        ambiguous: ambiguous.map(byHand),
        next: pairs.length
          ? `Run "Merge tipped charges"${how} to merge ${pairs.length === 1 ? "it" : `these ${pairs.length}`}. Actual asks for your yes on each.`
          : `Nothing to merge. If a pair is missing, its tip may be over ${percent}%: run this again with a larger maxTipPercent.`,
      };
    },
  },

  "Merge tipped charges": {
    does: "Merge each pending card charge into its cleared, tipped version, keeping the pending one's category and notes. Asks for your yes on each.",
    input: { maxTipPercent: "number?" },
    run: async ({ maxTipPercent } = {}) => {
      const percent = checkPercent(maxTipPercent);
      const { pairs, ambiguous, declined } = await look(percent);
      const categories = pairs.length ? await graft.categories.list() : [];
      const merged = [];
      const skipped = [];
      for (const pair of pairs) {
        console.log(`Merging ${describe(pair)}`);
        // Waiting for the user's yes: this throws, and the command stops here.
        // Once they approve, running it again picks up where it left off.
        const kept = await mergePair(pair, declined);
        if (kept === "declined") {
          skipped.push(`${describe(pair)}: you said no, so both stay as they are and this pair won't be offered again`);
          continue;
        }
        const category = categories.find((c) => c.id === kept.categoryId);
        const shape = kept.date
          ? `${money(kept.amount)} on ${kept.date}, ${kept.cleared ? "cleared" : "not cleared"}, ${category ? `in ${category.name}` : "no category"}${kept.notes ? `, notes "${kept.notes}"` : ""}`
          : "merged";
        merged.push(`${describe(pair)}. Now one transaction: ${shape}`);
      }
      return {
        merged,
        skipped,
        ambiguous: ambiguous.map(byHand),
        next: merged.length || skipped.length
          ? "Done."
          : `Nothing to merge. If a pair is missing, its tip may be over ${percent}%: run this again with a larger maxTipPercent.`,
      };
    },
  },
};

export const on = {
  // After a bank sync, try to merge each new pair. Each merge waits for the
  // user's yes, so this asks for all of them now; "Merge tipped charges" then
  // finishes them without asking a second time.
  "transactions.imported": async ({ accountName, transactions }) => {
    const { pairs, ambiguous, declined } = await look(DEFAULT_MAX_TIP_PERCENT, new Set(transactions.map((t) => t.id)));
    let waiting = 0;
    let merged = 0;
    for (const pair of pairs) {
      console.log(`${accountName}: found ${describe(pair)}`);
      try {
        if ((await mergePair(pair, declined)) !== "declined") merged += 1;
      } catch (e) {
        if (!isWaiting(e)) throw e;
        waiting += 1;
      }
    }
    for (const pair of ambiguous) console.log(`${accountName}: ${byHand(pair)}`);
    const notes = [];
    if (merged) notes.push(`Merged ${merged} tipped charge(s) in ${accountName}.`);
    if (waiting) notes.push(`${waiting} tipped charge(s) in ${accountName} wait for your yes: approve them, then run "Merge tipped charges".`);
    if (ambiguous.length) notes.push(`${ambiguous.length} fit more than one charge: run "Find tipped charges" to see them, and merge them by hand.`);
    return notes.length ? notes.join(" ") : null;
  },
};
