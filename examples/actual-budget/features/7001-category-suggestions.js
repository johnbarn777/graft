// Issue #7001: Category suggestions you accept, instead of rules that apply silently.
// "Suggest categories" looks at uncategorized transactions and proposes the category you
// most often used for the same payee (or the same bank text), with a confidence.
// Nothing changes until you run "Accept suggestions" with the ids you approve, or with a
// minimum confidence. Already-categorized transactions are never touched, so reruns are safe.

export const name = "Category suggestions";
export const needs = ["accounts.list", "categories.list", "transactions.list", "transactions.update"];

const LOOKBACK_DAYS = 365;

function day(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return day(d);
}

// "STARBUCKS #1234" and "STARBUCKS 09876" both become "STARBUCKS".
function normalize(text) {
  return (text || "").toUpperCase().replace(/['’]/g, "").replace(/[^A-Z0-9]+/g, " ")
    .split(" ").filter((w) => w && !/\d/.test(w)).join(" ");
}

function tally(map, key, categoryId) {
  if (!key) return;
  map[key] ??= {};
  map[key][categoryId] = (map[key][categoryId] || 0) + 1;
}

function pick(votes) {
  if (!votes) return null;
  const ranked = Object.entries(votes).sort((a, b) => b[1] - a[1]);
  const total = ranked.reduce((n, [, c]) => n + c, 0);
  return { categoryId: ranked[0][0], uses: ranked[0][1], total, confidence: Math.round((ranked[0][1] / total) * 100) / 100,
    alternatives: ranked.slice(1).map(([id]) => id) };
}

async function suggest(input = {}) {
  const from = input.from || daysAgo(90);
  const to = input.to || day(new Date());
  const [accounts, categories, all] = await Promise.all([
    graft.accounts.list(),
    graft.categories.list(),
    graft.transactions.list({ from: daysAgo(LOOKBACK_DAYS), to }),
  ]);
  const account = Object.fromEntries(accounts.map((a) => [a.id, a]));
  const catName = Object.fromEntries(categories.map((c) => [c.id, c.name]));
  const accountNames = new Set(accounts.map((a) => a.name));

  const byPayee = {};
  const byText = {};
  for (const t of all) {
    if (!t.categoryId) continue;
    tally(byPayee, t.payeeId, t.categoryId);
    tally(byText, normalize(t.importedPayee), t.categoryId);
  }

  const suggestions = [];
  const noSuggestion = [];
  for (const t of all) {
    if (t.categoryId || t.date < from || t.date > to) continue;
    if (account[t.accountId]?.offBudget) continue; // tracking accounts take no category
    if (!t.importedPayee && accountNames.has(t.payeeName)) continue; // looks like a transfer
    const best = pick(byPayee[t.payeeId]) ? { ...pick(byPayee[t.payeeId]), basis: "payee" }
      : pick(byText[normalize(t.importedPayee)]) ? { ...pick(byText[normalize(t.importedPayee)]), basis: "bank text" } : null;
    const row = { id: t.id, date: t.date, account: account[t.accountId]?.name, payee: t.payeeName, amount: t.amount };
    if (!best) { noSuggestion.push(row); continue; }
    suggestions.push({
      ...row,
      suggestion: catName[best.categoryId],
      categoryId: best.categoryId,
      confidence: best.confidence,
      why: `${best.uses} of ${best.total} past ${best.basis} matches`,
      alternatives: best.alternatives.map((id) => catName[id]),
    });
  }
  return { suggestions, noSuggestion };
}

export const commands = {
  // input: { from?: "YYYY-MM-DD", to?: "YYYY-MM-DD" }  (default: last 90 days)
  "Suggest categories": async (input) => suggest(input),

  // input: { ids?: [transaction ids], minConfidence?: number 0..1 (default 1 when no ids), from?, to? }
  "Accept suggestions": async (input) => {
    const { suggestions } = await suggest(input);
    const wanted = input.ids ? new Set(input.ids) : null;
    const minConfidence = input.minConfidence ?? (wanted ? 0 : 1);
    const accepted = [];
    for (const s of suggestions) {
      if (wanted && !wanted.has(s.id)) continue;
      if (s.confidence < minConfidence) continue;
      await graft.transactions.update({ id: s.id, categoryId: s.categoryId });
      accepted.push({ date: s.date, payee: s.payee, amount: s.amount, category: s.suggestion, confidence: s.confidence });
    }
    // Ids that are already categorized, or not found, are skipped and reported.
    const skippedIds = wanted ? [...wanted].filter((id) => !suggestions.some((s) => s.id === id)) : [];
    return { accepted: accepted.length, details: accepted, leftForYou: suggestions.length - accepted.length, skippedIds };
  },
};
