// Several real processes on one store, a SQLite file. The rules are conformance cases (cases/processes.json); this
// checks that they hold between processes, with a store like the README's.
import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { surface } from "../src/index.js";

const sqlite = await import("node:sqlite").then(() => true, () => false);

function start(file) {
  const child = fork(new URL("../conformance/sqlite-process.js", import.meta.url), [file], { execArgv: ["--no-warnings"] });
  const waiting = new Map();
  let n = 0;
  child.on("message", ({ n, value, error }) => {
    const { resolve, reject } = waiting.get(n);
    error === undefined ? resolve(value) : reject(new Error(error));
  });
  child.on("exit", (code) => waiting.forEach(({ reject }) => reject(new Error(`the process ended with ${code}`))));
  const ask = (op, ...args) => new Promise((resolve, reject) => (waiting.set(++n, { resolve, reject }), child.send({ n, op, args })));
  return { ask, stop: () => child.disconnect() };
}

test("two processes on one SQLite store agree on installs, uninstalls, approvals, the schedule and saved data", { skip: !sqlite && "needs node:sqlite (Node 22.13)" }, async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "graft-processes-"));
  const web = start(join(folder, "app.db"));
  const worker = start(join(folder, "app.db"));
  t.after(() => (web.stop(), worker.stop(), rmSync(folder, { recursive: true })));
  const both = (...args) => Promise.all([web.ask(...args), worker.ask(...args)]);
  assert.deepEqual(await both("restore"), [[], []]);

  const counter = `export const commands = { count: async ({ key }) => graft.storage.set({ key, value: 1 }), keys: () => graft.storage.keys() };`;
  const ids = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? web : worker).ask("install", counter, `n${i}`)));
  assert.equal(new Set(ids).size, 20, "every install has its own id");
  assert.deepEqual((await both("sync")).map((names) => names.length), [20, 20], "and none is lost");

  await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? web : worker).ask("run", "n0", "count", { key: `k${i}` })));
  assert.equal((await web.ask("run", "n0", "keys")).length, 40, "no saved value is lost");

  await web.ask("uninstall", ids[0]);
  await assert.rejects(worker.ask("run", "n0", "keys"), /n0 was uninstalled/);

  await web.ask("install", `export const needs = ["notes.add", "notes.wipe"]; export const commands = { wipe: () => graft.notes.wipe() }; export const on = { "every.day": (e) => graft.notes.add({ text: e.day }) };`, "daily");
  await worker.ask("sync");
  for (const day of ["2026-12-22", "2026-12-23", "2026-12-24"]) assert.deepEqual((await both("tick", `${day}T10:00:00Z`)).sort(), [0, 1]);
  assert.deepEqual(await web.ask("notes"), ["2026-12-22", "2026-12-23", "2026-12-24"], "each day fired once");

  await assert.rejects(worker.ask("run", "daily", "wipe"), /waiting for approval/);
  assert.equal(await web.ask("approve"), "approved");
  const ran = await Promise.allSettled([worker.ask("run", "daily", "wipe"), web.ask("run", "daily", "wipe")]);
  assert.deepEqual(ran.map((r) => r.status).sort(), ["fulfilled", "rejected"], "one yes, one call");
  assert.equal((await web.ask("notes")).filter((n) => n === "wiped").length, 1);
});

const shared = (texts, swap) => ({ get: async (k) => texts.get(k), set: async (k, v) => void texts.set(k, v), swap });
const hello = `export const commands = { hi: () => "hi" };`;

test("a store.swap written wrong is refused with what to fix", async () => {
  await assert.rejects(surface({ name: "S", store: shared(new Map(), async () => undefined) }).install(hello, { user: "u" }), /should return true if it saved, or false/);
  await assert.rejects(surface({ name: "S", store: shared(new Map(), async () => false) }).install(hello, { user: "u" }), /refused to save .* 100 times in a row.*takes null as "nothing is saved"/);
});

test("runs waiting their turn don't start once another process uninstalls the feature", async () => {
  const texts = new Map();
  const store = shared(texts, async (k, from, to) => (texts.get(k) ?? null) === from && Boolean(texts.set(k, to)));
  let ran = 0;
  let release;
  const held = new Promise((r) => (release = r));
  const make = () => surface({ name: "S", store, capabilities: { "x.go": { does: "Go.", run: () => (ran++, held) } } });
  const [web, worker] = [make(), make()];
  const f = await web.install(`export const needs = ["x.go"]; export const commands = { go: () => graft.x.go() };`, { user: "u", grant: ["*"] });
  await worker.restore();
  const [copy] = worker.features("u");
  const runs = [copy.run("go"), copy.run("go"), copy.run("go")].map((r) => r.catch((e) => e.message));
  while (!ran) await new Promise((r) => setTimeout(r, 1));
  await web.uninstall(f.id);
  release(null);
  const [, second, third] = await Promise.all(runs);
  assert.match(second, /was uninstalled/);
  assert.match(third, /was uninstalled/);
  assert.equal(ran, 1);
});

test("a feature uninstalled elsewhere while its own install is still being saved doesn't run on", async () => {
  const texts = new Map();
  let afterSave = null;
  const swap = async (k, from, to) => {
    if ((texts.get(k) ?? null) !== from) return false;
    texts.set(k, to);
    if (k === '["installs","u"]' && afterSave) {
      const then = afterSave;
      afterSave = null;
      await then();
    }
    return true;
  };
  const make = () => surface({ name: "S", store: shared(texts, swap) });
  const [web, worker] = [make(), make()];
  await web.restore();
  await worker.restore();
  afterSave = async () => {
    await worker.uninstall("f1");
    await web.sync("u");
  };
  const f = await web.install(hello, { user: "u" });
  await assert.rejects(f.run("hi"), /was uninstalled/);
});

test("a feature installed while another is being loaded from the store stops once it's uninstalled elsewhere", async () => {
  const texts = new Map();
  const swap = async (k, from, to) => (texts.get(k) ?? null) === from && Boolean(texts.set(k, to));
  let slow = null;
  const make = (canGrant) => surface({ name: "S", store: shared(texts, swap), canGrant });
  const [web, worker] = [make(async () => (await slow, true)), make()];
  await web.restore();
  await worker.restore();
  await worker.install(hello, { user: "u", name: "x", grant: ["net:a.example"] });
  let go;
  slow = new Promise((r) => (go = r));
  const loading = web.sync("u");
  await new Promise((r) => setTimeout(r, 50));
  slow = null;
  const y = await web.install(hello, { user: "u", name: "y", grant: ["net:a.example"] });
  go();
  await loading;
  await worker.sync("u");
  await worker.uninstall(y.id);
  await assert.rejects(y.run("hi"), /was uninstalled/);
});

test("an id is never used again, and a feature whose uninstall couldn't be saved stays stopped here", async () => {
  const texts = new Map();
  let full = false;
  const store = { get: (k) => texts.get(k), set: (k, v) => { if (full) throw new Error("disk full"); texts.set(k, v); } };
  const s = surface({ name: "S", store });
  const a = await s.install(hello, { user: "u" });
  await a.uninstall();
  await s.restore();
  const b = await s.install(hello, { user: "u" });
  assert.notEqual(b.id, a.id);
  full = true;
  await assert.rejects(b.uninstall(), /disk full/);
  full = false;
  await s.install(hello, { user: "u", name: "other" });
  assert.deepEqual((await s.sync("u"), s.features("u").map((f) => f.name)), ["other"]);
  await s.uninstall(b.id);
  assert.equal(JSON.parse(texts.get('["installs","u"]')).length, 1);
});
