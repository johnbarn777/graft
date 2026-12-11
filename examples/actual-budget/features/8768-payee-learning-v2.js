// Payee learning for bank imports (Actual Budget issue #8768).
//
// When the bank sends "STARBUCKS #1234" or "STARBUCKS 04567" and you have
// already filed that kind of text under "Starbucks" (by reassigning or by
// merging payees), new imports are filed under "Starbucks" too, before Actual
// creates a new payee for the variant.
//
// It learns from your own history: the raw text the bank sent (importedPayee)
// and the payee you ended up with. Text is compared exactly first, then in a
// normalized form (case, punctuation, spacing and store numbers ignored).
// You can add your own mappings, plain text or /regex/, for the cases history
// can't settle.

export const name = "Payee learning for imports";

export const needs = ["payees.list", "payees.merge", "transactions.list"];

const RULES_KEY = "mappings";
const RECENT_KEY = "recent";
const RECENT_LIMIT = 50;
// A learned mapping is used only when this share of past transactions with
// that bank text went to the same payee. Below it, your history disagrees with
// itself, and the feature leaves the import alone.
const AGREEMENT = 0.75;

// "STARBUCKS #1234" -> "starbucks", "Starbucks Store 04567." -> "starbucks store"
// Digits-only words are dropped (store and terminal numbers) unless they are
// the first word, so "7-Eleven 2231" -> "7 eleven".
function normalize(text) {
  const words = String(text ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
  const kept = words.filter((w, i) => i === 0 || !/\d/.test(w));
  return kept.join(" ");
}

function parsePattern(match) {
  const m = /^\/(.+)\/([a-z]*)$/.exec(match.trim());
  if (!m) return { kind: "text", key: normalize(match) };
  try {
    return { kind: "regex", re: new RegExp(m[1], m[2]) };
  } catch (e) {
    throw new Error(
      `"${match}" is not a valid regular expression (${e.message}). Fix the pattern, or drop the slashes to match plain text.`,
    );
  }
}

function ruleMatches(rule, raw) {
  const p = parsePattern(rule.match);
  if (p.kind === "regex") return p.re.test(raw);
  const key = normalize(raw);
  return p.key !== "" && (key === p.key || key.startsWith(p.key + " "));
}

async function payeeIndex() {
  const payees = await graft.payees.list();
  const byId = new Map(payees.map((p) => [p.id, p]));
  const byName = new Map(payees.map((p) => [p.name.toLowerCase(), p]));
  return { payees, byId, byName };
}

// From every past transaction that came from the bank: raw text -> payee, and
// normalized text -> payee, kept only where your history agrees with itself.
async function learn() {
  const txns = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31" });
  const exact = new Map();
  const loose = new Map();
  const add = (map, key, payeeId) => {
    if (!key) return;
    const counts = map.get(key) ?? new Map();
    counts.set(payeeId, (counts.get(payeeId) ?? 0) + 1);
    map.set(key, counts);
  };
  for (const t of txns) {
    if (!t.importedPayee || !t.payeeId || t.transferAccountId) continue;
    add(exact, t.importedPayee, t.payeeId);
    add(loose, normalize(t.importedPayee), t.payeeId);
  }
  const settle = (map) => {
    const settled = new Map();
    const ambiguous = new Map();
    for (const [key, counts] of map) {
      let total = 0;
      let best = null;
      for (const [payeeId, n] of counts) {
        total += n;
        if (!best || n > best.n) best = { payeeId, n };
      }
      if (best.n / total >= AGREEMENT) settled.set(key, { payeeId: best.payeeId, seen: best.n, total });
      else ambiguous.set(key, counts);
    }
    return { settled, ambiguous };
  };
  return { exact: settle(exact), loose: settle(loose) };
}

async function rules() {
  return (await graft.storage.get({ key: RULES_KEY })) ?? [];
}

// Decide which existing payee a bank text belongs to, or null to leave it.
function decide(raw, { rulesList, learned, index }) {
  for (const rule of rulesList) {
    if (ruleMatches(rule, raw)) {
      const payee = index.byId.get(rule.payeeId);
      if (payee) return { payee, why: `your mapping "${rule.match}"` };
    }
  }
  const exact = learned.exact.settled.get(raw);
  if (exact && index.byId.has(exact.payeeId)) {
    return { payee: index.byId.get(exact.payeeId), why: `"${raw}" went to this payee ${exact.seen} of ${exact.total} times before` };
  }
  const key = normalize(raw);
  const loose = learned.loose.settled.get(key);
  if (loose && index.byId.has(loose.payeeId)) {
    return { payee: index.byId.get(loose.payeeId), why: `bank text like "${key}" went to this payee ${loose.seen} of ${loose.total} times before` };
  }
  if (key) {
    const same = index.payees.filter((p) => normalize(p.name) === key);
    if (same.length === 1) return { payee: same[0], why: `it is the same name as an existing payee, ignoring case, punctuation and store numbers` };
  }
  return null;
}

async function remember(entries) {
  if (!entries.length) return;
  const recent = (await graft.storage.get({ key: RECENT_KEY })) ?? [];
  await graft.storage.set({ key: RECENT_KEY, value: [...entries, ...recent].slice(0, RECENT_LIMIT) });
}

function describePattern(match) {
  return parsePattern(match).kind === "regex" ? `bank text matching ${match}` : `bank text like "${normalize(match)}"`;
}

export const commands = {
  "Map bank payee": {
    does: "Always file bank text like this under a payee you choose. Plain text ignores case, punctuation and store numbers; /regex/ is matched against the raw text.",
    input: { match: "string", payee: "string" },
    run: async ({ match, payee }) => {
      if (!match.trim()) throw new Error('match is empty. Give the bank text to look for, for example "STARBUCKS" or "/^SQ \\*BLUE BOTTLE/i".');
      const pattern = parsePattern(match);
      if (pattern.kind === "text" && !pattern.key) {
        throw new Error(`"${match}" has no letters left once punctuation and store numbers are ignored. Use more of the bank text, or a /regex/.`);
      }
      const index = await payeeIndex();
      const target = index.byName.get(payee.trim().toLowerCase());
      if (!target) {
        const key = normalize(payee);
        const close = key
          ? index.payees.filter((p) => normalize(p.name) && (normalize(p.name).includes(key) || key.includes(normalize(p.name)))).map((p) => p.name)
          : [];
        throw new Error(
          `There is no payee named "${payee}". Use an existing payee's exact name` +
            (close.length ? `, for example ${close.slice(0, 5).map((n) => `"${n}"`).join(", ")}` : "") +
            `, or create the payee in Actual first and run this again.`,
        );
      }
      const list = (await rules()).filter((r) => r.match !== match);
      list.push({ match, payeeId: target.id });
      await graft.storage.set({ key: RULES_KEY, value: list });
      return `From now on, ${describePattern(match)} is filed under "${target.name}" when it is imported. Existing transactions are not changed.`;
    },
  },

  "Remove bank payee mapping": {
    does: "Stop using a mapping you added with Map bank payee.",
    input: { match: "string" },
    run: async ({ match }) => {
      const list = await rules();
      const kept = list.filter((r) => r.match !== match);
      if (kept.length === list.length) {
        const have = list.map((r) => `"${r.match}"`).join(", ");
        throw new Error(`There is no mapping "${match}". ` + (have ? `Your mappings are: ${have}. Give one exactly as shown.` : "You have not added any mappings yet."));
      }
      await graft.storage.set({ key: RULES_KEY, value: kept });
      return `Removed the mapping "${match}". Learned matches from your history still apply.`;
    },
  },

  "Show payee mappings": {
    does: "List your own mappings, what was learned from your history, and the payees recent imports were filed under.",
    run: async () => {
      const index = await payeeIndex();
      const learned = await learn();
      const nameOf = (id) => index.byId.get(id)?.name ?? "(deleted payee)";
      const mine = (await rules()).map((r) => ({ match: r.match, payee: nameOf(r.payeeId) }));
      const fromHistory = [...learned.loose.settled]
        .map(([key, v]) => ({ bankText: key, payee: nameOf(v.payeeId), seen: `${v.seen} of ${v.total}` }))
        .sort((a, b) => a.bankText.localeCompare(b.bankText));
      const unsettled = [...learned.loose.ambiguous].map(([key, counts]) => ({
        bankText: key,
        payees: [...counts].map(([id, n]) => `${nameOf(id)} (${n})`).join(", "),
        fix: `Run "Map bank payee" with match "${key}" to choose one.`,
      }));
      return {
        yourMappings: mine,
        learnedFromHistory: fromHistory,
        notLearnedBecauseHistoryDisagrees: unsettled,
        recentImports: (await graft.storage.get({ key: RECENT_KEY })) ?? [],
      };
    },
  },

  "Find duplicate payees": {
    does: "Find payees that look like variants of one another (\"STARBUCKS #1234\", \"Starbucks\"). Changes nothing.",
    run: async () => {
      const index = await payeeIndex();
      const txns = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31" });
      const used = new Map();
      for (const t of txns) if (t.payeeId) used.set(t.payeeId, (used.get(t.payeeId) ?? 0) + 1);
      const groups = new Map();
      for (const p of index.payees) {
        const key = normalize(p.name);
        if (!key) continue;
        groups.set(key, [...(groups.get(key) ?? []), p]);
      }
      const found = [];
      for (const [key, members] of groups) {
        if (members.length < 2) continue;
        // Suggest the name that looks typed by a person: not all capitals, no digits, most used.
        const score = (p) => (p.name !== p.name.toUpperCase() ? 2 : 0) + (/\d/.test(p.name) ? 0 : 1);
        const sorted = [...members].sort((a, b) => score(b) - score(a) || (used.get(b.id) ?? 0) - (used.get(a.id) ?? 0));
        found.push({
          looksLike: key,
          payees: sorted.map((p) => ({ name: p.name, transactions: used.get(p.id) ?? 0 })),
          toMerge: `Run "Merge duplicate payees" with into "${sorted[0].name}" to merge the others into it.`,
        });
      }
      return found.length ? found : "No duplicate payees found: no two payees have the same name once case, punctuation and store numbers are ignored.";
    },
  },

  "Merge duplicate payees": {
    does: "Merge every payee that looks like a variant of the one you name into it. Their transactions move to it, and future imports of that text follow.",
    input: { into: "string" },
    run: async ({ into }) => {
      const index = await payeeIndex();
      const target = index.byName.get(into.trim().toLowerCase());
      if (!target) throw new Error(`There is no payee named "${into}". Run "Find duplicate payees" and use one of the names it suggests.`);
      const key = normalize(target.name);
      const others = index.payees.filter((p) => p.id !== target.id && normalize(p.name) === key);
      if (!others.length) {
        throw new Error(`No other payee looks like "${target.name}", so there is nothing to merge. Run "Find duplicate payees" to see which payees have variants.`);
      }
      await graft.payees.merge({ targetId: target.id, mergeIds: others.map((p) => p.id) });
      return `Merged ${others.map((p) => `"${p.name}"`).join(", ")} into "${target.name}". Their transactions now use "${target.name}", and new imports of that text will too.`;
    },
  },
};

export const on = {
  "before.transactions.import": async ({ accountName, transactions }) => {
    const index = await payeeIndex();
    const context = { rulesList: await rules(), learned: await learn(), index };
    const today = (await graft.time.now()).day;
    const filed = [];
    let changed = false;
    const out = transactions.map((t) => {
      const raw = t.imported_payee || t.payee_name;
      if (!raw) return t;
      const decision = decide(raw, context);
      if (!decision || decision.payee.name === t.payee_name) return t;
      changed = true;
      filed.push({ on: today, account: accountName, date: t.date, amount: t.amount, bankText: raw, was: t.payee_name, filedUnder: decision.payee.name, because: decision.why });
      return { ...t, payee_name: decision.payee.name };
    });
    for (const f of filed) console.log(`Filed "${f.bankText}" under "${f.filedUnder}": ${f.because}.`);
    await remember(filed);
    if (changed) return { change: { transactions: out } };
  },
};
