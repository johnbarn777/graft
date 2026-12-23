export const name = "Bookmark reminders";

export const needs = [
  "bookmarks.list",
  "bookmarks.get",
  "bookmarks.create",
  "bookmarks.update",
  "bookmarks.updateTags",
  "tags.list",
];

// How it is stored
//   "r_2027-01-05T09:00_<bookmarkId>" -> { title }   one waiting reminder
//   "n_<noteId>" -> 1                                a "due" note not cleared yet
//   "batch" -> [reminder keys]                       announced, but not finished
// The time is a wall-clock time in the user's own time zone, so "9:00" stays 9:00 when the clocks
// change. Each reminder has its own key, so setting one while others fall due can't lose any.
// Karakeep wakes features on the hour, so reminders are always on a whole hour.

const TAG = "⏰ Reminder due";
const MAX_WAITING = 200;
const PER_HOUR = 100;
const DAY_MS = 86400000;
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december"];
const NUMBERS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10 };
const EXAMPLES = 'Try "next Tuesday at 9", "in 3 days", "tomorrow at 6pm" or "2027-01-05 14:00".';

const pad = (n) => String(n).padStart(2, "0");
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// Days and hours are counted on a plain calendar (UTC arithmetic on wall-clock values).
const dayMs = (day) => Date.parse(day + "T00:00:00Z");
const wall = (ms) => new Date(ms).toISOString().slice(0, 16);
const addDays = (day, n) => wall(dayMs(day) + n * DAY_MS).slice(0, 10);
const weekday = (day) => new Date(dayMs(day)).getUTCDay();

function realDay(y, m, d) {
  const day = `${y}-${pad(m)}-${pad(d)}`;
  const ms = dayMs(day);
  if (Number.isNaN(ms) || wall(ms).slice(0, 10) !== day) throw new Error(`${day} isn't a real date.`);
  return day;
}

function addMonths(day, n) {
  const [y, m, d] = day.split("-").map(Number);
  const index = y * 12 + m - 1 + n;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return realDay(year, month, Math.min(d, last));
}

function show(at) {
  const day = at.slice(0, 10);
  const cap = (s) => s[0].toUpperCase() + s.slice(1, 3);
  return `${cap(DAYS[weekday(day)])} ${Number(day.slice(8))} ${cap(MONTHS[Number(day.slice(5, 7)) - 1])} ${day.slice(0, 4)}, ${at.slice(11)}`;
}

const nowWall = (t) => `${t.day}T${t.hour}:00`;

function parseTime(text) {
  if (!text) return null;
  if (text === "noon" || text === "midday") return [12, 0];
  if (text === "midnight") throw new Error('"midnight" could be either end of the day. Say 00:00 or 23:00.');
  const m = /^(\d{1,2})(?:[:.](\d{2}))? ?(am|pm)?$/.exec(text);
  if (!m) return undefined;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  if (m[3]) {
    if (h < 1 || h > 12) throw new Error(`"${text}" isn't a time. ${EXAMPLES}`);
    h = (h % 12) + (m[3] === "pm" ? 12 : 0);
  }
  if (h > 23 || min > 59) throw new Error(`"${text}" isn't a time. ${EXAMPLES}`);
  return [h, min];
}

