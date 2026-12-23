// What the cases in conformance/cases/causes.json can't show: when a cause ends, and what an app's own code sees.
import { test } from "node:test";
import assert from "node:assert/strict";
import { causeNow, causedBy, LINGERS_MS } from "../src/cause.js";
import { surface } from "../src/index.js";

const later = (ms) => new Promise((done) => setTimeout(done, ms));
const LISTENS = `export const needs = ["item.add"]; export const on = { "item.added": () => "heard" }; export const commands = { go: () => graft.item.add({}) };`;

test("a cause holds a moment after its call, and not for what the call started for good", async (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const seen = [];
  let look;
  await causedBy({ chain: ["f"], scopes: null }, async () => {
    look = setInterval(() => seen.push(causeNow().chain.length), 2);
    now = LINGERS_MS * 9;
    await later(10);
  });
  assert.ok(seen.length && seen.every((n) => n === 1), "a long call is a cause all along");
  now += LINGERS_MS - 1;
  await later(10);
  assert.equal(seen.at(-1), 1);
  now += 2;
  await later(10);
  assert.equal(seen.at(-1), 0);
  clearInterval(look);
});

test("an app's own async code between a call and its event keeps the cause", async () => {
  const heard = [];
  const s = surface({
    name: "S", events: { "item.added": "Added." },
    capabilities: { "item.add": { does: "Add.", scope: "i", run: async (_, { user }) => {
      await later(5);
      await new Promise((done) => setImmediate(done));
      const deliveries = await Promise.resolve().then(() => s.emit("item.added", {}, { user }));
      heard.push(...deliveries.map((d) => d.id));
    } } },
  });
  const f = await s.install(LISTENS, { user: "u", grant: ["i"] });
  const g = await s.install(`export const on = { "item.added": () => 1 };`, { user: "u" });
  await f.run("go");
  assert.deepEqual(heard, [g.id]);
});

test("an audit callback that emits doesn't tell the feature whose call it's about, and one that rejects is ignored", async () => {
  const unhandled = [];
  const note = (error) => unhandled.push(error);
  process.on("unhandledRejection", note);
  const s = surface({
    name: "S", events: { "item.added": "Added." },
    capabilities: { "item.add": { does: "Add.", scope: "i", run: () => 1 } },
    audit: async (entry) => {
      if (entry.capability === "item.add") heard.push(...(await s.emit("item.added", {}, { user: entry.user })));
      throw new Error("the audit table is down");
    },
  });
  const heard = [];
  const f = await s.install(LISTENS, { user: "u", grant: ["i"] });
  assert.equal(await f.run("go"), 1);
  await later(20);
  process.off("unhandledRejection", note);
  assert.deepEqual([heard, unhandled], [[], []]);
});

test("an install saved after a newer one of its name takes a newer id, so exactly one stays", async () => {
  const saved = new Map();
  let hold;
  const held = new Promise((go) => (hold = go));
  const store = (slow) => ({
    get: async (k) => saved.get(k),
    set: async (k, v) => void saved.set(k, v),
    swap: async (k, from, to) => {
      if (slow && k === '["installs","u"]') await held;
      return (saved.get(k) ?? null) === from && Boolean(saved.set(k, to));
    },
  });
  const [a, b] = [surface({ name: "S", store: store(true) }), surface({ name: "S", store: store(false) })];
  const code = "export const commands = {};";
  const first = a.install(code, { user: "u", name: "digest" });
  await later(20);
  const second = await b.install(code, { user: "u", name: "digest" });
  hold();
  const late = await first;
  assert.deepEqual([second.id, late.id], ["f2", "f3"]);
  await b.sync("u");
  assert.deepEqual([a.features("u").map((f) => f.id), b.features("u").map((f) => f.id)], [["f3"], []]);
  assert.deepEqual(JSON.parse(saved.get('["installs","u"]')).map((r) => r.id), ["f3"]);
});
