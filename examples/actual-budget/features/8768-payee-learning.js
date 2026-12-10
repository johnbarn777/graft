// Issue #8768: Learn payees from earlier imported_payee -> payee mappings.
// On every bank import, each transaction's raw bank text is looked up in your history
// (exactly, then normalized: case, punctuation and store-number tokens removed).
// If you previously used one payee for that text, the transaction is moved to it, and a
// payee that this import just created for a variant (e.g. "Starbucks 09876") is merged away.
// "Show learned payee mappings" lists what it has learned.

export const name = "Payee learning";
export const needs = ["transactions.list", "transactions.update", "payees.merge"];

const HISTORY_DAYS = 365;

// "STARBUCKS #1234" and "Starbucks 04567" both become "STARBUCKS".
function normalize(text) {
  return (text || "")
    .toUpperCase()
    .replace(/['’]/g, "")
    .replace(/[^A-Z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !/\d/.test(word))
    .join(" ");
}

function shiftDay(day, days) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Most-used payee per key: { key: { payeeId, payeeName, uses, of } }
function learn(history, keyOf) {
  const votes = {};
  for (const t of history) {
    if (!t.importedPayee || !t.payeeId) continue;
    const key = keyOf(t.importedPayee);
    if (!key) continue;
    votes[key] ??= {};
    votes[key][t.payeeId] ??= { payeeId: t.payeeId, payeeName: t.payeeName, uses: 0 };
    votes[key][t.payeeId].uses++;
  }
  const best = {};
  for (const [key, byPayee] of Object.entries(votes)) {
    const options = Object.values(byPayee).sort((a, b) => b.uses - a.uses);
    const of = options.reduce((n, o) => n + o.uses, 0);
    // Only trust a clear majority.
    if (options[0].uses * 2 > of) best[key] = { ...options[0], of };
  }
  return best;
}

async function loadHistory(to, excludeIds = new Set()) {
  const all = await graft.transactions.list({ from: shiftDay(to, -HISTORY_DAYS), to });
  return all.filter((t) => !excludeIds.has(t.id));
}

export const on = {
  "transactions.imported": async ({ transactions }) => {
    if (!transactions.length) return { changed: 0 };
    const importedIds = new Set(transactions.map((t) => t.id));
    const lastDay = transactions.map((t) => t.date).sort().at(-1);
    const history = await loadHistory(lastDay, importedIds);
    const exact = learn(history, (s) => s.trim().toUpperCase());
    const fuzzy = learn(history, normalize);
    const usedBefore = new Set(history.map((t) => t.payeeId));

    const merges = {}; // targetId -> Set of variant payee ids
    const changes = [];
    for (const t of transactions) {
      const match = exact[(t.importedPayee || "").trim().toUpperCase()] || fuzzy[normalize(t.importedPayee)];
      if (!match || match.payeeId === t.payeeId) continue;
      if (t.payeeId && !usedBefore.has(t.payeeId)) {
        // A payee made by this import for a variant: merge it (moves its transactions too).
        (merges[match.payeeId] ??= new Set()).add(t.payeeId);
      } else {
        await graft.transactions.update({ id: t.id, payeeId: match.payeeId });
      }
      changes.push({ date: t.date, amount: t.amount, bankText: t.importedPayee, from: t.payeeName, to: match.payeeName });
    }
    for (const [targetId, ids] of Object.entries(merges)) {
      await graft.payees.merge({ targetId, mergeIds: [...ids] });
    }
    console.log(`Payee learning: reassigned ${changes.length} transaction(s)`, JSON.stringify(changes));
    return { changed: changes.length, changes };
  },
};

export const commands = {
  "Show learned payee mappings": async () => {
    const today = new Date();
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const fuzzy = learn(await loadHistory(day), normalize);
    return Object.entries(fuzzy)
      .map(([bankText, m]) => ({ bankText, payee: m.payeeName, confidence: `${m.uses}/${m.of}` }))
      .sort((a, b) => a.bankText.localeCompare(b.bankText));
  },
};
