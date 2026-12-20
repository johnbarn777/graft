// Defer a prepaid expense over several months (Actual Budget issue #9362).
//
// What the issue asks for, and what this surface allows:
// - The payment should become a transfer into an on-budget "Prepaid Expenses"
//   account. This surface can't make transfers or create accounts, so the user
//   creates that account once, and the feature makes the same money movement
//   by hand: the original payment loses its category (its amount, date, payee
//   and cleared state stay, so it still matches the bank), and the Prepaid
//   Expenses account gets the same amount coming in on the same day, also
//   without a category. Together the two net to zero, like a transfer.
// - Prepaid Expenses then gets one transaction per month with the original
//   payee and category, for an equal share; leftover cents go on the first months.
// - "Undo a deferral" puts the category and notes back and sets the added rows
//   to $0.00 (this surface can't delete transactions). Deferring the same
//   payment again reuses those rows instead of adding more.
//
// Every row the feature adds carries a tag in its notes, such as
// "[defer:1a2b3c4d 3/12]", so a rerun finds its own work and never doubles it.

export const name = "Defer prepaid expenses";

export const needs = [
  "accounts.list",
  "categories.list",
  "transactions.list",
  "transactions.create",
  "transactions.update",
];

const DEFAULT_ACCOUNT = "Prepaid Expenses";
const MAX_MONTHS = 60;
const TAG = /\s*\[defer:([0-9A-Za-z]{1,8}) ([^\]]+)\]/;

const pickInput = {
  payee: "string?",
  date: "string?",
  transactionId: "string?",
};

const deferInput = {
  ...pickInput,
  months: "number",
  startMonth: "string?",
  prepaidAccount: "string?",
};

export const commands = {
  "Preview a deferral": {
    does: "Shows how a payment would be spread over the months, and which account it uses, without changing anything.",
    input: deferInput,
    run: async (input) => {
      const ctx = await load(input, true);
      const record = await getRecord(ctx.orig.id);
      if (record && record.state !== "undone") {
        return { message: alreadyMessage(ctx, record), changed: false };
      }
      const plan = makePlan(ctx, input, ctx.orig.categoryId);
      const out = describePlan(ctx, plan);
      if (!ctx.prepaid) {
        out.beforeYouDefer = missingAccountMessage(ctx.prepaidName);
      }
      out.changed = false;
      return out;
    },
  },

  "Defer a payment": {
    does: "Spreads a payment made in advance (annual insurance, a yearly subscription) evenly over several months, through your Prepaid Expenses account.",
    input: deferInput,
    run: async (input) => {
      const ctx = await load(input, false);
      const key = recordKey(ctx.orig.id);
      const record = await getRecord(ctx.orig.id);
      if (record && record.state === "deferred") {
        return { message: alreadyMessage(ctx, record), changed: false };
      }

      // A run that stopped half way left a "working" record: finish it with
      // the category and notes the payment had before we touched it.
      const resuming = record && record.state === "working";
      const categoryId = resuming ? record.categoryId : ctx.orig.categoryId;
      const originalNotes = resuming ? record.notes : ctx.orig.notes;
      if (!categoryId) {
        throw new Error(
          `The payment to ${payeeLabel(ctx.orig)} on ${ctx.orig.date} has no category, so the monthly shares would have none either. ` +
            `Give it a category in Actual (the one the monthly shares should count against), then run "Defer a payment" again.`
        );
      }
      const plan = makePlan(ctx, input, categoryId);

      await graft.storage.set({
        key,
        value: {
          state: "working",
          id: ctx.orig.id,
          accountId: ctx.orig.accountId,
          payee: payeeLabel(ctx.orig),
          date: ctx.orig.date,
          amount: ctx.orig.amount,
          categoryId,
          notes: originalNotes,
          months: plan.months,
          startMonth: plan.startMonth,
          prepaidAccountId: ctx.prepaid.id,
        },
      });

      await syncRows(ctx, plan);

      const note = joinNotes(originalNotes, plan.originalNote);
      if (ctx.orig.categoryId || (ctx.orig.notes || "") !== note) {
        await graft.transactions.update({ id: ctx.orig.id, categoryId: null, notes: note });
      }

      const check = await checkRows(ctx, plan);
      const saved = await graft.storage.get({ key });
      await graft.storage.set({ key, value: { ...saved, state: "deferred" } });

      const out = describePlan(ctx, plan);
      out.message =
        `Deferred ${money(-ctx.orig.amount)} paid to ${payeeLabel(ctx.orig)} on ${ctx.orig.date}: ` +
        `${plan.summary}, through ${ctx.prepaid.name}. ` +
        `${ctx.accountName} is unchanged, so it still matches your bank. ` +
        `To put it back, run "Undo a deferral" with the same payee and date.`;
      out.check = check;
      out.changed = true;
      return out;
    },
  },

  "Undo a deferral": {
    does: "Puts a deferred payment back the way it was: its category and notes return, and the rows added to Prepaid Expenses become $0.00.",
    input: pickInput,
    run: async (input) => {
      const accounts = await graft.accounts.list();
      const txns = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31" });
      let orig;
      if (!input.payee && !input.transactionId) {
        orig = await pickOnlyDeferral(txns);
        if (!orig) {
          return { message: "Nothing is deferred, so there is nothing to undo.", changed: false };
        }
      } else {
        orig = resolveOriginal(input, txns, accounts);
      }
      const short = orig.id.slice(0, 8);
      const key = recordKey(orig.id);
      const record = await graft.storage.get({ key });
      const tagged = txns.filter((t) => tagOf(t) && tagOf(t).short === short && t.id !== orig.id);
      const live = tagged.filter((t) => tagOf(t).label !== "undone");

      if ((!record || record.state === "undone") && live.length === 0) {
        return {
          message: `The payment to ${payeeLabel(orig)} on ${orig.date} isn't deferred, so there is nothing to undo.`,
          changed: false,
        };
      }

      // The category to put back: the one saved when it was deferred, or else
      // the one the monthly shares carry.
      let categoryId = record && record.categoryId;
      if (!categoryId) {
        const share = live.find((t) => /^\d+\/\d+$/.test(tagOf(t).label) && t.categoryId);
        categoryId = share && share.categoryId;
      }
      let notes = record ? record.notes : stripDeferNote(orig.notes);

      const label = `${payeeLabel(orig)} ${orig.date}`;
      for (const t of live) {
        await graft.transactions.update({
          id: t.id,
          amount: 0,
          categoryId: null,
          notes: `Deferral of ${label} undone; this $0.00 row can be deleted [defer:${short} undone]`,
        });
      }

      const update = { id: orig.id, notes: notes || "" };
      if (categoryId) update.categoryId = categoryId;
      await graft.transactions.update(update);

      if (record) await graft.storage.set({ key, value: { ...record, state: "undone" } });

      const prepaidName = live.length
        ? (accounts.find((a) => a.id === live[0].accountId) || {}).name
        : DEFAULT_ACCOUNT;
      return {
        message:
          `Undid the deferral of ${money(-orig.amount)} paid to ${payeeLabel(orig)} on ${orig.date}: ` +
          `it counts against ${categoryName(await graft.categories.list(), categoryId)} in ${orig.date.slice(0, 7)} again. ` +
          `The ${live.length} rows in ${prepaidName} are now $0.00; delete them in Actual if you like, or defer this payment again to reuse them.`,
        changed: true,
        zeroedRows: live.length,
      };
    },
  },
};

