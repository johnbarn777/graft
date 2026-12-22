// One of the host's processes, for test/processes.test.js: the surface over a store in SQLite, told what to do over IPC.
import { DatabaseSync } from "node:sqlite";
import { surface } from "../src/index.js";

const db = new DatabaseSync(process.argv[2]);
db.exec("PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS graft (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS notes (text TEXT)");

const get = db.prepare("SELECT value FROM graft WHERE key = ?");
const set = db.prepare("INSERT INTO graft VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
const remove = db.prepare("DELETE FROM graft WHERE key = ?");
const add = db.prepare("INSERT INTO graft VALUES (?, ?) ON CONFLICT (key) DO NOTHING");
const change = db.prepare("UPDATE graft SET value = ? WHERE key = ? AND value = ?");
const store = {
  get: (key) => get.get(key)?.value,
  set: (key, text) => void set.run(key, text),
  delete: (key) => void remove.run(key),
  swap: (key, from, to) => (from === null ? add.run(key, to) : change.run(to, key, from)).changes === 1,
};

const note = db.prepare("INSERT INTO notes VALUES (?)");
let clock = new Date("2026-12-21T10:00:00Z");
const s = surface({
  name: "Notes", store, schedule: true, timeZone: "UTC", now: () => clock,
  capabilities: {
    "notes.add": { does: "Add a note.", scope: "notes", input: { text: "string" }, run: ({ text }) => void note.run(text) },
    "notes.wipe": { does: "Wipe.", scope: "notes", effect: "destructive", run: () => void note.run("wiped") },
  },
});

const ops = {
  restore: async () => (await s.restore()).map((r) => r.ok),
  install: async (source, name) => (await s.install(source, { user: "ana", grant: ["notes"], name })).id,
  uninstall: (id) => s.uninstall(id),
  sync: async () => (await s.sync("ana"), s.features("ana").map((f) => f.name)),
  run: (name, command, input) => s.features("ana").find((f) => f.name === name).run(command, input),
  approve: async () => (await s.approve((await s.approvals("ana"))[0].id)).status,
  tick: async (at) => ((clock = new Date(at)), (await s.tick()).length),
  notes: () => db.prepare("SELECT text FROM notes ORDER BY text").all().map((n) => n.text),
};

process.on("message", async ({ n, op, args }) => {
  try {
    process.send({ n, value: (await ops[op](...args)) ?? null });
  } catch (error) {
    process.send({ n, error: error.message });
  }
});
process.on("disconnect", () => process.exit(0));
