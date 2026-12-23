import { test } from "node:test";
import assert from "node:assert/strict";
import { surface } from "../src/index.js";

function app(extra = {}) {
  const calls = [];
  const s = surface({
    name: "Test",
    capabilities: {
      "echo": { does: "Echo input.", scope: "basic", input: { text: "string" }, run: ({ text }, who) => (calls.push(who), text) },
      "slow": { does: "Never resolves.", scope: "basic", run: () => new Promise(() => {}) },
      "boom": { does: "Throws.", scope: "basic", run: () => { throw new Error("host broke"); } },
      "secret.read": { does: "Needs a scope.", scope: "secret", run: () => "s3cret" },
    },
    events: { "ping": "A ping." },
    limits: { ms: 300 },
    ...extra,
  });
  return { s, calls };
}

const feature = (body) => `export const name = "T";\n${body}`;

test("a command calls a capability and returns JSON", async () => {
  const { s, calls } = app();
  const f = await s.install(feature(`export const needs = ["echo"]; export const commands = { go: (i) => graft.echo({ text: i.word }) };`), { user: "u", grant: ["basic"] });
  assert.equal(await f.run("go", { word: "hi" }), "hi");
  assert.deepEqual(calls, [{ user: "u", feature: "T", featureId: f.id }]);
  assert.equal(s.auditLog.at(-1).ok, true);
  f.uninstall();
});

test("install refuses needs that aren't granted, or don't exist", async () => {
  const { s } = app();
  await assert.rejects(s.install(feature(`export const needs = ["secret.read"];`), { user: "u", grant: ["basic"] }), /requires the "secret" scope/);
  await assert.rejects(s.install(feature(`export const needs = ["nope"];`), { user: "u" }), /no such capability/);
  await assert.rejects(s.install(feature(`export const on = { nope: () => {} };`), { user: "u" }), /no such event/);
  await assert.rejects(s.install(`syntax error here(`, { user: "u" }), /failed to load/);
});