// ---------- loading and finding the payment ----------

async function load(input, forPreview) {
  const accounts = await graft.accounts.list();
  const categories = await graft.categories.list();
  const txns = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31" });

  const prepaidName = (input.prepaidAccount || DEFAULT_ACCOUNT).trim();
  const prepaid = accounts.find((a) => a.name.toLowerCase() === prepaidName.toLowerCase());
  if (prepaid && prepaid.offBudget) {
    throw new Error(
      `"${prepaid.name}" is an off-budget account, and its transactions can't have categories, so the budget wouldn't see the monthly shares. ` +
        `Make it on-budget in Actual's account settings, or give prepaidAccount the name of an on-budget account.`
    );
  }
  if (prepaid && prepaid.closed) {
    throw new Error(`"${prepaid.name}" is closed. Reopen it in Actual, or give prepaidAccount the name of an open on-budget account.`);
  }
  if (!prepaid && !forPreview) throw new Error(missingAccountMessage(prepaidName));

  const orig = resolveOriginal(input, txns, accounts, prepaid && prepaid.id);
  const account = accounts.find((a) => a.id === orig.accountId);
  if (prepaid && orig.accountId === prepaid.id) {
    throw new Error(
      `That payment is in ${prepaid.name} itself. Pick the payment in the account you paid from (such as Checking or a card).`
    );
  }
  if (account && account.offBudget) {
    throw new Error(
      `That payment is in "${account.name}", an off-budget account, so it isn't in your budget and there is nothing to spread. ` +
        `Only payments from on-budget accounts can be deferred.`
    );
  }
  return { accounts, categories, txns, prepaid, prepaidName, orig, accountName: account ? account.name : "its account" };
}

