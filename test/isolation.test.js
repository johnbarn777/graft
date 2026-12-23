// No feature may hold up the app, or another user's features (docs/SPEC.md, 4.7). Bounds are generous, for busy machines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { surface } from "../src/index.js";
import { Cell, STARTS } from "../src/cell.js";
import * as lanes from "../src/lanes.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MOST_MS = 200;
/** What stays in the engine's own code for many seconds, where nothing looks at the time. */
const SEARCH = `"a".repeat(1000000).indexOf("a".repeat(500000) + "b")`;

const app = (more = {}) => surface({
  name: "App",
  capabilities: {
    "app.slow": { scope: "app", does: "Answers after a while.", input: { ms: "number" }, run: async ({ ms }) => { await sleep(ms); return ms; } },
    "app.quick": { scope: "app", does: "Answers.", run: () => 1 },
  },
  events: { "app.saved": "Something was saved." },
  ...more,
});
const bad = (body) => `export const needs = ["app.quick"]; export const commands = { go: async () => { ${body} }, ok: () => "ok" }; export const on = { "app.saved": async () => { ${body} } };`;
const COUNTS = `export const needs = ["app.slow", "app.quick"]; let n = 0;
  export const commands = { count: async () => { await graft.app.quick({}); return ++n; }, slow: async ({ ms }) => { const before = n; await graft.app.slow({ ms }); return [before, ++n]; } };`;

/** The longest the event loop was held up while `fn` ran, and what it gave. */
async function held(fn) {
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  await sleep(10);
  const value = await fn();
  await sleep(10);
  delay.disable();
  assert.ok(delay.max / 1e6 < MOST_MS, `the event loop was held up for ${Math.round(delay.max / 1e6)} ms`);
  return value;
}

for (const [what, body, says] of [
  ["a loop", "while (true) {}", /CPU time/],
  ["a loop in a promise callback", "await Promise.resolve().then(() => { while (true) {} })", /CPU time/],
  ["a loop after a call", "await graft.app.quick({}); while (true) {}", /CPU time/],
  ["a loop in a getter, while its result becomes JSON", "return { get a() { while (true) {} } }", /CPU time/],
  ["a loop in a regular expression", `return /^(a+)+$/.test("a".repeat(60) + "b")`, /CPU time/],
  ["a loop in the engine's own code", `return ${SEARCH}`, /CPU time/],
  ["calls without end", "while (true) graft.app.quick({})", /CPU time|out of memory|null/],
  ["refused calls without end", "for (;;) { try { await graft.app.quick({}); } catch {} }", /CPU time/],
  ["logs without end", "while (true) console.log('x'.repeat(10000))", /CPU time/],
  ["a memory bomb", "const a = []; while (true) a.push('x'.repeat(100000) + a.length)", /out of memory/],
  ["a huge result", "return Array(400000).fill([[], {}])", /larger than 2 MB/],
  ["huge inputs", "await Promise.all(Array.from({ length: 200 }, () => graft.app.quick({ x: 'x'.repeat(1900000) })))", /./],
]) {
  test(`isolation: ${what} doesn't hold up the app, nor another user's features`, async () => {
    const s = app({ limits: { ms: 500 } });
    const f = await s.install(bad(body), { user: "eve", grant: ["*"] });
    const other = await s.install(COUNTS, { user: "bo", grant: ["*"], limits: { ms: 5000 } });
    await held(async () => {
      const run = assert.rejects(f.run("go"), says);
      let over = false;
      run.finally(() => (over = true)).catch(() => {});
      let n = 0;
      do assert.equal(await other.run("count"), ++n); while (!over && n < 2000);
      await run;
    });
    assert.equal(other.stats.failures, 0);
    assert.equal(await f.run("ok"), "ok");
    f.uninstall();
    other.uninstall();
  });
}

