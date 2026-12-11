// Issue #9400: tell the user when something in the budget needs attention.
// A feature can't set the app icon badge or show a Settings page, so this one
// does the part it can: it works out the "badge count" (overspent categories,
// a negative To Budget, uncategorized transactions) and pushes a phone
// notification through ntfy.sh, once per problem, at an hour the user picks.

export const name = "Attention alerts";

export const needs = ["budget.month", "accounts.list", "categories.list", "transactions.list"];

export const network = ["ntfy.sh"];

export const secrets = ["ntfy"];

const SETTINGS = "settings";
const NOTIFIED = "notified";
const LOOKBACK_DAYS = 90;
const TOPIC_RE = /^[-_A-Za-z0-9]{1,64}$/;

const DEFAULTS = {
  enabled: true,
  topic: null,
  useToken: true,
  hour: 9,
  quietAfter: 21,
  overspent: true,
  toBudget: true,
  uncategorized: true,
  imports: true,
  appUrl: null,
};

const money = (cents) => {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}$${whole}.${String(abs % 100).padStart(2, "0")}`;
};

const daysBefore = (day, n) => {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
};

async function loadSettings() {
  const saved = await graft.storage.get({ key: SETTINGS });
  return saved ? { ...DEFAULTS, ...saved } : null;
}

async function requireSettings() {
  const settings = await loadSettings();
  if (!settings) {
    throw new Error('Attention alerts are not set up yet. Run "Set up attention alerts" with your ntfy topic, for example { "topic": "my-budget-alerts" }.');
  }
  return settings;
}

// Everything that needs attention right now, each with a stable key so the
// same problem is only ever announced once.
async function findItems(settings, today) {
  const items = [];
  if (settings.overspent || settings.toBudget) {
    const budget = await graft.budget.month({ month: today.month });
    if (settings.toBudget && budget.toBudget < 0) {
      items.push({
        key: `tobudget:${today.month}`,
        kind: "To Budget",
        text: `To Budget is ${money(budget.toBudget)} for ${today.month}: you have budgeted more than you have.`,
      });
    }
    if (settings.overspent) {
      const income = new Set((await graft.categories.list()).filter((c) => c.isIncome).map((c) => c.id));
      for (const c of budget.categories) {
        if (income.has(c.id) || c.balance >= 0) continue;
        items.push({
          key: `overspent:${today.month}:${c.id}`,
          kind: "Overspent",
          text: `${c.name} is overspent by ${money(-c.balance)} in ${today.month}.`,
        });
      }
    }
  }
  if (settings.uncategorized) {
    for (const t of await uncategorized(today, null)) {
      items.push(uncategorizedItem(t));
    }
  }
  return items;
}

async function uncategorized(today, onlyIds) {
  const onBudget = new Map((await graft.accounts.list()).filter((a) => !a.offBudget && !a.closed).map((a) => [a.id, a.name]));
  const txns = await graft.transactions.list({ from: daysBefore(today.day, LOOKBACK_DAYS), to: today.day });
  return txns
    .filter((t) => onBudget.has(t.accountId) && !t.categoryId && !t.transferAccountId)
    .filter((t) => !onlyIds || onlyIds.has(t.id))
    .map((t) => ({ ...t, accountName: onBudget.get(t.accountId) }));
}

function uncategorizedItem(t) {
  const payee = t.payeeName || t.importedPayee || "unknown payee";
  return {
    key: `uncategorized:${t.id}`,
    kind: "Uncategorized",
    text: `${t.date} ${payee} ${money(t.amount)} in ${t.accountName} has no category.`,
  };
}

async function send(settings, title, lines, priority) {
  const headers = { Title: title, Tags: "moneybag" };
  if (priority) headers.Priority = priority;
  if (settings.appUrl) headers.Click = settings.appUrl;
  const request = { url: `https://ntfy.sh/${settings.topic}`, method: "POST", headers, body: lines.join("\n") };
  if (settings.useToken) request.secret = "ntfy";
  let res;
  try {
    res = await graft.net.fetch(request);
  } catch (err) {
    throw new Error(`Couldn't reach ntfy.sh: ${err.message}. If it is about the token, store your ntfy token in Actual's settings and grant "secret:ntfy", or run "Set up attention alerts" with { "useToken": false } for a public topic. If it is about the network, grant "net:ntfy.sh".`);
  }
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403
      ? (settings.useToken
        ? "ntfy refused your token for this topic. Check the token stored in Actual's settings is current and allowed to publish to this topic, or pick another topic."
        : 'ntfy refused the topic without a token. Store your ntfy token in Actual\'s settings and run "Set up attention alerts" with { "useToken": true }.')
      : res.status === 429
        ? "ntfy is rate limiting this topic; alerts will try again at the next check."
        : "Check the topic name, then try \"Send a test alert\".";
    throw new Error(`ntfy.sh answered ${res.status}. ${hint}`);
  }
}