function resolveOriginal(input, txns, accounts, prepaidId) {
  if (input.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.date)) {
    throw new Error(`date "${input.date}" isn't a day. Write it as YYYY-MM-DD, for example "2026-10-03".`);
  }
  if (input.transactionId) {
    const t = txns.find((x) => x.id === input.transactionId);
    if (!t) {
      throw new Error(
        `No transaction has the id "${input.transactionId}". Leave transactionId out and give payee and date instead, for example {"payee":"State Farm","date":"2026-10-03","months":12}.`
      );
    }
    return checkPayment(t);
  }
  if (!input.payee || !input.payee.trim()) {
    throw new Error(
      `Say which payment to defer: give payee (as Actual shows it) and date, for example {"payee":"State Farm","date":"2026-10-03","months":12}.`
    );
  }
  const want = input.payee.trim().toLowerCase();
  const pool = txns.filter(
    (t) => t.amount < 0 && !t.transferAccountId && t.accountId !== prepaidId && !(tagOf(t) && !isOriginalNote(t))
  );
  const names = (t) => [t.payeeName, t.importedPayee].filter(Boolean).map((s) => s.toLowerCase());
  let byPayee = pool.filter((t) => names(t).some((n) => n === want));
  if (byPayee.length === 0) byPayee = pool.filter((t) => names(t).some((n) => n.includes(want)));
  if (byPayee.length === 0) {
    const any = txns.filter((t) => names(t).some((n) => n.includes(want)));
    if (any.length && any.every((t) => t.transferAccountId)) {
      throw new Error(
        `Every transaction with "${input.payee}" is a transfer between your accounts, not a payment, so there is nothing to defer. Give the payee of the payment itself, such as "State Farm".`
      );
    }
    if (any.length && any.every((t) => t.amount >= 0 || t.transferAccountId)) {
      throw new Error(
        `Transactions with "${input.payee}" bring money in, and only payments (money going out) can be deferred. Give the payee of a payment, such as "State Farm".`
      );
    }
    throw new Error(
      `No payment to a payee named "${input.payee}". Check the payee's name on the transaction in Actual and try again.`
    );
  }
  const accountName = (id) => (accounts.find((a) => a.id === id) || {}).name || "?";
  const line = (t) => `${t.date} ${money(-t.amount)} to ${payeeLabel(t)} from ${accountName(t.accountId)}`;
  const matches = input.date ? byPayee.filter((t) => t.date === input.date) : byPayee;
  if (matches.length === 0) {
    const near = byPayee.slice(-8).map(line).join("; ");
    throw new Error(
      `No payment to "${input.payee}" on ${input.date}. Payments to it: ${near}. Use one of those dates.`
    );
  }
  if (matches.length > 1) {
    const sameDay = input.date !== undefined;
    const list = matches.slice(-10).map((t) => (sameDay ? `${line(t)} (transactionId "${t.id}")` : line(t))).join("; ");
    throw new Error(
      sameDay
        ? `${matches.length} payments to "${input.payee}" on ${input.date}: ${list}. Give transactionId to pick one.`
        : `${matches.length} payments to "${input.payee}": ${list}. Add date (YYYY-MM-DD) to pick the one to defer.`
    );
  }
  return checkPayment(matches[0]);
}

function checkPayment(t) {
  if (t.transferAccountId) {
    throw new Error(`That transaction is a transfer between your accounts, not a payment, so there is nothing to defer. Pick the payment itself.`);
  }
  if (t.amount >= 0) {
    throw new Error(`That transaction brings money in (${money(t.amount)}). Only payments (money going out) can be deferred.`);
  }
  if (tagOf(t) && !isOriginalNote(t)) {
    throw new Error(`That transaction is one this feature added to Prepaid Expenses. Pick the original payment, in the account you paid from.`);
  }
  return t;
}

async function pickOnlyDeferral(txns) {
  const keys = (await graft.storage.keys()).filter((k) => k.startsWith("deferral:"));
  const open = [];
  for (const k of keys) {
    const r = await graft.storage.get({ key: k });
    if (r && r.state !== "undone") open.push(r);
  }
  if (open.length === 0) return null;
  if (open.length > 1) {
    const list = open.map((r) => `{"payee":"${r.payee}","date":"${r.date}"}`).join(", ");
    throw new Error(`${open.length} payments are deferred. Say which one to undo, with one of: ${list}.`);
  }
  const t = txns.find((x) => x.id === open[0].id);
  if (!t) {
    throw new Error(
      `The deferred payment to ${open[0].payee} on ${open[0].date} is no longer in Actual (was it deleted?). ` +
        `Its rows in Prepaid Expenses carry "[defer:${open[0].id.slice(0, 8)}" in their notes; delete them by hand.`
    );
  }
  return t;
}