test("isolation: loops while a feature loads, or in what it declares, don't hold up the app", async () => {
  const s = app({ limits: { ms: 300 } });
  await held(async () => {
    await assert.rejects(s.install("while (true) {}", { user: "eve" }), /failed to load: .*CPU time/);
    await assert.rejects(s.install(SEARCH, { user: "eve" }), /failed to load: .*CPU time/);
    await assert.rejects(s.inspect("while (true) {}"), /CPU time/);
    await assert.rejects(s.inspect("export const commands = { get a() { while (true) {} } };"), /CPU time/);
    await assert.rejects(s.inspect(`export const needs = Array(400000).fill("a.b.c.d.e");`), /declares more than 2 MB/);
    assert.equal((await s.inspect("Promise.resolve().then(() => { while (true) {} }); export const commands = { a() {} };")).commands.length, 1);
  });
});

test("isolation: a feature on the lane of one that loops loses nothing: not its run, not its memory", async () => {
  for (const body of ["while (true) {}", SEARCH]) {
    const s = app({ limits: { ms: 300 } });
    const others = [];
    for (let i = 0; i < 5; i++) others.push(await s.install(COUNTS, { user: `u${i}`, grant: ["*"], limits: { ms: 5000 } }));
    const f = await s.install(bad(body), { user: "eve", grant: ["*"] });
    for (const o of others) assert.deepEqual([await o.run("count"), await o.run("count")], [1, 2]);
    // Under way when the loop starts, and answered while it goes on, or after its thread is gone.
    const running = others.map((o, i) => o.run("slow", { ms: i % 2 ? 100 : 1600 }));
    await assert.rejects(f.run("go"), /CPU time/);
    for (const run of running) assert.deepEqual(await run, [2, 3]);
    for (const o of others) {
      assert.equal(await o.run("count"), 4);
      assert.equal(o.stats.failures, 0);
      o.uninstall();
    }
    f.uninstall();
  }
});

test("isolation: a loop that an earlier run left behind isn't the next run's failure", async () => {
  const s = app({ limits: { ms: 300 } });
  const f = await s.install(`export const needs = ["app.slow"]; let n = 0;
    export const commands = { leaves: () => { n++; graft.app.slow({ ms: 50 }).then(() => { while (true) {} }); }, n: () => n };`, { user: "u", grant: ["*"] });
  await f.run("leaves");
  await sleep(100);
  assert.equal(await f.run("n"), 0);
  assert.equal(f.stats.failures, 0);
  f.uninstall();
});

test("isolation: stopped 3 times in a row on events, a feature is refused, and costs nothing any more", async () => {
  const s = app({ limits: { ms: 150 } });
  const f = await s.install(bad("while (true) {}"), { user: "eve", grant: ["*"] });
  await held(async () => {
    for (let i = 0; i < 3; i++) assert.match((await s.emit("app.saved", {}, { user: "eve" }))[0].error, /CPU time/);
    const started = performance.now();
    assert.match((await s.emit("app.saved", {}, { user: "eve" }))[0].error, /stays stopped until the app restarts/);
    assert.ok(performance.now() - started < 100);
  });
  f.uninstall();
});

test("isolation: one person's looping features leave room for everyone else's", async () => {
  const s = app({ limits: { ms: 600 } });
  const loops = [];
  for (let i = 0; i < 20; i++) loops.push(await s.install(bad("while (true) {}"), { user: "eve", name: `f${i}`, grant: ["*"] }));
  const other = await s.install(COUNTS, { user: "bo", grant: ["*"], limits: { ms: 5000 } });
  const runs = Promise.allSettled(loops.map((f) => f.run("go")));
  await sleep(50);
  await held(async () => {
    const started = performance.now();
    for (let i = 0; i < 20; i++) await other.run("count");
    assert.ok(performance.now() - started < 600, "bo's runs waited for eve's");
  });
  for (const f of loops) f.uninstall();
  assert.ok((await runs).every((r) => r.status === "rejected"));
  other.uninstall();
});