test("company policy decides who may grant what", async () => {
  const { s } = app({ canGrant: (user, scope) => scope !== "secret" || user === "admin" });
  await assert.rejects(s.install(feature(""), { user: "u", grant: ["secret"] }), /isn't allowed to grant "secret"/);
  const f = await s.install(feature(""), { user: "admin", grant: ["secret"] });
  f.uninstall();
});

test("undeclared calls fail even when the scope is granted", async () => {
  const { s } = app();
  const f = await s.install(feature(`export const commands = { go: () => graft.echo({ text: "x" }) };`), { user: "u", grant: ["basic"] });
  await assert.rejects(f.run("go"), /Add "echo" to this feature's needs/);
  assert.equal(s.auditLog.at(-1).ok, false);
  f.uninstall();
});

test("inputs are validated and unknown fields rejected", async () => {
  const { s } = app();
  const f = await s.install(feature(`export const needs = ["echo"]; export const commands = { a: () => graft.echo({ text: 1 }), b: () => graft.echo({ text: "x", admin: true }) };`), { user: "u", grant: ["basic"] });
  await assert.rejects(f.run("a"), /"text" should be a string/);
  await assert.rejects(f.run("b"), /unknown field "admin"/);
  f.uninstall();
});

test("host errors surface as feature errors, and the feature can catch them", async () => {
  const { s } = app();
  const f = await s.install(feature(`export const needs = ["boom"]; export const commands = { raw: () => graft.boom(), caught: async () => { try { await graft.boom(); } catch (e) { return "caught: " + e.message; } } };`), { user: "u", grant: ["basic"] });
  await assert.rejects(f.run("raw"), /host broke/);
  assert.equal(await f.run("caught"), "caught: host broke");
  f.uninstall();
});

test("no ambient authority inside the sandbox", async () => {
  const { s } = app();
  const f = await s.install(feature(`export const commands = { probe: () => [typeof fetch, typeof require, typeof process, typeof setTimeout, typeof globalThis.std, typeof globalThis.os] };`), { user: "u" });
  assert.deepEqual(await f.run("probe"), Array(6).fill("undefined"));
  await assert.rejects(s.install(`import fs from "fs"; export const commands = {};`, { user: "u" }), /failed to load/);
  f.uninstall();
});

test("CPU loops, slow host calls and memory bombs are stopped", async () => {
  const { s } = app();
  const f = await s.install(
    feature(`export const needs = ["slow"]; export const commands = { spin: () => { while (true) {} }, wait: () => graft.slow(), hog: () => { const a = []; while (true) a.push(new Array(1e5).fill(1)); } };`),
    { user: "u", grant: ["basic"] },
  );
  await assert.rejects(f.run("spin"), /too much CPU time/);
  await assert.rejects(f.run("wait"), /Timed out/);
  await assert.rejects(f.run("hog"));
  f.uninstall();
});

test("events reach only the concerned user's features", async () => {
  const { s } = app();
  const src = feature(`export const on = { ping: (p) => "got " + p.n };`);
  const a = await s.install(src, { user: "ana" });
  const b = await s.install(src, { user: "bo" });
  const out = await s.emit("ping", { n: 1 }, { user: "ana" });
  assert.deepEqual(out, [{ feature: "T", id: a.id, ok: true, result: "got 1" }]);
  await assert.rejects(s.emit("ping", {}), /needs the user/);
  a.uninstall();
  b.uninstall();
});

test("uninstalling mid-call is safe", async () => {
  const { s } = app();
  let release;
  s.capabilities.slow.run = () => new Promise((r) => (release = r));
  const f = await s.install(feature(`export const needs = ["slow"]; export const commands = { wait: () => graft.slow() };`), { user: "u", grant: ["basic"] });
  const pending = f.run("wait").catch((e) => e);
  await new Promise((r) => setTimeout(r, 20));
  f.uninstall();
  release("late");
  await new Promise((r) => setTimeout(r, 20));
  assert.ok((await pending) instanceof Error);
  await assert.rejects(f.run("wait"), /uninstalled/);
});

test("describe() renders an agent-readable contract", () => {
  const { s } = app();
  const md = s.describe();
  assert.match(md, /graft\.echo/);
  assert.match(md, /`\{ text: string \}`/);
  assert.match(md, /`secret`/);
  assert.equal(s.contract.capabilities.length, 4);
});

test("review: unserializable capability results are errors, not crashes", async () => {
  const { s } = app();
  s.capabilities.echo.run = () => ({ n: 1n });
  const f = await s.install(feature(`export const needs = ["echo"]; export const commands = { go: () => graft.echo({ text: "x" }) };`), { user: "u", grant: ["basic"] });
  await assert.rejects(f.run("go"), (e) => /internal error/.test(e.message) && !/BigInt/.test(e.message));
  assert.match(s.auditLog.at(-1).error, /BigInt/, "the detail stays in the audit log");
  f.uninstall();
});

test("review: '*' expands to real scopes, each checked by policy", async () => {
  const { s } = app({ canGrant: (user, scope) => scope !== "secret" });
  await assert.rejects(s.install(feature(""), { user: "u", grant: ["*"] }), /isn't allowed to grant "secret"/);
});

test("review: async or throwing policies fail closed", async () => {
  for (const canGrant of [async () => false, () => "yes", () => { throw new Error("db down"); }, () => new Promise(() => {})]) {
    const { s } = app({ canGrant });
    await assert.rejects(s.install(feature(""), { user: "u", grant: ["basic"] }), /isn't allowed/);
  }
  const { s } = app({ canGrant: async () => true });
  (await s.install(feature(""), { user: "u", grant: ["basic"] })).uninstall();
});

test("review: revoking a scope takes effect on the next call", async () => {
  let allowed = true;
  const { s } = app({ canGrant: () => allowed });
  const f = await s.install(feature(`export const needs = ["echo"]; export const commands = { go: () => graft.echo({ text: "x" }) };`), { user: "u", grant: ["basic"] });
  assert.equal(await f.run("go"), "x");
  allowed = false;
  await assert.rejects(f.run("go"), /no longer allowed/);
  f.uninstall();
});

test("review: prototype keys are rejected at any depth, and can't be capability names", async () => {
  const { s } = app({ capabilities: { echo: { does: "Echo input.", scope: "basic", input: { text: "string", meta: "object?" }, run: ({ text }) => text } } });
  const f = await s.install(
    feature(`export const needs = ["echo"]; export const commands = {
      top: () => __graft_call("echo", '{"text":"a","__proto__":{"admin":true}}'),
      deep: () => __graft_call("echo", '{"text":"a","meta":{"constructor":{"prototype":1}}}'),
      proto: () => __graft_call("toString", "{}"),
      bad: () => __graft_call("echo", "{nope"),
    };`),
    { user: "u", grant: ["basic"] },
  );
  await assert.rejects(f.run("top"), /"__proto__" is not allowed/);
  await assert.rejects(f.run("deep"), /is not allowed/);
  await assert.rejects(f.run("proto"), /no capability "toString"/);
  await assert.rejects(f.run("bad"), /input must be JSON/);
  assert.equal(s.auditLog.at(-1).error.includes("input must be JSON"), true);
  await assert.rejects(s.install(feature(`export const needs = ["constructor"];`), { user: "u", grant: ["*"] }), /no such capability/);
  f.uninstall();
});

test("review: host internals don't leak, but plain Errors do", async () => {
  const { s } = app();
  s.capabilities.boom.run = () => { throw new TypeError("SELECT * FROM users failed at row 42"); };
  const f = await s.install(feature(`export const needs = ["boom"]; export const commands = { go: () => graft.boom() };`), { user: "u", grant: ["basic"] });
  await assert.rejects(f.run("go"), (e) => /internal error/.test(e.message) && !/SELECT/.test(e.message));
  assert.match(s.auditLog.at(-1).error, /SELECT/);
  f.uninstall();
});

test("review: no capability calls after a run ends, and a per-run call cap", async () => {
  const { s } = app({ limits: { ms: 300, calls: 50 } });
  const f = await s.install(
    feature(`export const needs = ["echo"]; export const commands = {
      background: () => { (async () => { while (true) await graft.echo({ text: "x" }); })().catch(() => {}); return "returned"; },
      flood: async () => { while (true) await graft.echo({ text: "x" }); },
    };`),
    { user: "u", grant: ["basic"] },
  );
  assert.equal(await f.run("background"), "returned");
  await new Promise((r) => setTimeout(r, 100));
  const before = s.auditLog.length;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.auditLog.length, before);
  await assert.rejects(f.run("flood"), /Too many capability calls/);
  f.uninstall();
});

test("review: a timed-out feature starts afresh on its next run", async () => {
  const { s } = app();
  const f = await s.install(feature(`export const needs = ["slow"]; export const commands = { wait: () => graft.slow(), ok: () => 1 };`), { user: "u", grant: ["basic"] });
  await assert.rejects(f.run("wait"), /Timed out/);
  assert.equal(await f.run("ok"), 1);
  f.uninstall();
});

test("review: logs are bounded and features get host-assigned ids", async () => {
  const { s } = app();
  const src = feature(`export const commands = { spam: () => { for (let i = 0; i < 500; i++) console.log("x".repeat(5000)); } };`);
  const a = await s.install(src, { user: "u" });
  const b = await s.install(src, { user: "u" });
  await a.run("spam");
  assert.equal(a.logs.length, 100);
  assert.ok(a.logs[0].text.length <= 1001);
  assert.notEqual(a.id, b.id);
  a.uninstall();
  b.uninstall();
});

test("giveBack packages a feature for maintainers with real usage", async () => {
  const { s } = app();
  const src = feature(`export const needs = ["echo"]; export const commands = { go: (i) => graft.echo({ text: i.t }) };`);
  const f = await s.install(src, { user: "u", grant: ["basic"] });
  await f.run("go", { t: "a" });
  await f.run("go", { t: 1 }).catch(() => {});
  const md = f.giveBack({ why: "I needed it", request: "https://example.com/issues/1" });
  assert.match(md, /# Feature proposal: T/);
  assert.match(md, /\| `echo` \| `basic` \| 2 \| 1 \|/);
  assert.match(md, /2 runs, 1 failed/);
  assert.match(md, /I needed it/);
  assert.ok(md.includes(src.trim()));
  f.uninstall();
});

test("GRAFT.md's feature template installs and runs, with its declared command input", async () => {
  const s = surface({ name: "Notes", capabilities: { "notes.list": { does: "List notes.", scope: "notes:read", run: () => [] } }, events: { "note.saved": "Saved." } });
  const template = s.describe().match(/```js\n([\s\S]*?)```/)[1];
  const f = await s.install(template, { user: "u", grant: ["notes:read"] });
  const [listed] = s.commands("u");
  assert.equal(listed.command, "Do the thing");
  assert.equal(typeof listed.does, "string");
  assert.deepEqual(listed.input, { note: "string?" });
  assert.deepEqual(await listed.run({ note: "x" }), []);
  await assert.rejects(f.run("Do the thing", { notes: "x" }), /unknown field "notes".*It takes \{ note\?: string \}/);
  assert.match(f.giveBack(), /"Do the thing" `\{ note\?: string \}`/);
  f.uninstall();
});

test("restart: saved code that doesn't match its hash isn't run, and a store that fails stops the install", async () => {
  const store = new Map();
  const spec = { name: "S", store, capabilities: { echo: { does: "Echo.", scope: "basic", run: ({ text }) => text } } };
  const source = `export const commands = { hi: () => "hi" };`;
  await surface(spec).install(source, { user: "u", origin: "https://example.com/hi.js" });
  const saved = JSON.parse(store.get('["installs","u"]'));
  saved[0].source = `export const commands = { hi: () => "tampered" };`;
  store.set('["installs","u"]', JSON.stringify(saved));
  const results = await surface(spec).restore();
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.match(results[0].error, /doesn't match its hash.*Install it again from its origin/);

  const broken = surface({ ...spec, store: { get: async () => null, set: async () => { throw new Error("disk full"); } } });
  await assert.rejects(broken.install(source, { user: "u" }), /couldn't be saved, so it wasn't installed: disk full/);
  assert.deepEqual(broken.features("u"), []);
});

test("approvals: the host lists, approves and denies; answers are copies, and the audit hook sees the approval", async () => {
  const seen = [];
  const s = surface({
    name: "S", audit: (e) => e.approval && seen.push(e.approval),
    capabilities: { "note.wipe": { does: "Wipe.", scope: "notes", effect: "destructive", input: { id: "string" }, run: ({ id }) => id } },
  });
  const f = await s.install(`export const needs = ["note.wipe"]; export const commands = { w: (i) => graft.note.wipe(i) };`, { user: "u", grant: ["notes"] });
  await assert.rejects(f.run("w", { id: "1" }), /waiting for approval \(a1\)/);
  const [listed] = await s.approvals("u");
  listed.status = "approved";
  assert.equal((await s.approvals("u"))[0].status, "waiting", "approvals() hands out copies");
  assert.ok(!("key" in listed));
  assert.equal((await s.approve(listed.id)).status, "approved");
  assert.equal(await f.run("w", { id: "1" }), "1");
  assert.deepEqual(seen, ["a1", "a1"]);
  assert.deepEqual(s.contract.capabilities[0], { name: "note.wipe", does: "Wipe.", scope: "notes", input: { id: "string" }, effect: "destructive", approval: true });
  f.uninstall();
});

test("install audit: a feature uninstalling itself, or one kept by restore, is one uninstall entry", async () => {
  const store = new Map();
  const kv = { get: (k) => store.get(k) ?? null, set: (k, v) => void store.set(k, v), delete: (k) => void store.delete(k) };
  const make = (extra = {}) => surface({ name: "Test", capabilities: { "x.read": { does: "Reads x.", scope: "x", run: () => 1 } }, store: kv, extensions: { user: "admin" }, ...extra });
  const s = make();
  const f = await s.install('export const commands = { hi: () => "hi" };', { user: "u", grant: ["x"], name: "Hi" });
  await f.uninstall();
  await f.uninstall();
  const uninstalls = () => s.auditLog.filter((e) => e.capability === "graft.uninstall");
  assert.equal(uninstalls().length, 1);
  assert.deepEqual({ ...uninstalls()[0], at: 0, ms: 0 }, { at: 0, user: "u", feature: "Hi", featureId: f.id, featureHash: f.hash, surfaceVersion: "0.1.0", capability: "graft.uninstall", ok: true, ms: 0, outcome: "uninstalled", origin: null, grant: ["x"] });

  const g = await s.install('export const needs = ["x.read"]; export const commands = { hi: () => "hi" };', { user: "u", grant: ["x"], name: "Kept" });
  const later = make({ canGrant: () => false });
  assert.equal((await later.restore())[0].ok, false);
  await later.uninstall(g.id);
  assert.deepEqual(later.auditLog.map((e) => [e.capability, e.feature, e.featureId, e.featureHash, e.grant]), [["graft.uninstall", "Kept", g.id, g.hash, ["x"]]]);
});

test("versions: an install saved by a host that didn't record versions runs if it passes install's checks, and is stamped", async () => {
  const store = new Map();
  const make = (version, input) => surface({ name: "Test", version, capabilities: { "x.read": { does: "Reads x.", scope: "x", input, run: () => 1 } }, store });
  const f = await make("1.0.0", { a: "string?" }).install('export const needs = ["x.read"]; export const commands = { hi: () => graft.x.read({}) };', { user: "u", grant: ["x"] });
  assert.equal(f.surfaceVersion, "1.0.0");
  const [key] = [...store.keys()].filter((k) => k === '["installs","u"]');
  const strip = (r) => { const { surfaceVersion, uses, ...old } = r; return old; };
  store.set(key, JSON.stringify(JSON.parse(store.get(key)).map(strip)));

  const two = make("2.0.0", { b: "string?" });
  assert.deepEqual((await two.restore()).map((r) => r.ok), [true]);
  assert.equal(two.features("u")[0].surfaceVersion, "2.0.0");
  const [saved] = JSON.parse(store.get(key));
  assert.deepEqual([saved.surfaceVersion, saved.uses], ["2.0.0", { capabilities: { "x.read": { scope: "x", input: { b: "string?" } } }, before: {} }]);
  const [kept] = await make("3.0.0", {}).restore();
  assert.match(kept.error, /installed for Test 2\.0\.0.*"b" is gone.*graft migrate.*uninstall\("f1"\)/);
});