// ---------- the plan ----------

function makePlan(ctx, input, categoryId) {
  const months = input.months;
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) {
    throw new Error(`months must be a whole number from 1 to ${MAX_MONTHS}, such as 12 for a yearly payment; got ${months}.`);
  }
  const paidMonth = ctx.orig.date.slice(0, 7);
  const startMonth = input.startMonth === undefined ? paidMonth : input.startMonth;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(startMonth)) {
    throw new Error(`startMonth "${startMonth}" isn't a month. Write it as YYYY-MM, for example "2026-11", or leave it out to start in the month you paid (${paidMonth}).`);
  }
  if (months === 1 && startMonth === paidMonth) {
    throw new Error(`Deferring over 1 month starting in the month you paid changes nothing. Use months of 2 or more, or a later startMonth.`);
  }

  const total = -ctx.orig.amount;
  const base = Math.floor(total / months);
  const extra = total - base * months;
  const day = Number(ctx.orig.date.slice(8, 10));
  const short = ctx.orig.id.slice(0, 8);
  const payee = ctx.orig.payeeName || undefined;
  const label = `${payeeLabel(ctx.orig)} ${ctx.orig.date}`;
  const prepaidName = ctx.prepaid ? ctx.prepaid.name : ctx.prepaidName;

  const rows = [
    {
      label: "in",
      date: ctx.orig.date,
      amount: total,
      categoryId: null,
      payeeName: payee,
      notes: `Paid from ${ctx.accountName} on ${ctx.orig.date}, deferred over ${months} months [defer:${short} in]`,
    },
  ];
  for (let i = 0; i < months; i++) {
    const m = addMonths(startMonth, i);
    const share = base + (i < extra ? 1 : 0);
    rows.push({
      label: `${i + 1}/${months}`,
      date: `${m}-${pad(Math.min(day, daysIn(m)))}`,
      amount: -share,
      categoryId,
      payeeName: payee,
      notes: `Share ${i + 1} of ${months} of ${label} [defer:${short} ${i + 1}/${months}]`,
    });
  }

  const shares = rows.slice(1).map((r) => -r.amount);
  const first = shares[0];
  const rest = shares[shares.length - 1];
  const summary =
    first === rest
      ? `${months} × ${money(first)} a month, ${startMonth} to ${addMonths(startMonth, months - 1)}`
      : `${extra} × ${money(first)} then ${months - extra} × ${money(rest)} a month, ${startMonth} to ${addMonths(startMonth, months - 1)}`;

  return {
    months,
    startMonth,
    rows,
    short,
    summary,
    originalNote: `Deferred over ${months} months through ${prepaidName} [defer:${short} original]`,
  };
}

function describePlan(ctx, plan) {
  const prepaidName = ctx.prepaid ? ctx.prepaid.name : ctx.prepaidName;
  const cat = categoryName(ctx.categories, plan.rows[1].categoryId);
  return {
    message:
      `${money(-ctx.orig.amount)} paid to ${payeeLabel(ctx.orig)} on ${ctx.orig.date} from ${ctx.accountName} would count against ${cat} as ` +
      `${plan.summary}. It moves through your on-budget ${prepaidName} account; ${ctx.accountName}'s balance doesn't change. ` +
      `Run "Defer a payment" with the same input to do it.`,
    payment: { date: ctx.orig.date, payee: payeeLabel(ctx.orig), account: ctx.accountName, amount: money(-ctx.orig.amount), category: cat },
    prepaidAccount: prepaidName,
    monthly: plan.rows.slice(1).map((r) => ({ month: r.date.slice(0, 7), date: r.date, amount: money(-r.amount) })),
    note:
      `This payment adds ${money(-ctx.orig.amount)} to the ${prepaidName} balance, and each monthly share takes its part out on its date, ` +
      `so its part of that balance is back to $0.00 after ${addMonths(plan.startMonth, plan.months - 1)}. ` +
      `Money waiting in ${prepaidName} counts toward what you have available, like any on-budget account.`,
  };
}

// ---------- writing ----------