test("isolation: uninstalled while it loops, a feature's run fails at once, and its thread is let go", async () => {
  const s = app({ limits: { ms: 20_000 } });
  const all = [];
  for (let i = 0; i < 20; i++) all.push(await s.install(bad(i % 2 ? SEARCH : "while (true) {}"), { user: `u${i}`, grant: ["*"] }));
  const started = performance.now();
  await held(async () => {
    const runs = all.map((f) => assert.rejects(f.run("go"), /uninstalled/));
    await sleep(100);
    for (const f of all) f.uninstall();
    await Promise.all(runs);
    const other = await s.install(COUNTS, { user: "bo", grant: ["*"] });
    assert.equal(await other.run("count"), 1);
    other.uninstall();
  });
  assert.ok(performance.now() - started < 5000);
});

/** One person's features that all save: over and over, before a loop, and one that waits for a lane because of the loops. */
const SAVERS = {
  saves: `for (let i = 0; ; i++) await graft.storage.set({ key: "k", value: "ann's plan " + i })`,
  loops: `graft.storage.set({ key: "k", value: "ann's plan" }); await graft.storage.set({ key: "l", value: "ann's plan" }); graft.storage.set({ key: "m", value: "ann's plan" }); while (true) {}`,
  also: `graft.storage.set({ key: "k", value: "ann's plan" }); while (true) {}`,
  waits: `await graft.storage.set({ key: "k", value: "ann's plan" }); return "saved"`,
};

for (const how of ["forget", "uninstall"]) {
  test(`isolation: after ${how}, runs on a lane, waiting for one or moving between them end, and save nothing`, async () => {
    for (const after of [0, 2, 8, 15, 60, 150]) {
      const data = new Map();
      const slowly = (fn, ms = 2) => sleep(ms).then(fn);
      // Longest for what a feature saves, so that some of it's on its way when it goes.
      const store = { get: (k) => slowly(() => data.get(k)), set: (k, v) => slowly(() => void data.set(k, v), k.includes('"name"') ? 40 : 2), delete: (k) => slowly(() => void data.delete(k)) };
      const s = app({ store, limits: { ms: 3000 } });
      const bob = await s.install(bad("while (true) {}"), { user: "bob", grant: ["*"], limits: { ms: 300 } });
      const theirs = [];
      for (const [name, body] of Object.entries(SAVERS)) theirs.push(await s.install(bad(body), { user: "ann", name, grant: ["*"] }));
      const loop = assert.rejects(bob.run("go"), /CPU time/);
      const runs = theirs.map((f) => f.run("go"));
      const queued = theirs.map((f) => f.run("go"));
      const events = s.emit("app.saved", {}, { user: "ann" });
      const ended = Promise.allSettled([...runs, ...queued]);
      await sleep(after);
      const start = performance.now();
      if (how === "forget") await s.forget("ann");
      else await Promise.all(theirs.map((f) => f.uninstall()));
      const results = await ended;
      assert.ok(performance.now() - start < 1000, "they went on");
      for (const [i, r] of results.entries()) if (theirs[i % 4].name !== "waits") assert.match(String(r.reason), /uninstalled/);
      assert.ok((await events).every((d) => !d.ok || d.feature === "waits"));
      await sleep(120);
      assert.deepEqual([...data].filter(([k, v]) => /ann/.test(k + v) && !(how === "uninstall" && k.startsWith('["installs"'))), [], `${after} ms after they started`);
      assert.deepEqual(s.features("ann"), []);
      await loop;
      assert.equal(await bob.run("ok"), "ok");
      bob.uninstall();
    }
  });
}

test("isolation: an app that was busy itself doesn't take it out on features that were done in time", async () => {
  const s = app({ limits: { ms: 100 } });
  const f = await s.install(bad(""), { user: "u", grant: ["*"] });
  const run = f.run("ok");
  await sleep(1);
  const until = Date.now() + 1500;
  while (Date.now() < until);
  assert.equal(await run, "ok");
  f.uninstall();
});