// Turns the user's words into a wall-clock hour, "YYYY-MM-DDTHH:00", and refuses the past.
function parseWhen(input, now) {
  const today = now.day;
  const said = input.trim().toLowerCase().replace(/,/g, " ").replace(/\s+/g, " ")
    .replace(/\b([ap])\.m\.?/g, "$1m");
  const unclear = () => new Error(`I can't tell when "${cut(input.trim(), 60)}" is. ${EXAMPLES}`);
  if (!said) throw new Error(`Say when. ${EXAMPLES}`);

  const count = "(\\d{1,4}|" + Object.keys(NUMBERS).join("|") + ")";
  let m = new RegExp(`^in ${count} (minute|min|hour|hr)s?$`).exec(said);
  if (m) {
    if (m[2].startsWith("min")) {
      throw new Error('Karakeep wakes reminders on the hour, so minutes don\'t work. Try "in 1 hour".');
    }
    const n = NUMBERS[m[1]] || Number(m[1]);
    if (n < 1) throw new Error('That\'s now. Try "in 1 hour".');
    const nearest = Number(now.at.slice(14, 16)) >= 30 ? 1 : 0;
    return { at: wall(Date.parse(nowWall(now) + ":00Z") + (n + nearest) * 3600000), rounded: true };
  }

  // Split "<day> at <time>", "<day> <time>" or just one of them.
  let dayText = said;
  let time = null;
  const at = /^(.*?) ?\bat (.+)$/.exec(said);
  const first = /^(?:at )?(\d{1,2}(?::\d{2})? ?[ap]m|\d{1,2}:\d{2}|noon|(?<=^at )\d{1,2}(?= on ))(?: on)? (.+)$/.exec(said);
  const iso = /^(\d{4}-\d{2}-\d{2})t(\d{2}:\d{2})(?::00)?$/.exec(said);
  const loose = /^(.*?) ?\b(\d{1,2}:\d{2}(?: ?[ap]m)?|\d{1,2} ?[ap]m|noon|midday|midnight)$/.exec(said);
  if (iso) {
    dayText = iso[1];
    time = parseTime(iso[2]);
  } else if (first) {
    dayText = first[2];
    time = parseTime(first[1]);
  } else if (at) {
    dayText = at[1];
    time = parseTime(at[2]);
    if (!time) throw unclear();
  } else if (loose) {
    dayText = loose[1];
    time = parseTime(loose[2]);
  }
  dayText = dayText.replace(/^on /, "");
  // "Tuesday 5 January": the weekday has to agree with the date.
  let namedDay = null;
  const both = /^([a-z]{3,9}) (\d.*|[a-z]+ \d.*)$/.exec(dayText);
  if (both && DAYS.some((d) => d === both[1] || d.slice(0, 3) === both[1])) {
    namedDay = DAYS.findIndex((d) => d.startsWith(both[1].slice(0, 3)));
    dayText = both[2];
  }
  const evening = { tonight: ["today", 20], "this evening": ["today", 18], "this afternoon": ["today", 15] };
  const part = /^(.*?) ?(morning|afternoon|evening|night)$/.exec(dayText);
  if (evening[dayText]) {
    if (!time) time = [evening[dayText][1], 0];
    else if (time[0] < 12) throw new Error(`"${cut(input.trim(), 60)}" is unclear. Say the hour like 20:00 or 8pm.`);
    dayText = "today";
  } else if (part && part[1]) {
    if (time && time[0] < 12 && part[2] !== "morning") {
      throw new Error(`"${cut(input.trim(), 60)}" is unclear. Say the hour like 20:00 or 8pm.`);
    }
    if (!time) time = [{ morning: 9, afternoon: 15, evening: 18, night: 20 }[part[2]], 0];
    dayText = part[1] === "this" ? "today" : part[1];
  }
  const [h, min] = time || [9, 0];
  const place = (day) => wall(dayMs(day) + (h + (min ? 1 : 0)) * 3600000);

  let day;
  if (dayText === "" && time) {
    day = place(today) > nowWall(now) ? today : addDays(today, 1);
  } else if (dayText === "today") day = today;
  else if (dayText === "tomorrow") day = addDays(today, 1);
  else if (dayText === "the day after tomorrow" || dayText === "day after tomorrow") day = addDays(today, 2);
  else if (dayText === "next week") day = addDays(today, 7);
  else if (dayText === "next month") day = addMonths(today, 1);
  else if ((m = new RegExp(`^in ${count} (day|week|month|year)s?$`).exec(dayText))) {
    const n = NUMBERS[m[1]] || Number(m[1]);
    if (m[2] === "day") day = addDays(today, n);
    else if (m[2] === "week") day = addDays(today, n * 7);
    else day = addMonths(today, m[2] === "month" ? n : n * 12);
  } else if ((m = /^(next |this )?([a-z]{3,9})$/.exec(dayText)) &&
      DAYS.some((d) => d === m[2] || d.slice(0, 3) === m[2] || (m[2].length > 3 && d.startsWith(m[2])))) {
    const ahead = (DAYS.findIndex((d) => d.startsWith(m[2].slice(0, 3))) - weekday(today) + 7) % 7;
    day = addDays(today, ahead);
    if (ahead === 0 && (m[1] === "next " || place(day) <= nowWall(now))) day = addDays(today, 7);
  } else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(dayText))) {
    day = realDay(m[1], m[2], m[3]);
  } else if (/^\d{1,2}[/.-]\d{1,2}/.test(dayText)) {
    throw new Error(`"${dayText}" could be two different days. Write it like 2027-01-05 or 5 January.`);
  } else {
    const word = /^(\d{1,2})(?:st|nd|rd|th)? (?:of )?([a-z]+)(?: (\d{4}))?$/.exec(dayText);
    const flip = /^([a-z]+) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/.exec(dayText);
    const [d, mon, y] = word ? word.slice(1) : flip ? [flip[2], flip[1], flip[3]] : [];
    const index = mon && mon.length >= 3 ? MONTHS.findIndex((x) => x.startsWith(mon) || (mon === "sept" && x === "september")) : -1;
    if (index < 0) throw unclear();
    if (y) day = realDay(y, index + 1, d);
    else {
      // The next such date: 29 February may be up to eight years away.
      for (let year = Number(today.slice(0, 4)), i = 0; i < 9 && !day; i++) {
        try {
          const candidate = realDay(year + i, index + 1, d);
          if (place(candidate) > nowWall(now)) day = candidate;
        } catch { continue; }
      }
      if (!day) throw new Error(`"${dayText}" isn't a real date.`);
    }
  }

  if (namedDay !== null && weekday(day) !== namedDay) {
    const name = DAYS[weekday(day)];
    throw new Error(`${day} is a ${name[0].toUpperCase()}${name.slice(1)}. Check the day or the date.`);
  }
  const result = place(day);
  if (result <= nowWall(now)) {
    throw new Error(`${show(result)} has already passed. Pick a later time. ${EXAMPLES}`);
  }
  if (result.slice(0, 10) > addMonths(today, 120)) throw new Error(`${show(result)} is more than 10 years away. Check the date.`);
  return { at: result, rounded: min > 0 };
}

