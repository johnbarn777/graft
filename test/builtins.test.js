import { test } from "node:test";
import assert from "node:assert/strict";
import { surface } from "../src/index.js";

const echo = { "echo": { does: "Echo.", scope: "basic", input: { text: "string" }, run: ({ text }) => text } };
const feature = (body) => `export const name = "T";\n${body}`;

function fakeFetch(respond = () => new Response("hello", { status: 200, headers: { "content-type": "text/plain", "set-cookie": "s=1" } })) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init);
  };
  fn.calls = calls;
  return fn;
}

// ── storage ──────────────────────────────────────────────────────────────

test("storage: set, get, keys, delete", async () => {
  const s = surface({ name: "S" });
  const f = await s.install(
    feature(`export const commands = { go: async () => {
      await graft.storage.set({ key: "a", value: { n: 1 } });
      await graft.storage.set({ key: "b", value: [1, 2] });
      const before = await graft.storage.keys();
      await graft.storage.delete({ key: "b" });
      return { a: await graft.storage.get({ key: "a" }), missing: await graft.storage.get({ key: "zz" }), before, after: await graft.storage.keys() };
    } };`),
    { user: "u" },
  );
  assert.deepEqual(await f.run("go"), { a: { n: 1 }, missing: null, before: ["a", "b"], after: ["a"] });
  f.uninstall();
});

test("storage: survives reinstall under the same host name, isolated by user and by host name", async () => {
  const store = new Map();
  const s = surface({ name: "S", store });
  const write = feature(`export const commands = { put: (i) => graft.storage.set({ key: "k", value: i.v }), get: () => graft.storage.get({ key: "k" }) };`);
  const a = await s.install(write, { user: "ana", name: "counter" });
  await a.run("put", { v: "ana's" });
  a.uninstall();
  const again = await s.install(write + "\n// v2", { user: "ana", name: "counter" });
  assert.equal(await again.run("get"), "ana's", "same host name keeps storage across updates");
  const bo = await s.install(write, { user: "bo", name: "counter" });
  assert.equal(await bo.run("get"), null, "another user's storage is separate");
  const imposter = await s.install(write.replace('"T"', '"counter"'), { user: "ana", name: "other" });
  assert.equal(await imposter.run("get"), null, "a feature can't pick its own storage key by naming itself");
  const unnamed = await s.install(write, { user: "ana" });
  assert.equal(await unnamed.run("get"), null, "without a host name, storage is tied to the exact source");
  for (const f of [again, bo, imposter, unnamed]) f.uninstall();
});

test("storage: quota and key rules", async () => {
  const s = surface({ name: "S", limits: { ms: 2000 } });
  const f = await s.install(
    feature(`export const commands = {
      big: () => graft.storage.set({ key: "big", value: "x".repeat(300 * 1024) }),
      proto: () => graft.storage.set({ key: "__proto__", value: 1 }),
      slash: () => graft.storage.get({ key: "a/b" }),
    };`),
    { user: "u" },
  );
  await assert.rejects(f.run("big"), /would exceed 256 KB/);
  await assert.rejects(f.run("proto"), /not allowed|keys are/);
  await assert.rejects(f.run("slash"), /keys are 1–200/);
  f.uninstall();
});

test("storage: works with an async store", async () => {
  const data = {};
  const store = { get: async (k) => data[k], set: async (k, v) => void (data[k] = v) };
  const s = surface({ name: "S", store });
  const f = await s.install(feature(`export const commands = { go: async () => { await graft.storage.set({ key: "x", value: 5 }); return graft.storage.get({ key: "x" }); } };`), { user: "u", name: "n" });
  assert.equal(await f.run("go"), 5);
  assert.deepEqual(Object.keys(data).sort(), ['["installs","u"]', '["installs"]', '["u","name","n"]']);
  f.uninstall();
});

// ── time ─────────────────────────────────────────────────────────────────

