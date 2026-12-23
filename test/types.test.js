// src/index.d.ts is written by hand, so these check it against the running code: a strict app compiles, every
// option and public member is declared, and what the methods really return fits its declared type.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { surface, endpoint, panel, serve } from "../src/index.js";
import { requestOf } from "../src/mcp.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc");
const app = await realpath(await mkdtemp(join(tmpdir(), "graft-types-")));
after(() => rm(app, { recursive: true, force: true }));
await mkdir(join(app, "node_modules"));
await symlink(root, join(app, "node_modules/graft-sdk"));
await symlink(join(root, "node_modules/zod"), join(app, "node_modules/zod"));
await writeFile(join(app, "package.json"), '{ "type": "module" }');

/** What tsc says about files in an app that depends on graft-sdk: "" when they compile. */
const compile = (files, ...options) =>
  new Promise((done) => {
    const args = [tsc, "--noEmit", "--strict", "--target", "es2022", "--lib", "es2022,dom,dom.iterable", ...options, ...files];
    execFile(process.execPath, args, { cwd: app }, (error, out) => done(error ? out || String(error) : ""));
  });

test("an app under strict settings compiles, and its mistakes don't", async () => {
  await cp(join(root, "test/types"), app, { recursive: true });
  const [bundled, node] = await Promise.all([
    compile(["app.ts", "web.ts"], "--module", "esnext", "--moduleResolution", "bundler", "--exactOptionalPropertyTypes", "--noUncheckedIndexedAccess"),
    compile(["app.ts", "web.ts"], "--module", "nodenext"),
  ]);
  assert.equal(bundled, "");
  assert.equal(node, "");
});

/** Public in the code only because other files of ours, or `graft` itself, read them. Hosts don't need them. */
const INTERNAL = {
  Surface: ["devMode", "authenticate", "timeZone", "approvalEffects", "hooks", "secretSpecs", "capabilities", "events", "canGrant", "onAudit", "limits", "network", "schedule", "fetchImpl", "now", "extensionsUser", "builtins", "allEvents"],
  Feature: ["storageKey", "netSlots", "surface", "sandbox"],
};
const members = (value, internal) =>
  [...Object.keys(value), ...Object.getOwnPropertyNames(Object.getPrototypeOf(value))].filter((k) => k !== "constructor" && !k.startsWith("_") && !internal.includes(k));

/** The names of the options a function reads from its last argument. */
function optionsOf(call, given) {
  const read = new Set();
  call(new Proxy(given, { get: (target, key) => (typeof key === "string" && read.add(key), target[key]) }));
  return [...read];
}