const titleOf = (b) => cut((b.title || b.url || "Untitled bookmark").replace(/\s+/g, " ").trim() || "Untitled bookmark", 120);

async function getOrNull(bookmarkId) {
  try {
    return await graft.bookmarks.get({ bookmarkId });
  } catch (e) {
    if (/not found/i.test(e.message)) return null;
    throw e;
  }
}

const reminderKey = (at, id) => `r_${at}_${id}`;

async function waiting() {
  const keys = (await graft.storage.keys()).filter((k) => k.startsWith("r_")).sort();
  return keys.map((key) => {
    const [, at, bookmarkId] = key.split("_");
    return { key, at, bookmarkId };
  });
}

// An id, or an address or text holding one.
const idsIn = (text) => text.match(/\b[a-z0-9]{24}\b/g) || [];

function pick(text, items, what) {
  const want = text.trim().toLowerCase();
  const exact = items.filter((b) => (b.title || "").trim().toLowerCase() === want || (b.url || "").toLowerCase() === want);
  const found = exact.length ? exact : items.filter((b) =>
    (b.title || "").toLowerCase().includes(want) || (b.url || "").toLowerCase().includes(want));
  if (found.length > 1) {
    const some = found.slice(0, 5).map((b) => `"${titleOf(b)}" (${b.id})`).join(", ");
    throw new Error(`${found.length} ${what} match "${cut(text.trim(), 60)}". Use more of the title, or the id in brackets: ${some}${found.length > 5 ? ", …" : ""}`);
  }
  return found[0] || null;
}

