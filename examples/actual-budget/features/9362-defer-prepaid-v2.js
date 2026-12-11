// Defer a prepaid expense over several months (Actual Budget issue #9362).
//
// The original payment keeps its amount, date and payee, so it still matches the
// bank. Its category moves to a holding account (default "Prepaid Expenses"):
// that account gets the prepaid amount in, then one categorized payment per
// month for an equal share. The budget sees the spending spread over the months.
//
// Limits of this surface: a feature cannot create accounts, make a linked
// transfer, or delete transactions. So the holding account must exist, the two
// legs of the move are uncategorized transactions rather than one linked
// transfer, and undo sets the added transactions to $0 instead of deleting them.

export const name = "Defer prepaid expenses";

export const needs = [
  "accounts.list",
  "categories.list",
  "transactions.list",
  "transactions.add",
  "transactions.update",
];

const DEFAULT_ACCOUNT = "Prepaid Expenses";
const MAX_MONTHS = 60;

const money = (cents) => {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  return `${sign}$${String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${String(abs % 100).padStart(2, "0")}`;
};

const ref = (id) => id.slice(0, 8);
const marker = (id, k, n) => `[deferral ${ref(id)} ${k}/${n}]`;
const markerRe = (id) => new RegExp(`\\[deferral ${ref(id)} (\\d+)/(\\d+)\\]`);

const addMonths = (month, k) => {
  const [y, m] = month.split("-").map(Number);
  const t = y * 12 + (m - 1) + k;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
};
const daysIn = (month) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
const dayIn = (month, day) => `${month}-${String(Math.min(day, daysIn(month))).padStart(2, "0")}`;

const findAccount = (accounts, wanted) =>
  accounts.find((a) => a.name.trim().toLowerCase() === wanted.trim().toLowerCase());

async function findOriginal(input) {
  const all = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31" });
  if (input.transactionId) {
    const t = all.find((x) => x.id === input.transactionId);
    if (!t) throw new Error(`No transaction has id "${input.transactionId}". Check the id, or pass payee (and date) instead.`);
    return { t, all };
  }
  if (!input.payee) {
    throw new Error('Say which payment to defer: pass transactionId, or payee (and date if the payee has several), e.g. {"payee":"State Farm","date":"2026-10-03","months":12}.');
  }
  const p = input.payee.trim().toLowerCase();
  const matches = all.filter(
    (x) =>
      x.amount < 0 &&
      !x.transferAccountId &&
      (x.payeeName || "").toLowerCase() === p &&
      (!input.date || x.date === input.date) &&
      (input.amount === undefined || x.amount === -Math.abs(input.amount)),
  );
  if (matches.length === 0) {
    if (all.some((x) => x.transferAccountId && (x.payeeName || "").toLowerCase() === p)) {
      throw new Error(`Payments to "${input.payee}" are transfers between your accounts, not purchases, so there is nothing to defer. Pick the payment to the company you prepaid.`);
    }
    throw new Error(`No payment to "${input.payee}"${input.date ? ` on ${input.date}` : ""} found. Check the payee name as Actual shows it, or pass transactionId.`);
  }
  if (matches.length > 1) {
    const list = matches.map((x) => `${x.date} ${money(x.amount)} (id ${x.id})`).join("; ");
    throw new Error(`${matches.length} payments to "${input.payee}" match: ${list}. Add date (and amount) to pick one, or pass transactionId.`);
  }
  return { t: matches[0], all };
}

function plan(total, months, startMonth, day) {
  const base = Math.floor(total / months);
  const extra = total - base * months;
  return Array.from({ length: months }, (_, i) => {
    const month = addMonths(startMonth, i);
    return { k: i + 1, month, date: dayIn(month, day), amount: -(base + (i < extra ? 1 : 0)) };
  });
}

const key = (id) => `deferral:${id}`;