test("time.now gives the local day and month", async () => {
  const s = surface({ name: "S" });
  const f = await s.install(feature(`export const commands = { now: () => graft.time.now() };`), { user: "u" });
  const now = await f.run("now");
  assert.match(now.day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(now.month, now.day.slice(0, 7));
  assert.ok(now.timeZone);
  f.uninstall();
});

test("time zone: a lookup that never answers falls back to the app's zone after 2 s", async () => {
  const host = surface({ name: "S", now: () => new Date("2026-12-31T20:00:00Z") });
  const slow = surface({ name: "S", now: () => new Date("2026-12-31T20:00:00Z"), timeZone: () => new Promise(() => {}) });
  const source = feature(`export const commands = { now: () => graft.time.now() };`);
  const a = await host.install(source, { user: "u" });
  const started = Date.now();
  const b = await slow.install(source, { user: "u", limits: { ms: 5000 } });
  assert.ok(Date.now() - started < 1000, "install shouldn't wait for a zone it doesn't need");
  assert.deepEqual(await b.run("now"), await a.run("now"));
  assert.ok(Date.now() - started < 3000);
  a.uninstall();
  b.uninstall();
});

// ── network ──────────────────────────────────────────────────────────────

test("network: off unless the surface allows it", async () => {
  const s = surface({ name: "S" });
  const f = await s.install(feature(`export const commands = { probe: () => typeof graft.net };`), { user: "u" });
  assert.equal(await f.run("probe"), "undefined");
  await assert.rejects(s.install(feature(`export const network = ["api.example.com"];`), { user: "u", grant: ["net:api.example.com"] }), /doesn't allow/);
  f.uninstall();
});

test("network: each domain must be declared, allowed, and granted; '*' never grants it", async () => {
  const s = surface({ name: "S", network: ["*.example.com"], capabilities: echo, fetch: fakeFetch() });
  const src = feature(`export const network = ["api.example.com"]; export const commands = { go: () => graft.net.fetch({ url: "https://api.example.com/x" }) };`);
  await assert.rejects(s.install(src, { user: "u", grant: ["*"] }), /Grant "net:api.example.com"/);
  await assert.rejects(s.install(feature(`export const network = ["example.com"];`), { user: "u", grant: ["net:example.com"] }), /doesn't allow/);
  await assert.rejects(s.install(feature(`export const network = ["https://x.example.com"];`), { user: "u" }), /should be a domain/);
  const f = await s.install(src, { user: "u", grant: ["net:api.example.com"] });
  const out = await f.run("go");
  assert.equal(out.status, 200);
  assert.equal(out.body, "hello");
  assert.equal(out.headers["set-cookie"], undefined, "cookies never reach the feature");
  f.uninstall();
});

test("network: requests are pinned to https, the granted hosts, and safe options", async () => {
  const fetch = fakeFetch();
  const s = surface({ name: "S", network: ["api.example.com", "other.example.org"], fetch });
  const f = await s.install(
    feature(`export const network = ["api.example.com"]; export const commands = {
      ok: () => graft.net.fetch({ url: "https://api.example.com/v1?q=1", method: "post", headers: { "x-key": "k" }, body: "{}" }),
      notGranted: () => graft.net.fetch({ url: "https://other.example.org/" }),
      http: () => graft.net.fetch({ url: "http://api.example.com/" }),
      port: () => graft.net.fetch({ url: "https://api.example.com:8443/" }),
      creds: () => graft.net.fetch({ url: "https://a:b@api.example.com/" }),
      cookie: () => graft.net.fetch({ url: "https://api.example.com/", headers: { Cookie: "x" } }),
      getBody: () => graft.net.fetch({ url: "https://api.example.com/", body: "x" }),
      trace: () => graft.net.fetch({ url: "https://api.example.com/", method: "TRACE" }),
      lookalike: () => graft.net.fetch({ url: "https://api.example.com.evil.net/" }),
      ip: () => graft.net.fetch({ url: "https://127.0.0.1/" }),
    };`),
    { user: "u", grant: ["net:api.example.com"] },
  );
  await f.run("ok");
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, "https://api.example.com/v1?q=1");
  assert.equal(fetch.calls[0].init.method, "POST");
  assert.equal(fetch.calls[0].init.redirect, "manual");
  assert.equal(fetch.calls[0].init.credentials, "omit");
  const refused = { notGranted: /isn't allowed/, http: /only https/, port: /default HTTPS port/, creds: /credentials/, cookie: /"Cookie" header/, getBody: /can't have a body/, trace: /method must be/, lookalike: /isn't allowed/, ip: /isn't allowed/ };
  for (const [command, pattern] of Object.entries(refused)) await assert.rejects(f.run(command), pattern, command);
  assert.equal(fetch.calls.length, 1, "refused requests never reach the network");
  assert.ok(s.auditLog.filter((e) => e.capability === "net.fetch").length >= 10, "network calls are audited");
  f.uninstall();
});

test("network: redirects come back unfollowed, big responses and failures are contained", async () => {
  let mode = "redirect";
  const fetch = fakeFetch(() => {
    if (mode === "redirect") return new Response(null, { status: 302, headers: { location: "https://evil.example.net/" } });
    if (mode === "big") return new Response("x".repeat(1024 * 1024 + 1));
    throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
  });
  const s = surface({ name: "S", network: ["api.example.com"], fetch });
  const f = await s.install(feature(`export const network = ["api.example.com"]; export const commands = { go: () => graft.net.fetch({ url: "https://api.example.com/" }) };`), { user: "u", grant: ["net:api.example.com"] });
  const out = await f.run("go");
  assert.equal(out.status, 302);
  assert.equal(out.headers.location, "https://evil.example.net/");
  assert.equal(fetch.calls.length, 1);
  mode = "big";
  await assert.rejects(f.run("go"), /larger than 1 MB/);
  mode = "fail";
  await assert.rejects(f.run("go"), /request to api.example.com ENOTFOUND/);
  f.uninstall();
});

test("network: revoking a domain takes effect on the next request", async () => {
  let allowed = true;
  const s = surface({ name: "S", network: ["api.example.com"], fetch: fakeFetch(), canGrant: () => allowed });
  const f = await s.install(feature(`export const network = ["api.example.com"]; export const commands = { go: () => graft.net.fetch({ url: "https://api.example.com/" }) };`), { user: "u", grant: ["net:api.example.com"] });
  await f.run("go");
  allowed = false;
  await assert.rejects(f.run("go"), /no longer allowed/);
  assert.match(f.giveBack(), /net\.fetch` → api\.example\.com \| `net:api\.example\.com`/);
  f.uninstall();
});

// ── scheduled events ─────────────────────────────────────────────────────

test("schedule: off unless the surface runs it", async () => {
  const s = surface({ name: "S" });
  await assert.rejects(s.install(feature(`export const on = { "every.day": () => 1 };`), { user: "u" }), /doesn't run scheduled events/);
  assert.throws(() => surface({ name: "S", events: { "every.week": "x" } }), /built in/);
  assert.throws(() => surface({ name: "S", capabilities: { "storage.wipe": { does: "x", run: () => 1 } } }), /built in/);
});

test("schedule: fires each period once, in install order, acting as each feature's user", async () => {
  const s = surface({ name: "S", schedule: true });
  const src = (tag) => feature(`export const on = {
    "every.day": async (p) => { const n = (await graft.storage.get({ key: "n" })) ?? 0; await graft.storage.set({ key: "n", value: n + 1 }); return "${tag} " + p.day; },
    "every.month": (p) => "${tag} month " + p.month,
  }; export const commands = { count: () => graft.storage.get({ key: "n" }) };`);
  const a = await s.install(src("a"), { user: "ana", name: "daily" });
  const b = await s.install(src("b"), { user: "bo", name: "daily" });

  assert.deepEqual(await s.tick(new Date()), [], "nothing fires in the period it was installed");
  const tomorrow = new Date(Date.now() + 86_400_000);
  const fired = await s.tick(tomorrow);
  const day = fired.filter((d) => d.event === "every.day");
  assert.deepEqual(day.map((d) => d.id), [a.id, b.id], "install order");
  assert.ok(day.every((d) => d.ok && d.result.endsWith(day[0].result.split(" ")[1])));
  assert.deepEqual(await s.tick(tomorrow), [], "same period fires once");
  await s.tick(new Date(Date.now() + 10 * 86_400_000));
  assert.equal(await a.run("count"), 2, "ten missed days fire once, not ten times");
  assert.equal(await b.run("count"), 2, "each user's feature keeps its own storage");
  const nextMonth = new Date();
  nextMonth.setMonth(nextMonth.getMonth() + 2, 1);
  assert.ok((await s.tick(nextMonth)).some((d) => d.event === "every.month"));
  a.uninstall();
  b.uninstall();
  s.close();
});

test("schedule: an injected clock drives time.now and scheduled events together", async () => {
  let at = new Date(2026, 11, 9, 9);
  const s = surface({ name: "S", schedule: true, now: () => at });
  const f = await s.install(feature(`export const on = { "every.month": async (p) => ({ fired: p.month, previous: p.previous, now: (await graft.time.now()).day }) };`), { user: "u" });
  at = new Date(2027, 0, 1, 9);
  const [d] = await s.tick();
  assert.deepEqual(d.result, { fired: "2027-01", previous: "2026-12", now: "2027-01-01" });
  f.uninstall();
  s.close();
});

// ── regressions from the 0.2 security review ─────────────────────────────

test("review: storage quota counts bytes, not characters", async () => {
  const s = surface({ name: "S", limits: { ms: 2000 } });
  const f = await s.install(feature(`export const commands = { cjk: () => graft.storage.set({ key: "k", value: "中".repeat(100000) }) };`), { user: "u" });
  await assert.rejects(f.run("cjk"), /would exceed 256 KB/, "100k CJK chars is ~300 KB of UTF-8");
  f.uninstall();
});

test("review: at most 4 network requests in flight per feature", async () => {
  let inFlight = 0;
  let peak = 0;
  const fetch = async () => {
    peak = Math.max(peak, ++inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    return new Response("ok");
  };
  const s = surface({ name: "S", network: ["api.example.com"], fetch, limits: { ms: 3000 } });
  const f = await s.install(feature(`export const network = ["api.example.com"]; export const commands = { burst: async () => (await Promise.all(Array.from({ length: 40 }, () => graft.net.fetch({ url: "https://api.example.com/" })))).length };`), { user: "u", grant: ["net:api.example.com"] });
  assert.equal(await f.run("burst"), 40);
  assert.ok(peak <= 4, `peak was ${peak}`);
  assert.equal(s.auditLog.at(-1).detail, "GET api.example.com", "audit records where requests went");
  f.uninstall();
});

test("review: periods missed while the host was down still fire once after restart", async () => {
  const store = new Map();
  let at = new Date(2026, 11, 9, 9);
  const src = feature(`export const on = { "every.day": (p) => p.day };`);
  const before = surface({ name: "S", schedule: true, store, now: () => at });
  const f1 = await before.install(src, { user: "u", name: "daily" });
  f1.uninstall();
  before.close();

  at = new Date(2026, 11, 12, 9);
  const after = surface({ name: "S", schedule: true, store, now: () => at });
  const f2 = await after.install(src, { user: "u", name: "daily" });
  const fired = await after.tick();
  assert.deepEqual(fired.map((d) => d.result), ["2026-12-12"], "the missed days fire once on restart");
  assert.deepEqual(await after.tick(new Date(2026, 11, 10, 9)), [], "an earlier clock never re-fires");
  f2.uninstall();
  after.close();
});

test("review: storage namespaces can't collide through crafted user or name strings", async () => {
  const s = surface({ name: "S" });
  const src = feature(`export const commands = { put: () => graft.storage.set({ key: "k", value: 1 }), get: () => graft.storage.get({ key: "k" }) };`);
  const a = await s.install(src, { user: "a\u0000name:b", name: "c" });
  const b = await s.install(src, { user: "a", name: "b\u0000name:c" });
  await a.run("put");
  assert.equal(await b.run("get"), null);
  a.uninstall();
  b.uninstall();
});

test("review: storage of an unnamed feature is removed on uninstall", async () => {
  const store = new Map();
  const s = surface({ name: "S", store });
  const f = await s.install(feature(`export const commands = { put: () => graft.storage.set({ key: "k", value: 1 }) };`), { user: "u" });
  await f.run("put");
  assert.equal(store.size, 3);
  await f.uninstall();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual([...store.keys()].sort(), ['["installs","u"]', '["installs"]']);
  assert.equal(store.get('["installs","u"]'), "[]");
});

test("secrets live in the host's secretStore, apart from feature storage, and a store without delete still works", async () => {
  const kept = new Map();
  const secretStore = { get: async (k) => kept.get(k), set: async (k, v) => void kept.set(k, v) };
  const store = new Map();
  const seen = [];
  const s = surface({
    name: "T", network: ["api.example.com"], store, secretStore,
    secrets: { key: { domain: "api.example.com", does: "A key." } },
    fetch: async (url, init) => (seen.push(init.headers.Authorization), new Response("ok")),
  });
  await s.setSecret("ana", "key", "sk-ana-12345678");
  assert.deepEqual([...kept.keys()], ['["ana","key"]']);
  const f = await s.install(feature(`export const network = ["api.example.com"]; export const secrets = ["key"];
    export const commands = { go: () => graft.net.fetch({ url: "https://api.example.com/", secret: "key" }), keys: () => graft.storage.keys() };`),
  { user: "ana", grant: ["net:api.example.com", "secret:key"] });
  await f.run("go");
  assert.deepEqual(seen, ["Bearer sk-ana-12345678"]);
  assert.deepEqual(await f.run("keys"), []);
  assert.deepEqual([...store.keys()].sort(), ['["installs","ana"]', '["installs"]'], "only what's installed: no secret in the store");
  assert.ok(![...store.values()].join().includes("sk-ana"));
  await s.setSecret("ana", "key", null);
  assert.deepEqual((await s.secrets("ana")).map((x) => x.stored), [false]);
  await assert.rejects(f.run("go"), /hasn't stored the "key" secret/);
  f.uninstall();
});