test("isolation: what a feature calls finds the app's own async context, that of its caller", async () => {
  const request = new AsyncLocalStorage();
  const s = surface({ name: "App", capabilities: {
    "app.who": { scope: "app", does: "Whose request this is.", run: () => request.getStore() ?? null },
    "app.slow": { scope: "app", does: "Answers after a while.", run: () => sleep(60) },
  } });
  const f = await s.install(`export const needs = ["app.who", "app.slow"]; let left;
    export const commands = { leaves: () => { left = graft.app.slow({}).then(() => graft.app.who({})); }, who: async () => [await graft.app.who({}), await left, await graft.app.who({})] };`, { user: "u", grant: ["*"] });
  await request.run("first", () => f.run("leaves"));
  // The last call is made on reading the answer to one from the first request, so it's that one's.
  assert.deepEqual(await request.run("second", () => f.run("who")), ["second", "first", "first"]);
  f.uninstall();
});

test("isolation: a memory that's used again holds nothing of the feature before", async () => {
  const boot = (box, source) => lanes.enter(box, () => ({ op: "boot", source, filename: "f.js", names: "[]", memoryMB: 3, until: Date.now() + 5000, left: 0, told: 0, refusal: "" }));
  const holds = (memory, text) => Buffer.from(new Uint8Array(memory.buffer)).includes(text);
  const first = lanes.open(3);
  const { memory } = first;
  await boot(first, `globalThis.kept = Array.from({ length: 20 }, (_, i) => "SECRET-OF-ANA-" + "z".repeat(100000) + i)`);
  assert.ok(holds(memory, "SECRET-OF-ANA"));
  lanes.drop(first);
  const second = lanes.open(3);
  assert.equal(second.memory, memory);
  const out = await boot(second, "globalThis.a = 1");
  assert.equal(out.error, undefined);
  assert.ok(!holds(memory, "SECRET-OF-ANA") && !holds(memory, "zzzz"));
  lanes.drop(second);
});

test("isolation: starting the engine on an instance's memory writes only what Cell.open puts back", async () => {
  const memory = new WebAssembly.Memory({ initial: 256, maximum: 300 });
  const cell = await Cell.open(memory);
  cell.enter({ op: "boot", source: "globalThis.a = Array.from({ length: 1000 }, (_, i) => 'text' + i)", filename: "f.js", names: "[]", memoryMB: 2, until: Date.now() + 5000, left: 0, told: 0, refusal: "" });
  const all = new Uint8Array(memory.buffer);
  // Between the two is the engine's stack, which is empty when nobody is inside.
  const [[, stack], [heap]] = STARTS;
  for (const fill of [null, 0xa5]) {
    if (fill) all.fill(fill);
    const before = all.slice();
    await Cell.open(memory);
    for (let i = 0; i < all.length; i++) {
      if (all[i] !== before[i]) assert.ok((i >= stack && i < heap) || STARTS.some(([from, to]) => i >= from && i < to), `byte ${i} changed`);
    }
  }
});

const child = (code, cwd = ROOT, flags = []) => spawnSync(process.execPath, [...flags, "--input-type=module", "-e", code], { cwd, encoding: "utf8", timeout: 20_000 });

test("isolation: threads start when a feature is loaded, not before, and don't keep the process alive", () => {
  const { stdout, stderr, status } = child(`
    let threads = 0;
    process.on("worker", () => threads++);
    const { surface } = await import("./src/index.js");
    const s = surface({ name: "App", limits: { ms: 300 } });
    s.contract; s.describe?.();
    await new Promise((r) => setTimeout(r, 50));
    console.log("before", threads);
    const f = await s.install("export const commands = { ok: () => 1, spin: () => { while (true) {} } };", { user: "u" });
    console.log("run", await f.run("ok"));
    console.log(await f.run("spin").catch((e) => e.message.slice(0, 7)), threads > 0);
    f.run("spin").catch(() => console.log("last"));
  `);
  assert.equal(stderr, "");
  assert.deepEqual(stdout.trim().split("\n"), ["before 0", "run 1", "Stopped true", "last"]);
  assert.equal(status, 0);
});