// Remember what was announced. Problems that went away are forgotten, so if
// they come back they are announced again.
async function announce(settings, items, { activeKeys, title }) {
  const notified = (await graft.storage.get({ key: NOTIFIED })) || {};
  const fresh = items.filter((i) => !notified[i.key]);
  if (fresh.length) {
    const lines = fresh.slice(0, 10).map((i) => `- ${i.text}`);
    if (fresh.length > 10) lines.push(`...and ${fresh.length - 10} more.`);
    const already = activeKeys ? activeKeys.filter((k) => notified[k]).length : 0;
    if (already) lines.push(`(${already} earlier ${already === 1 ? "item is" : "items are"} still open.)`);
    const urgent = fresh.some((i) => i.kind !== "Uncategorized");
    await send(settings, title(fresh.length), lines, urgent ? "high" : undefined);
  }
  const day = (await graft.time.now()).day;
  for (const i of fresh) notified[i.key] = day;
  if (activeKeys) {
    const active = new Set(activeKeys);
    for (const k of Object.keys(notified)) if (!active.has(k)) delete notified[k];
  }
  await graft.storage.set({ key: NOTIFIED, value: notified });
  return fresh;
}

async function digest(settings, today) {
  const items = await findItems(settings, today);
  const fresh = await remembering(() => announce(settings, items, {
    activeKeys: items.map((i) => i.key),
    title: (n) => `Actual: ${items.length} ${items.length === 1 ? "thing needs" : "things need"} attention`,
  }));
  await graft.storage.set({ key: "lastDigest", value: today.day });
  return { open: items.length, announced: fresh.length };
}

// A failed send is kept so "What needs attention" can show it: scheduled
// alerts have no one watching when they fail.
async function remembering(work) {
  try {
    const result = await work();
    await graft.storage.delete({ key: "lastError" });
    return result;
  } catch (err) {
    const { at } = await graft.time.now();
    await graft.storage.set({ key: "lastError", value: { at, message: err.message } });
    throw err;
  }
}

// graft.time.now() gives the local day, but its "at" is UTC and there is no
// local hour, and the sandbox has no Intl. The every.hour payload does carry
// the local hour, so each one records the UTC offset; this uses the latest.
// Null means no every.hour has fired yet (the first hour after install).
async function localHour(now) {
  const offset = await graft.storage.get({ key: "utcOffsetHours" });
  if (offset === null) return null;
  return (new Date(now.at).getUTCHours() + offset + 24) % 24;
}

const inActiveHours = (settings, hour) => hour >= settings.hour && hour < settings.quietAfter;

function checkHour(name, value) {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 0 || value > 23) {
    throw new Error(`${name} must be a whole hour from 0 to 23 in your own time zone, for example 9 for 9 am; got ${JSON.stringify(value)}.`);
  }
}

