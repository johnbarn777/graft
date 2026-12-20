export const name = "Possible duplicates";

export const needs = ["accounts.list", "transactions.list", "transactions.merge"];

const DEFAULT_DAYS = 5;
const IGNORED = "ignored";

const money = (c) => {
  const s = Math.abs(c);
  const d = String(Math.floor(s / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return (c < 0 ? "-$" : "$") + d + "." + String(s % 100).padStart(2, "0");
};

const dayNum = (d) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86400000;

const keyOf = (ids) => [...ids].sort().join(",");

async function ignoredSets() {
  return ((await graft.storage.get({ key: IGNORED })) || []).map((k) => new Set(k.split(",")));
}

// A group is hidden when one ignored group holds all of its transactions,
// so it comes back if a new matching transaction joins it.
function isIgnored(ids, sets) {
  return sets.some((s) => ids.every((id) => s.has(id)));
}

async function resolveAccounts(account) {
  const all = await graft.accounts.list();
  if (!account) return all.filter((a) => !a.closed);
  const a = all.find((x) => x.id === account || x.name.toLowerCase() === account.toLowerCase());
  if (!a) throw new Error(`No account named "${account}". Accounts: ${all.map((x) => x.name).join(", ")}.`);
  return [a];
}

// Same amount, dates within `days` of the group's first transaction.
function findGroups(txs, days) {
  const byAmount = {};
  for (const t of txs) {
    if (t.amount === 0) continue;
    (byAmount[t.amount] = byAmount[t.amount] || []).push(t);
  }
  const groups = [];
  for (const list of Object.values(byAmount)) {
    if (list.length < 2) continue;
    list.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    let i = 0;
    while (i < list.length) {
      const start = dayNum(list[i].date);
      let j = i + 1;
      while (j < list.length && dayNum(list[j].date) - start <= days) j++;
      if (j - i >= 2) groups.push(list.slice(i, j));
      i = j > i + 1 ? j : i + 1;
    }
  }
  // Newest first; ties broken by id so the numbering is stable.
  groups.sort((a, b) => (a[0].date !== b[0].date ? (a[0].date < b[0].date ? 1 : -1) : a[0].id < b[0].id ? -1 : 1));
  return groups;
}

async function scan(account, days, since) {
  const sets = await ignoredSets();
  const out = [];
  for (const a of await resolveAccounts(account)) {
    const txs = await graft.transactions.list({ from: since || "1900-01-01", to: "9999-12-31", accountId: a.id });
    const groups = findGroups(txs, days).filter((g) => !isIgnored(g.map((t) => t.id), sets));
    out.push({ account: a, groups });
  }
  return out;
}

const describe = (t) => ({
  id: t.id,
  date: t.date,
  amount: money(t.amount),
  payee: t.payeeName || null,
  importedPayee: t.importedPayee || null,
  notes: t.notes,
  cleared: t.cleared,
});

const checkWindow = (days) => {
  const w = days ?? DEFAULT_DAYS;
  if (w < 0) throw new Error("days must be 0 or more.");
  return w;
};

// A group is named either by its ids, or by its account and number in "Show possible duplicates".
// Returns null when the account has no groups left at all.
async function groupIds({ ids, account, group, days }) {
  if (ids) {
    if (ids.length < 2 || ids.some((x) => typeof x !== "string"))
      throw new Error('ids must list at least two transaction ids, from "Show possible duplicates".');
    return ids;
  }
  if (!account || !group) throw new Error('Give either ids, or account and group (its number in "Show possible duplicates").');
  const [r] = await scan(account, checkWindow(days));
  if (r.groups.length === 0) return null;
  const g = r.groups[group - 1];
  if (!g) throw new Error(`${r.account.name} has ${r.groups.length} possible duplicate group(s), not ${group}. Run "Show possible duplicates" again.`);
  return g.map((t) => t.id);
}

const groupInput = { ids: "array?", account: "string?", group: "number?", days: "number?" };

export const commands = {
  "Show possible duplicates": {
    does: "Lists groups of transactions in an account (or all open accounts) with the same amount and dates within a few days (default 5) of each other.",
    input: { account: "string?", days: "number?" },
    run: async ({ account, days }) => {
      const window = checkWindow(days);
      const results = await scan(account, window);
      const total = results.reduce((n, r) => n + r.groups.length, 0);
      if (total === 0) return `No possible duplicates found (same amount, within ${window} days).`;
      return {
        summary: `${total} possible duplicate group${total === 1 ? "" : "s"} (same amount, within ${window} days). To merge one, run "Merge duplicates" with its account and group number (or its ids); to hide it, run "Ignore duplicates" the same way.`,
        accounts: results
          .filter((r) => r.groups.length)
          .map((r) => ({
            account: r.account.name,
            count: r.groups.length,
            groups: r.groups.map((g, i) => ({ group: i + 1, ids: g.map((t) => t.id), transactions: g.map(describe) })),
          })),
      };
    },
  },

  "Merge duplicates": {
    does: "Merges a group of duplicates into one transaction, two at a time. Each merge needs your approval: after approving, run it again with the same input until it says it's done.",
    input: groupInput,
    run: async (input) => {
      // Remember for a day which group a number meant, so reruns keep merging the same one as numbers shift.
      const today = (await graft.time.now()).day;
      const pinKey = input.ids ? null : `merging:${(input.account || "").toLowerCase()}:${input.group}:${input.days ?? ""}`;
      const pin = pinKey && (await graft.storage.get({ key: pinKey }));
      let ids = pin && pin.day === today ? pin.ids : await groupIds(input);
      if (!ids) return `${input.account} has no possible duplicates left: nothing to merge.`;
      if (pinKey) await graft.storage.set({ key: pinKey, value: { day: today, ids } });

      const all = await graft.transactions.list({ from: "1900-01-01", to: "9999-12-31" });
      const left = ids.map((id) => all.find((t) => t.id === id)).filter(Boolean);
      if (left.length < 2) {
        if (pinKey) await graft.storage.delete({ key: pinKey });
        return left.length
          ? `Already done: that group is one transaction now (${left[0].date}, ${money(left[0].amount)}).`
          : 'None of those transactions exist any more: nothing to merge. Run "Show possible duplicates" again.';
      }
      if (new Set(left.map((t) => t.accountId)).size > 1)
        throw new Error("Those transactions are in different accounts; only duplicates in one account can be merged.");
      // Merge in a fixed order (oldest first) so a rerun after approval makes the same call.
      left.sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.id < b.id ? -1 : 1));
      const [a, b] = left;
      const call = { firstId: a.id, secondId: b.id };
      if (a.amount !== b.amount) call.amount = a.amount;
      const { keptId } = await graft.transactions.merge(call);
      if (left.length > 2)
        return `Merged the ${a.date} and ${b.date} transactions. ${left.length - 1} are left in this group: run "Merge duplicates" again with the same input to merge the next one.`;
      const kept = keptId === a.id ? a : b;
      return `Done: merged the ${a.date} and ${b.date} transactions (${money(a.amount)}) into one, dated ${kept.date}.`;
    },
  },

  "Ignore duplicates": {
    does: "Hides a group of possible duplicates that aren't really duplicates, so it no longer shows up.",
    input: groupInput,
    run: async (input) => {
      const ids = await groupIds(input);
      if (!ids) return `${input.account} has no possible duplicates left: nothing to ignore.`;
      const list = (await graft.storage.get({ key: IGNORED })) || [];
      const key = keyOf(ids);
      if (list.includes(key)) return "That group is already ignored.";
      list.push(key);
      await graft.storage.set({ key: IGNORED, value: list });
      return `Ignored a group of ${ids.length} transactions. It won't be listed again unless another matching transaction joins it.`;
    },
  },

  "Clear ignored duplicates": {
    does: "Forgets every group you ignored, so they show up again.",
    input: {},
    run: async () => {
      const list = (await graft.storage.get({ key: IGNORED })) || [];
      if (list.length === 0) return "No groups are ignored.";
      await graft.storage.delete({ key: IGNORED });
      return `Forgot ${list.length} ignored group${list.length === 1 ? "" : "s"}.`;
    },
  },
};

export const on = {
  // After a bank sync, check the account's last 60 days and note new possible duplicates in the log.
  "transactions.imported": async ({ accountId, accountName }) => {
    const now = await graft.time.now();
    const since = new Date((dayNum(now.day) - 60) * 86400000).toISOString().slice(0, 10);
    const [r] = await scan(accountId, DEFAULT_DAYS, since);
    if (r.groups.length)
      console.log(`${accountName}: ${r.groups.length} possible duplicate group(s) in the last 60 days. Run "Show possible duplicates" to review.`);
  },
};