async function findBookmark(text) {
  if (!text.trim()) throw new Error("Say which bookmark: part of its title, its web address or its id.");
  for (const id of idsIn(text).slice(0, 3)) {
    const b = await getOrNull(id);
    if (b) return b;
  }
  const all = [];
  let cursor = null;
  do {
    const page = await graft.bookmarks.list({ limit: 100, cursor });
    all.push(...page.bookmarks);
    cursor = page.nextCursor;
  } while (cursor);
  // The notes this feature writes repeat bookmark titles, so they aren't candidates.
  const notes = new Set((await graft.storage.keys()).filter((k) => k.startsWith("n_")).map((k) => k.slice(2)));
  const mine = all.filter((b) => !notes.has(b.id));
  const b = pick(text, mine.filter((x) => !x.archived), "bookmarks") || pick(text, mine, "archived bookmarks");
  if (!b) throw new Error(`No bookmark matches "${cut(text.trim(), 60)}". Use part of its title, its web address or its id.`);
  return b;
}

// Finds one waiting reminder, for moving or cancelling.
async function findReminder(text, from, now) {
  if (!text.trim()) throw new Error("Say which bookmark's reminder: part of its title, or its id.");
  const all = await waiting();
  if (!all.length) return { none: "You have no reminders waiting." };
  const ids = idsIn(text);
  let id = all.map((r) => r.bookmarkId).find((x) => ids.includes(x));
  if (!id) {
    const seen = new Map();
    for (const r of all) {
      if (seen.has(r.bookmarkId)) continue;
      const saved = await graft.storage.get({ key: r.key });
      const live = await getOrNull(r.bookmarkId);
      seen.set(r.bookmarkId, { id: r.bookmarkId, title: live ? titleOf(live) : saved ? saved.title : "", url: live && live.url });
    }
    const hit = pick(text, [...seen.values()], "bookmarks with reminders");
    if (!hit) return { none: `No reminder is waiting for "${cut(text.trim(), 60)}". "Upcoming reminders" lists them all.` };
    id = hit.id;
  }
  let mine = all.filter((r) => r.bookmarkId === id);
  if (from && from.trim()) {
    const listed = mine.find((r) => [r.at, r.at.replace("T", " "), show(r.at)].includes(from.trim()));
    const at = listed ? listed.at : parseWhen(from, now).at;
    const times = mine.map((r) => show(r.at)).join("; ");
    mine = mine.filter((r) => r.at === at);
    if (!mine.length) throw new Error(`That bookmark has no reminder at ${show(at)}. It has: ${times}.`);
  }
  if (mine.length > 1) return { many: mine };
  const saved = await graft.storage.get({ key: mine[0].key });
  return { one: { ...mine[0], title: saved ? saved.title : "that bookmark" } };
}

async function untag(b) {
  if (!b.tags.some((t) => t.name === TAG)) return false;
  await graft.bookmarks.updateTags({ bookmarkId: b.id, detach: [TAG] });
  return true;
}

const hourNote = (when) => (when.rounded ? " (reminders come on the hour)" : "");

async function finishBatch() {
  const batch = await graft.storage.get({ key: "batch" });
  if (!batch) return;
  const still = new Set(await graft.storage.keys());
  for (const key of batch) {
    if (!still.has(key)) continue;
    try {
      await graft.bookmarks.updateTags({ bookmarkId: key.split("_")[2], attach: [TAG] });
    } catch (e) {
      console.log(`Announced, but couldn't tag ${key}: ${e.message}`);
    }
    await graft.storage.delete({ key });
  }
  await graft.storage.delete({ key: "batch" });
}