test("the types match what the code takes and returns", async () => {
  const lines = ['import type * as G from "graft-sdk";', "type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;"];
  const union = (names) => names.map((n) => JSON.stringify(n)).join(" | ");
  const keys = (type, names) => lines.push(`{ const same: Same<keyof ${type}, ${union(names)}> = true; }`);
  // A literal is also refused for a field its type doesn't have.
  const value = (type, v) => lines.push(`{ const real: ${type} = ${JSON.stringify(v)}; }`);

  let clock = new Date("2026-01-01T10:00:00Z");
  const define = () => surface({
    name: "T",
    about: "About.",
    capabilities: {
      "t.read": { does: "Reads.", effect: "read", input: { id: "string?" }, deprecated: "Use t.other", run: () => 1 },
      "t.find": { does: "Finds.", input: { type: "object", properties: { tags: { type: "array", items: { type: "string" } } }, required: ["tags"] }, run: () => 1 },
      "t.wipe": { does: "Wipes.", label: "Wipe it", explain: () => "All of it", effect: "destructive", run: () => null },
    },
    events: { "t.saved": { means: "Saved.", label: "You save", deprecated: "Goes." }, "t.new": "New." },
    before: { "t.import": { means: "Importing.", changes: { n: "number" }, deprecated: "Goes." }, "t.plain": { means: "Plain.", label: "Plain" } },
    network: ["api.example.com"],
    secrets: { key: { domain: "api.example.com", does: "A key." } },
    extensions: { user: "admin" },
    schedule: true,
    now: () => clock,
    devMode: () => ({ surface: define(), user: "ana" }),
  });
  const s = define();

  after(() => s.close());
  await s.extensions.install(`export const on = { "before.feature.install": ({ name }) => (name === "Bad" ? { veto: "No" } : undefined) };`, { user: "admin", grant: ["*"], name: "Gate" });
  const source = `
    export const needs = ["t.read", "t.wipe"];
    export const commands = { go: { does: "Goes.", input: { n: "number?" }, run: async () => { console.log("hi"); return graft.t.read({}); } }, wipe: () => graft.t.wipe() };
    export const on = {
      "t.saved": () => 1, "t.new": () => { throw new Error("no"); }, "every.day": () => 1, "every.hour": () => { throw new Error("no"); },
      "before.t.import": ({ n }) => { if (n > 5) return { veto: "Too many" }; if (n > 1) return { change: { n: 1 } }; throw new Error("no"); },
    };`;
  const f = await s.install(source, { user: "ana", grant: ["*"], name: "F", origin: "here" });
  await assert.rejects(s.install(source, { user: "ana", grant: ["*"], name: "Bad" }), /No/);
  await f.run("go");
  await assert.rejects(f.run("wipe"), /approval/);

  keys("G.Surface", members(s, INTERNAL.Surface));
  keys("G.Feature", members(f, INTERNAL.Feature));
  keys("G.SurfaceOptions", optionsOf(surface, { name: "x" }));
  const served = { authenticate: () => null, name: "x" };
  const respond = optionsOf((o) => endpoint(surface(served), o), { dev: s });
  keys("G.EndpointOptions", [...respond, "onRequest"]);
  keys("G.PanelOptions", optionsOf((o) => panel(s, o), { user: () => "ana" }));
  await assert.rejects(serve(surface(served), { port: 0 }), /developer mode/);

  value("G.Contract", s.contract);
  value("G.Inspection", await s.inspect(source));
  value("Awaited<ReturnType<G.Surface['kept']>>", await s.kept("ana"));
  value("string[]", s.scopes);
  value("G.Feature['stats']", f.stats);
  value("G.Feature['logs']", f.logs);
  assert.equal(f.logs.length, 1);
  value("Omit<G.Command, 'run'>[]", s.commands("ana").map(({ run, ...c }) => c));
  const waiting = await s.approvals("ana");
  assert.equal(waiting.length, 1);
  value("G.Approval[]", waiting);
  value("G.Approval", await s.deny(waiting[0].id));
  for (const event of ["t.saved", "t.new"]) value("G.Delivery[]", await s.emit(event, {}, { user: "ana" }));
  for (const n of [1, 2, 9]) value("G.BeforeResult<{ n: number }>", await s.before("t.import", { n }, { user: "ana" }));
  clock = new Date("2026-01-02T12:00:00Z");
  const fired = await s.tick();
  assert.deepEqual(fired.map((d) => d.ok).sort(), [false, true]);
  value("G.ScheduledDelivery[]", fired);
  value("Awaited<ReturnType<G.Surface['secrets']>>", await s.secrets("ana"));
  value("Awaited<ReturnType<G.Surface['restore']>>", await s.restore());
  const made = await requestOf(s, source, { tried: ["--run", "go"] });
  await s._requestInstall("ana", made);
  value("G.InstallRequest[]", await s.installRequests("ana"));
  await f.uninstall();
  assert.deepEqual([...new Set(s.auditLog.map((e) => e.outcome))].sort(), ["installed", "refused", "uninstalled", undefined].sort());
  value("G.AuditEntry[]", s.auditLog);

  await writeFile(join(app, "real.ts"), lines.join("\n"));
  const said = await compile(["real.ts"], "--module", "nodenext");
  assert.equal(said, "", `${said}\n${lines.map((l, i) => `${i + 1}: ${l.slice(0, 600)}`).join("\n")}`);
});