/** Runs `code` in a copy of the package, which it may change. */
async function inCopy(code) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "graft-bundled-")));
  try {
    await cp(join(ROOT, "src"), join(dir, "src"), { recursive: true });
    await cp(join(ROOT, "package.json"), join(dir, "package.json"));
    await symlink(await realpath(join(ROOT, "node_modules")), join(dir, "node_modules"));
    return child(code, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("isolation: when one more thread can't start, what waits has its turn on the others, and keeps its memory", async () => {
  const { stdout, stderr } = await inCopy(`
    import { renameSync } from "node:fs";
    import { surface } from "./src/index.js";
    let tries = 0;
    process.on("worker", () => tries++);
    const s = surface({ name: "App", limits: { ms: 500 } });
    const code = "let n = 0; export const commands = { n: () => ++n, spin: () => { while (true) {} } };";
    // One after another, so that they share a thread however slowly the first one starts.
    const [bad, ...good] = [await s.install(code, { user: "eve" }), await s.install(code, { user: "ann" }), await s.install(code, { user: "bob" })];
    for (const f of good) await f.run("n");
    renameSync("src/worker.js", "src/away.js");
    tries = 0;
    const spin = bad.run("spin").catch((e) => e.message.slice(0, 25));
    await new Promise((r) => setTimeout(r, 50));
    console.log(...await Promise.all(good.map((f) => f.run("n").catch((e) => e.message))), await spin, tries);
    renameSync("src/away.js", "src/worker.js");
    await new Promise((r) => setTimeout(r, 1000));
    bad.run("spin").catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    const start = Date.now();
    console.log(await good[0].run("n"), Date.now() - start < 400);
  `);
  assert.equal(stderr, "");
  assert.equal(stdout, "2 2 Stopped: the feature used 1\n3 true\n");
});

test("isolation: a feature that calls what the prelude uses, with too few arguments, gets an error or nothing", async () => {
  const s = app();
  const f = await s.install(`export const needs = ["app.quick"]; export const commands = {
    call: () => __graft_call(), name: () => __graft_call("app.quick"), log: () => { __graft_log(); __graft_log("info"); return "ok"; } };`, { user: "u", grant: ["*"] });
  await assert.rejects(f.run("call"), /no capability "undefined"/);
  await assert.rejects(f.run("name"), /app\.quick: input must be JSON/);
  assert.equal(await f.run("log"), "ok");
  assert.deepEqual(f.logs, []);
});

test("isolation: when its thread can't start, the error says what to do, and the next try starts afresh", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "graft-bundled-")));
  try {
    await cp(join(ROOT, "src"), join(dir, "src"), { recursive: true });
    await cp(join(ROOT, "package.json"), join(dir, "package.json"));
    await symlink(await realpath(join(ROOT, "node_modules")), join(dir, "node_modules"));
    await rm(join(dir, "src/worker.js"));
    const { stdout, status } = child(`
      import { copyFileSync } from "node:fs";
      import { surface } from "./src/index.js";
      const s = surface({ name: "App" });
      const install = () => s.install("export const commands = { ok: () => 1 };", { user: "u" });
      console.log(await install().catch((e) => e.message));
      copyFileSync(${JSON.stringify(join(ROOT, "src/worker.js"))}, "src/worker.js");
      console.log(await (await install()).run("ok"));
    `, dir);
    assert.match(stdout, /couldn't start the thread that features run on.*serverExternalPackages: \["graft-sdk"\].*\n1\n$/);
    assert.equal(status, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