export const commands = {
  "Set up attention alerts": {
    does: "Choose your ntfy topic, which alerts you want, and the hour of the day they arrive. Run it again to change any setting; leave out what you don't want to change.",
    input: {
      topic: "string?",
      useToken: "boolean?",
      hour: "number?",
      quietAfter: "number?",
      overspent: "boolean?",
      toBudget: "boolean?",
      uncategorized: "boolean?",
      imports: "boolean?",
      appUrl: "string?",
      enabled: "boolean?",
    },
    run: async (input) => {
      const current = (await loadSettings()) || { ...DEFAULTS };
      const next = { ...current, ...input };
      if (!next.topic) {
        throw new Error('Pick an ntfy topic, for example { "topic": "my-budget-alerts" }, and subscribe to it in the ntfy app on your phone. Use a hard-to-guess name: anyone who knows a public topic can read it.');
      }
      if (!TOPIC_RE.test(next.topic)) {
        throw new Error(`The topic "${next.topic}" won't work on ntfy.sh: use 1 to 64 letters, digits, "-" or "_", for example "my-budget-alerts".`);
      }
      checkHour("hour", input.hour);
      checkHour("quietAfter", input.quietAfter);
      if (next.quietAfter <= next.hour) {
        throw new Error(`quietAfter (${next.quietAfter}) must be later than hour (${next.hour}): alerts arrive from "hour" until "quietAfter", for example { "hour": 9, "quietAfter": 21 }.`);
      }
      if (next.appUrl && !/^https?:\/\//.test(next.appUrl)) {
        throw new Error(`appUrl must be the web address you open Actual at, starting with https://, for example "https://actual.example.com"; got "${next.appUrl}".`);
      }
      await graft.storage.set({ key: SETTINGS, value: next });
      const { timeZone } = await graft.time.now();
      const on = ["overspent", "toBudget", "uncategorized", "imports"].filter((k) => next[k]);
      return {
        saved: next,
        summary: next.enabled
          ? `Alerts go to ntfy topic "${next.topic}" once a day at ${next.hour}:00 (${timeZone}), and for new bank imports between ${next.hour}:00 and ${next.quietAfter}:00. Watching: ${on.join(", ") || "nothing (turn a type on)"}. Each problem is announced once.`
          : "Alerts are paused. Run this again with { \"enabled\": true } to resume.",
        next: 'Run "Send a test alert" to check your phone gets it.',
      };
    },
  },

  "What needs attention": {
    does: "List what needs attention right now (the badge count), without sending anything.",
    run: async () => {
      const settings = (await loadSettings()) || { ...DEFAULTS };
      const today = await graft.time.now();
      const items = await findItems(settings, today);
      const notified = (await graft.storage.get({ key: NOTIFIED })) || {};
      const lastError = await graft.storage.get({ key: "lastError" });
      return {
        setUp: Boolean(await loadSettings()),
        count: items.length,
        ...(lastError ? { lastAlertFailed: lastError } : {}),
        items: items.map((i) => ({ kind: i.kind, text: i.text, alreadySent: Boolean(notified[i.key]) })),
      };
    },
  },

  "Send a test alert": {
    does: "Send one test notification to your ntfy topic.",
    run: async () => {
      const settings = await requireSettings();
      await send(settings, "Actual: test alert", ["Attention alerts are working. You'll hear from Actual when something needs attention."]);
      return { sent: true, topic: settings.topic };
    },
  },

  "Check now": {
    does: "Check the budget now and send an alert for anything new, instead of waiting for the daily check.",
    run: async () => {
      const settings = await requireSettings();
      return digest(settings, await graft.time.now());
    },
  },
};

export const on = {
  // The daily round-up. Runs at the first hourly tick at or after the chosen
  // hour, so a day the app was down until later still gets one, but never
  // inside quiet hours.
  "every.hour": async ({ at, day, month, hour }) => {
    const offset = (Number(hour) - new Date(at).getUTCHours() + 36) % 24 - 12;
    await graft.storage.set({ key: "utcOffsetHours", value: offset });
    const settings = await loadSettings();
    if (!settings || !settings.enabled) return;
    const h = Number(hour);
    if (!inActiveHours(settings, h)) return;
    if ((await graft.storage.get({ key: "lastDigest" })) === day) return;
    const result = await digest(settings, { day, month });
    console.log(`daily check ${day} ${hour}:00: ${result.open} open, ${result.announced} announced`);
  },

  // New bank transactions that need a category: tell the user now, unless it
  // is quiet hours, in which case the next daily round-up picks them up.
  "transactions.imported": async ({ accountName, transactions }) => {
    const settings = await loadSettings();
    if (!settings || !settings.enabled || !settings.imports || !settings.uncategorized) return;
    const now = await graft.time.now();
    const hour = await localHour(now);
    const ids = new Set(transactions.map((t) => t.id));
    const items = (await uncategorized(now, ids)).map(uncategorizedItem);
    if (!items.length) return;
    // Until the first every.hour tells us the local hour, the user has only
    // just installed this, so they are awake: send rather than hold.
    if (hour !== null && !inActiveHours(settings, hour)) {
      console.log(`${items.length} new uncategorized from ${accountName}; quiet hours, holding for the daily check`);
      return;
    }
    await remembering(() => announce(settings, items, {
      activeKeys: null,
      title: (n) => `Actual: ${n} new ${n === 1 ? "transaction needs" : "transactions need"} a category`,
    }));
  },
};