async function deliver(now) {
  // A run that was cut short after its note was saved is finished first, without a second note.
  await finishBatch();
  const due = (await waiting()).filter((r) => r.at <= nowWall(now));
  const ready = [];
  for (const r of due) {
    if (ready.length === PER_HOUR) break;
    let b;
    try {
      b = await getOrNull(r.bookmarkId);
    } catch (e) {
      console.log(`Couldn't read ${r.bookmarkId}, trying again next hour: ${e.message}`);
      continue;
    }
    if (!b || b.archived) {
      await graft.storage.delete({ key: r.key });
      console.log(`Dropped the reminder for ${r.bookmarkId}: ${b ? "archived" : "deleted"}.`);
      continue;
    }
    ready.push({ ...r, title: titleOf(b), url: b.url });
  }
  if (!ready.length) return;

  const items = new Map();
  for (const r of ready) items.set(r.bookmarkId, r);
  const list = [...items.values()];
  const left = due.length > ready.length && ready.length === PER_HOUR;
  const lines = list.map((r) =>
    `- ${r.title}${r.url && r.url.length <= 300 ? `\n  ${r.url}` : ""}\n  You asked for ${show(r.at)}.`);
  const text = [
    list.length === 1 ? "You asked to be reminded of this:" : "You asked to be reminded of these:",
    "", ...lines, "",
    ...(left ? ["More are due, and come in the next hour.", ""] : []),
    `Each one has the tag "${TAG}". Archive this note when you've seen it, or run "Clear due reminders".`,
  ].join("\n");
  const note = await graft.bookmarks.create({
    title: list.length === 1 ? `⏰ Reminder: ${list[0].title}` : `⏰ ${list.length} reminders due`,
    text,
  });
  await graft.storage.set({ key: "batch", value: ready.map((r) => r.key) });
  await graft.storage.set({ key: `n_${note.id}`, value: 1 });
  await graft.bookmarks.updateTags({ bookmarkId: note.id, attach: [TAG] });
  await finishBatch();
}

async function dropFor(bookmarkId) {
  for (const r of await waiting()) {
    if (r.bookmarkId === bookmarkId) await graft.storage.delete({ key: r.key });
  }
  await graft.storage.delete({ key: `n_${bookmarkId}` });
}

