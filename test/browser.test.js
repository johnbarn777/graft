// What keeps the browser entry loadable in a browser. Behaviour is checked in a real one: npm run conformance:browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { moduleGraph, resolveImport, ROOT } from "../conformance/browser/graph.js";
import * as nodeEntry from "../src/index.js";
import * as browserEntry from "../src/browser.js";
import { sha256 } from "../src/sha256.js";

const SRC = join(ROOT, "src/");
const entry = resolveImport("graft-sdk", join(ROOT, "test/browser.test.js"));

test("browser: nothing the browser entry can load is Node's", () => {
  assert.equal(entry, join(SRC, "browser.js"));
  const graph = moduleGraph(entry);
  assert.ok(graph.has(join(SRC, "surface.js")) && graph.has(join(SRC, "sandbox.js")), "the walk should reach the core");
  assert.ok([...graph.keys()].some((f) => f.endsWith("quickjs-wasmfile-release-sync/dist/emscripten-module.browser.mjs")), "the walk should reach the engine");
  for (const [file, source] of graph) {
    if (!file.startsWith(SRC)) continue;
    const [line] = source.split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l) && /\b(Buffer|process|__dirname|__filename|setImmediate)\b|\brequire\(/.test(l));
    assert.equal(line, undefined, `${file} uses a Node global, and browsers load this file. Use what both have, or move it to a file only src/index.js or bin/ loads (the word in a comment at the end of a line counts too)`);
  }
});

test("browser: both entries export the same names, and Node's own say they need Node", () => {
  assert.deepEqual(Object.keys(browserEntry).sort(), Object.keys(nodeEntry).sort());
  assert.equal(browserEntry.surface, nodeEntry.surface);
  assert.throws(() => browserEntry.serve(), /serve\(\) needs Node/);
  assert.throws(() => browserEntry.endpoint(), /endpoint\(\) needs Node/);
});

test("browser: sha256 gives node:crypto's hashes", () => {
  const texts = ["", "abc", "x".repeat(1_000_000)];
  for (let n = 1; n < 200; n++) texts.push("a".repeat(n), "é😀\ud800".repeat(n));
  for (const text of texts) assert.equal(sha256(text), createHash("sha256").update(text).digest("hex"));
});

test("browser: a redirect the browser hides fails, naming the fix", async () => {
  const hidden = { type: "opaqueredirect", status: 0, ok: false, headers: new Headers(), body: null };
  const s = nodeEntry.surface({ name: "S", network: ["a.example.com"], fetch: async () => hidden });
  const f = await s.install(`export const network = ["a.example.com"]; export const commands = { go: () => graft.net.fetch({ url: "https://a.example.com/" }) };`, { user: "u", grant: ["net:a.example.com"] });
  await assert.rejects(f.run("go"), /a\.example\.com answered with a redirect.*Request the final URL/);
  f.uninstall();
});