async function syncRows(ctx, plan) {
  const existing = ctx.txns.filter(
    (t) => t.accountId === ctx.prepaid.id && tagOf(t) && tagOf(t).short === plan.short
  );
  const used = new Set();
  const assigned = plan.rows.map((row) => {
    const hit = existing.find((t) => !used.has(t.id) && tagOf(t).label === row.label);
    if (hit) used.add(hit.id);
    return hit;
  });
  // Rows left over from an undone or interrupted deferral are reused before adding new ones.
  for (let i = 0; i < plan.rows.length; i++) {
    if (assigned[i]) continue;
    const spare = existing.find((t) => !used.has(t.id));
    if (spare) {
      used.add(spare.id);
      assigned[i] = spare;
    }
  }

  for (let i = 0; i < plan.rows.length; i++) {
    const row = plan.rows[i];
    const t = assigned[i];
    if (!t) {
      // cleared: true, as transactions.add did by default before 2.0.0.
      const add = { accountId: ctx.prepaid.id, date: row.date, amount: row.amount, notes: row.notes, cleared: true };
      if (row.payeeName) add.payee = row.payeeName;
      if (row.categoryId) add.categoryId = row.categoryId;
      await graft.transactions.create(add);
      continue;
    }
    if (t.date === row.date && t.amount === row.amount && (t.categoryId || null) === row.categoryId && t.notes === row.notes) continue;
    const update = { id: t.id, date: row.date, amount: row.amount, notes: row.notes, categoryId: row.categoryId || null };
    if (t.payeeId !== ctx.orig.payeeId && ctx.orig.payeeId) update.payeeId = ctx.orig.payeeId;
    await graft.transactions.update(update);
  }

  // Tagged rows the plan didn't need (a shorter redo) are set to $0.00.
  const label = `${payeeLabel(ctx.orig)} ${ctx.orig.date}`;
  for (const t of existing) {
    if (used.has(t.id) || (tagOf(t).label === "undone" && t.amount === 0)) continue;
    await graft.transactions.update({
      id: t.id,
      amount: 0,
      categoryId: null,
      notes: `Deferral of ${label} undone; this $0.00 row can be deleted [defer:${plan.short} undone]`,
    });
  }
}

async function checkRows(ctx, plan) {
  const now = await graft.transactions.list({ from: "1900-01-01", to: "2999-12-31", accountId: ctx.prepaid.id });
  const live = now.filter((t) => tagOf(t) && tagOf(t).short === plan.short && tagOf(t).label !== "undone");
  const net = live.reduce((s, t) => s + t.amount, 0);
  const shares = live.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0);
  const ok = live.length === plan.rows.length && net === 0 && shares === -ctx.orig.amount;
  if (!ok) {
    throw new Error(
      `After deferring, ${ctx.prepaid.name} has ${live.length} rows for this payment (expected ${plan.rows.length}) netting ${money(net)} (expected $0.00). ` +
        `Run "Defer a payment" again with the same input to finish, or "Undo a deferral" to put it back.`
    );
  }
  return `${live.length} rows in ${ctx.prepaid.name}: ${money(-ctx.orig.amount)} in, ${plan.months} shares out, netting $0.00`;
}

// ---------- small helpers ----------

function recordKey(id) {
  return `deferral:${id}`;
}

async function getRecord(id) {
  return graft.storage.get({ key: recordKey(id) });
}

function alreadyMessage(ctx, record) {
  return (
    `The payment to ${payeeLabel(ctx.orig)} on ${ctx.orig.date} is already deferred over ${record.months} months from ${record.startMonth}; nothing changed. ` +
    `To defer it differently, run "Undo a deferral" first, then "Defer a payment" again.`
  );
}

function missingAccountMessage(name) {
  return (
    `There is no account named "${name}". In Actual, add an on-budget account named "${name}" with a starting balance of 0 ` +
    `(this feature can't create accounts), then run this again. To use an account with another name, give it as prepaidAccount.`
  );
}

function tagOf(t) {
  const m = TAG.exec(t.notes || "");
  return m ? { short: m[1], label: m[2] } : null;
}

function isOriginalNote(t) {
  const tag = tagOf(t);
  return tag && tag.label === "original";
}

function joinNotes(notes, add) {
  const base = stripDeferNote(notes);
  return base ? `${base} · ${add}` : add;
}

function stripDeferNote(notes) {
  return (notes || "").replace(/\s*·?\s*Deferred over \d+ months through [^\[]*\[defer:[0-9A-Za-z]{1,8} original\]/, "").trim();
}

function payeeLabel(t) {
  return t.payeeName || t.importedPayee || "(no payee)";
}

function categoryName(categories, id) {
  const c = categories.find((x) => x.id === id);
  return c ? c.name : "no category";
}

function money(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}$${dollars}.${pad(abs % 100)}`;
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function addMonths(ym, k) {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7)) - 1 + k;
  return `${y + Math.floor(m / 12)}-${pad((m % 12) + 1)}`;
}

function daysIn(ym) {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7));
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}