export const commands = {
  "Remind me": {
    does: 'Brings a bookmark back at a time you choose. bookmark: part of its title, its web address or its id. when: "next Tuesday at 9", "in 3 days", "tomorrow at 6pm", "2027-01-05 14:00". Without a time it\'s 09:00. Reminders come on the hour.',
    input: { bookmark: "string", when: "string" },
    run: async ({ bookmark, when }) => {
      const now = await graft.time.now();
      const time = parseWhen(when, now);
      const b = await findBookmark(bookmark);
      const title = titleOf(b);
      if (b.archived) throw new Error(`"${title}" is archived, so its reminder would never come. Unarchive it first.`);
      const all = await waiting();
      const key = reminderKey(time.at, b.id);
      if (all.some((r) => r.key === key)) return { message: `You already have that reminder: "${title}", ${show(time.at)}.` };
      if (all.length >= MAX_WAITING) throw new Error(`${MAX_WAITING} reminders are waiting, the most this feature keeps. Cancel one first.`);
      await graft.storage.set({ key, value: { title } });
      await untag(b);
      const others = all.filter((r) => r.bookmarkId === b.id).map((r) => show(r.at));
      return {
        message: `I'll remind you of "${title}" on ${show(time.at)}${hourNote(time)}.` +
          (others.length ? ` It also has a reminder on ${others.join("; ")}.` : ""),
        bookmarkId: b.id,
        at: time.at,
        timeZone: now.timeZone,
      };
    },
  },

  "Upcoming reminders": {
    does: "Lists the reminders that are waiting, soonest first.",
    input: {},
    run: async () => {
      const now = await graft.time.now();
      const all = await waiting();
      if (!all.length) return { message: "You have no reminders waiting." };
      const reminders = [];
      for (const r of all) {
        const b = await getOrNull(r.bookmarkId);
        if (!b) continue;
        const entry = { when: show(r.at), title: titleOf(b), bookmarkId: r.bookmarkId };
        if (b.archived) entry.note = "Archived: no reminder unless you unarchive it first.";
        else if (r.at <= nowWall(now)) entry.note = "Due: it comes within the hour.";
        reminders.push(entry);
      }
      const n = reminders.length;
      return { message: n ? `${n} reminder${n === 1 ? "" : "s"} waiting (${now.timeZone} time).` : "You have no reminders waiting.", reminders };
    },
  },

  "Move a reminder": {
    does: 'Changes when a reminder comes. to: the new time, like "next Friday at 14:00". from: its time now, needed only when the bookmark has several.',
    input: { bookmark: "string", to: "string", from: "string?" },
    run: async ({ bookmark, to, from }) => {
      const now = await graft.time.now();
      const time = parseWhen(to, now);
      const found = await findReminder(bookmark, from, now);
      if (found.none) throw new Error(`${found.none} To set a new one, use "Remind me".`);
      if (found.many) throw new Error(`That bookmark has ${found.many.length} reminders. Say which in "from": ${found.many.map((r) => r.at.replace("T", " ")).join(", ")}.`);
      const r = found.one;
      if (r.at === time.at) return { message: `The reminder for "${r.title}" is already on ${show(r.at)}.` };
      const b = await getOrNull(r.bookmarkId);
      if (!b) {
        await graft.storage.delete({ key: r.key });
        return { message: `"${r.title}" was deleted, so its reminder is gone too.` };
      }
      await graft.storage.set({ key: reminderKey(time.at, r.bookmarkId), value: { title: titleOf(b) } });
      await graft.storage.delete({ key: r.key });
      return {
        message: `Moved "${titleOf(b)}" from ${show(r.at)} to ${show(time.at)}${hourNote(time)}.` +
          (b.archived ? " It's archived, so unarchive it before then or the reminder won't come." : ""),
        bookmarkId: r.bookmarkId,
        at: time.at,
      };
    },
  },

  "Cancel a reminder": {
    does: "Cancels a waiting reminder. The bookmark stays. from: its time, needed only when the bookmark has several.",
    input: { bookmark: "string", from: "string?" },
    run: async ({ bookmark, from }) => {
      const now = await graft.time.now();
      const found = await findReminder(bookmark, from, now);
      if (found.none) return { message: found.none };
      if (found.many) throw new Error(`That bookmark has ${found.many.length} reminders. Say which in "from": ${found.many.map((r) => r.at.replace("T", " ")).join(", ")}.`);
      await graft.storage.delete({ key: found.one.key });
      return { message: `Cancelled the reminder for "${found.one.title}" on ${show(found.one.at)}.` };
    },
  },

  "Clear due reminders": {
    does: `For when you've dealt with them: takes the tag "${TAG}" off your bookmarks and archives the reminder notes. Waiting reminders stay.`,
    input: {},
    run: async () => {
      const notes = new Set((await graft.storage.keys()).filter((k) => k.startsWith("n_")).map((k) => k.slice(2)));
      let archived = 0;
      for (const id of notes) {
        const b = await getOrNull(id);
        if (b && !b.archived) {
          await graft.bookmarks.update({ bookmarkId: id, archived: true });
          archived++;
        }
        if (b) await untag(b);
        await graft.storage.delete({ key: `n_${id}` });
      }
      const { tags } = await graft.tags.list({ nameContains: "Reminder due", limit: 200 });
      const tag = tags.find((t) => t.name === TAG);
      const tagged = [];
      let cursor = null;
      while (tag) {
        const page = await graft.bookmarks.list({ tagId: tag.id, limit: 100, cursor });
        tagged.push(...page.bookmarks);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
      for (const b of tagged) await untag(b);
      if (!archived && !tagged.length) return { message: "No due reminders to clear." };
      return { message: `Cleared ${tagged.length} bookmark${tagged.length === 1 ? "" : "s"} and archived ${archived} reminder note${archived === 1 ? "" : "s"}.` };
    },
  },
};

export const on = {
  "every.hour": async (now) => {
    await deliver(now);
  },
  // Archiving a bookmark means it's dealt with, so its "due" tag goes.
  "bookmark.updated": async ({ bookmarkId }) => {
    const b = await getOrNull(bookmarkId);
    if (!b || !b.archived) return;
    await untag(b);
    await graft.storage.delete({ key: `n_${bookmarkId}` });
  },
  "bookmark.deleted": async ({ bookmarkId }) => {
    await dropFor(bookmarkId);
  },
};