export const commands = {
  "Defer a prepaid expense": {
    does: "Spread a payment made in advance (annual insurance, a yearly subscription) evenly over several months, through a Prepaid Expenses account. Use preview to see the monthly amount first.",
    input: {
      transactionId: "string?",
      payee: "string?",
      date: "string?",
      amount: "number?",
      months: "number",
      startMonth: "string?",
      account: "string?",
      preview: "boolean?",
    },
    run: async (input) => {
      const months = input.months;
      if (!Number.isInteger(months) || months < 2 || months > MAX_MONTHS) {
        throw new Error(`months must be a whole number from 2 to ${MAX_MONTHS}, the number of months to spread the payment over (12 for a yearly bill). Got ${months}.`);
      }
      if (input.startMonth !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(input.startMonth)) {
        throw new Error(`startMonth must look like "2026-10" (YYYY-MM). Got "${input.startMonth}". Leave it out to start in the month of the payment.`);
      }
      if (input.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
        throw new Error(`date must look like "2026-10-03" (YYYY-MM-DD). Got "${input.date}".`);
      }

      const accounts = await graft.accounts.list();
      const holdingName = input.account || DEFAULT_ACCOUNT;
      const holding = findAccount(accounts, holdingName);
      const missingAccount = `There is no account named "${holdingName}". In Actual, add an on-budget account named "${DEFAULT_ACCOUNT}" (Add account > Create a local account, balance 0), then run this again. Features cannot create accounts. To use another on-budget account, pass its name as account.`;
      if (!holding && !input.preview) {
        throw new Error(missingAccount);
      }
      if (holding && (holding.offBudget || holding.closed)) {
        throw new Error(`"${holding.name}" is ${holding.closed ? "closed" : "off-budget"}, so its monthly payments would not reach the budget. Use an open on-budget account: reopen it or change it to on-budget in Actual, or pass another account name.`);
      }

      const { t, all } = await findOriginal(input);
      const record = await graft.storage.get({ key: key(t.id) });
      const source = accounts.find((a) => a.id === t.accountId);

      if (holding && t.accountId === holding.id) {
        throw new Error(`That payment is already in "${holding.name}", the holding account. Pick the original payment in the account you paid from.`);
      }
      if (t.transferAccountId) {
        throw new Error("That transaction is a transfer between your accounts, not a purchase. Pick the payment to the company you prepaid.");
      }
      if (t.amount >= 0) {
        throw new Error(`That transaction is money in (${money(t.amount)}). Only payments (money out) can be deferred.`);
      }
      if (source && source.offBudget) {
        throw new Error(`That payment is in "${source.name}", an off-budget account, so it never reached the budget. Only payments from on-budget accounts can be deferred.`);
      }

      if (record) {
        const same = record.months === months && holding && record.holdingAccountId === holding.id &&
          (input.startMonth === undefined || input.startMonth === record.startMonth);
        if (!same) {
          throw new Error(`This payment is already deferred over ${record.months} months from ${record.startMonth} into "${(accounts.find((a) => a.id === record.holdingAccountId) || {}).name || "its holding account"}". Run "Undo a deferral" with transactionId "${t.id}" first, then defer it again with the new settings.`);
        }
      }

      const categoryId = record ? record.categoryId : t.categoryId;
      if (!categoryId) {
        throw new Error("That payment has no category, so there is nothing to spread. Give it a category in Actual (for example Insurance), then run this again.");
      }
      const startMonth = record ? record.startMonth : input.startMonth || t.date.slice(0, 7);
      const day = Number(t.date.slice(8, 10));
      const total = -t.amount;
      const schedule = plan(total, months, startMonth, day);
      const categories = await graft.categories.list();
      const category = categories.find((c) => c.id === categoryId);
      const payee = t.payeeName || "Prepaid expense";
      const firstShare = -schedule[0].amount;
      const lastShare = -schedule[schedule.length - 1].amount;
      const monthly = firstShare === lastShare ? `${money(firstShare)} a month` : `${money(lastShare)} to ${money(firstShare)} a month (the leftover cents go on the first months)`;

      const summary = {
        payment: `${t.date} ${payee} ${money(t.amount)} in ${source ? source.name : "its account"}`,
        category: category ? category.name : categoryId,
        holdingAccount: holding ? holding.name : holdingName,
        monthly,
        months: `${schedule[0].month} to ${schedule[schedule.length - 1].month}`,
        schedule: schedule.map((s) => `${s.date} ${money(s.amount)}`),
      };

      if (input.preview) {
        return {
          preview: true,
          ...summary,
          ...(holding ? {} : { before: missingAccount }),
          whatWillHappen: `The payment stays in ${source ? source.name : "its account"} at ${money(t.amount)}, so it still matches your bank, but loses its category. "${holdingName}" gets ${money(total)} in on ${t.date}, then ${months} payments to ${payee} in ${summary.category}, ${monthly}. Nothing has changed yet: run again without preview to do it.`,
        };
      }

      const id = t.id;
      if (!record) {
        await graft.storage.set({
          key: key(id),
          value: {
            originalId: id,
            sourceAccountId: t.accountId,
            holdingAccountId: holding.id,
            categoryId,
            originalNotes: t.notes,
            months,
            startMonth,
            total,
            payee,
            date: t.date,
            done: false,
          },
        });
      }

      const re = markerRe(id);
      const present = new Set(
        all.filter((x) => x.accountId === holding.id && re.test(x.notes || "")).map((x) => Number(re.exec(x.notes)[1])),
      );

      let added = 0;
      if (!present.has(0)) {
        await graft.transactions.add({
          accountId: holding.id,
          date: t.date,
          amount: total,
          payeeName: `Prepaid from ${source ? source.name : "another account"}`,
          notes: `${payee} paid in advance, spread over ${months} months ${marker(id, 0, months)}`,
          cleared: true,
        });
        added++;
      }
      for (const s of schedule) {
        if (present.has(s.k)) continue;
        await graft.transactions.add({
          accountId: holding.id,
          date: s.date,
          amount: s.amount,
          payeeName: payee,
          categoryId,
          notes: `${s.k} of ${months}: ${payee} ${money(t.amount)} paid ${t.date} ${marker(id, s.k, months)}`,
          cleared: true,
        });
        added++;
      }

      const originalMarker = `[deferred to ${holding.name} ${ref(id)}]`;
      const notes = (t.notes || "").includes(originalMarker) ? t.notes : `${t.notes ? t.notes + " " : ""}${originalMarker}`;
      if (t.categoryId || notes !== t.notes) {
        await graft.transactions.update({ id, clearCategory: true, notes });
      }
      const wasDone = record && record.done;
      if (!wasDone) {
        const saved = await graft.storage.get({ key: key(id) });
        await graft.storage.set({ key: key(id), value: { ...saved, done: true } });
      }

      return {
        deferred: true,
        ...summary,
        added: added === 0 ? "Nothing new: this payment was already deferred with these settings." : `${added} transactions added to "${holding.name}".`,
        note: `Envelope budgeting: the ${money(total)} sits in "${holding.name}" and is used up month by month. Budget ${money(firstShare)} a month to ${summary.category}. To reverse this, run "Undo a deferral" with transactionId "${id}".`,
      };
    },
  },

  "Undo a deferral": {
    does: "Put a deferred payment back the way it was: its category returns and the monthly transactions in the holding account are set to $0.",
    input: { transactionId: "string?", payee: "string?", date: "string?" },
    run: async (input) => {
      let id = input.transactionId;
      if (!id) {
        if (!input.payee) throw new Error('Say which deferral to undo: pass transactionId (from "List deferrals"), or payee and date of the original payment.');
        const keys = (await graft.storage.keys()).filter((k) => k.startsWith("deferral:"));
        const recs = [];
        for (const k of keys) recs.push(await graft.storage.get({ key: k }));
        const p = input.payee.trim().toLowerCase();
        const hits = recs.filter((r) => r && r.payee.toLowerCase() === p && (!input.date || r.date === input.date));
        if (hits.length === 0) throw new Error(`No deferral of a payment to "${input.payee}"${input.date ? ` on ${input.date}` : ""}. Run "List deferrals" to see what can be undone.`);
        if (hits.length > 1) throw new Error(`${hits.length} deferrals for "${input.payee}": ${hits.map((r) => `${r.date} (id ${r.originalId})`).join("; ")}. Add date, or pass transactionId.`);
        id = hits[0].originalId;
      }
      const record = await graft.storage.get({ key: key(id) });
      if (!record) {
        throw new Error(`No deferral is recorded for transaction "${id}": it was never deferred, or it was already undone. Run "List deferrals" to see what can be undone.`);
      }

      const all = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31" });
      const re = markerRe(id);
      let zeroed = 0;
      for (const x of all) {
        if (x.accountId !== record.holdingAccountId || !re.test(x.notes || "")) continue;
        await graft.transactions.update({
          id: x.id,
          amount: 0,
          clearCategory: true,
          notes: (x.notes || "").replace("[deferral ", "[undone deferral "),
        });
        zeroed++;
      }
      const original = all.find((x) => x.id === id);
      if (original) {
        await graft.transactions.update({
          id,
          categoryId: record.categoryId,
          notes: record.originalNotes == null ? "" : record.originalNotes,
        });
      }
      await graft.storage.delete({ key: key(id) });
      return {
        undone: true,
        payment: `${record.date} ${record.payee} ${money(-record.total)}`,
        restored: original ? "The payment has its category and notes back." : "The original payment no longer exists, so only the holding account was cleaned up.",
        holdingAccount: `${zeroed} transactions set to $0 and marked "[undone deferral ...]". Features cannot delete transactions: delete them in Actual if you want them gone.`,
      };
    },
  },

  "List deferrals": {
    does: "Show the payments this feature has deferred, how much of each is used up so far, and the id to undo each one.",
    input: {},
    run: async () => {
      const keys = (await graft.storage.keys()).filter((k) => k.startsWith("deferral:"));
      if (keys.length === 0) return "No payments are deferred.";
      const { day } = await graft.time.now();
      const accounts = await graft.accounts.list();
      const all = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31" });
      const out = [];
      for (const k of keys) {
        const r = await graft.storage.get({ key: k });
        if (!r) continue;
        const re = markerRe(r.originalId);
        const shares = all.filter((x) => x.accountId === r.holdingAccountId && x.amount < 0 && re.test(x.notes || ""));
        const used = -shares.filter((x) => x.date <= day).reduce((s, x) => s + x.amount, 0);
        const holding = accounts.find((a) => a.id === r.holdingAccountId);
        out.push({
          transactionId: r.originalId,
          payment: `${r.date} ${r.payee} ${money(-r.total)}`,
          holdingAccount: holding ? holding.name : "(account no longer exists)",
          months: `${r.months}, from ${r.startMonth}`,
          usedSoFar: money(used),
          stillPrepaid: money(r.total - used),
          monthlyTransactions: `${shares.length} of ${r.months}`,
          ...(r.done && shares.length === r.months ? {} : { problem: `This deferral is incomplete. Run "Defer a prepaid expense" again with transactionId "${r.originalId}" and months ${r.months} to finish it.` }),
        });
      }
      return out;
    },
  },
};
