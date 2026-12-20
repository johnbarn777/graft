// graft mcp, run as an MCP client would: JSON-RPC lines in on stdin, lines out on stdout, and the request files.
// The rules of the server are in conformance/cases/mcp.json; this checks the command around them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { guideParts } from "../src/mcp.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const notes = join(root, "examples/notes");
const tagger = readFileSync(join(notes, "features/todo-tagger.js"), "utf8");
const mcp = (cwd, lines, args = []) => {
  const r = spawnSync(process.execPath, [join(root, "bin/graft.js"), "mcp", ...args], {
    cwd, encoding: "utf8", input: lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n",
  });
  return { ...r, answers: r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
};
const call = (id, name, args) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

/** A folder whose graft.dev.js is Notes', so requests land there and not in the repo. */
function notesHost() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "graft-mcp-")));
  writeFileSync(join(dir, "graft.dev.js"), `export { default } from ${JSON.stringify(pathToFileURL(join(notes, "graft.dev.js")).href)};\n`);
  return dir;
}

test("graft mcp answers in order over stdio, and saves a request next to graft.dev.js without installing it", () => {
  const dir = notesHost();
  try {
    const r = mcp(dir, [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      call(3, "try", { code: tagger, args: ["Show my TODOs"] }),
      call(4, "request_install", { code: tagger, why: "Lists my TODOs." }),
      "",
      "not json",
    ]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.answers.map((a) => a.id), [1, 2, 3, 4, null]);
    assert.equal(r.answers[0].result.serverInfo.title, "Notes (Graft developer mode)");
    assert.deepEqual(r.answers[1].result.tools.map((t) => t.name), ["guide", "try", "migrate", "request_install"]);
    assert.equal(r.answers[2].result.isError, false);
    assert.match(r.answers[2].result.content[0].text, /OK: every step worked\.\n$/);
    const asked = r.answers[3].result.structuredContent;
    assert.deepEqual(asked.request.grant, ["notes:read", "notes:write", "ai"]);
    assert.equal(asked.saved, `${join(dir, "graft-requests", "todo-tagger.md")}, with the code next to it in todo-tagger.js`);
    assert.equal(readFileSync(join(dir, "graft-requests", "todo-tagger.js"), "utf8"), tagger);
    const md = readFileSync(join(dir, "graft-requests", "todo-tagger.md"), "utf8");
    assert.match(md, /^# Install request: TODO tagger\n/);
    assert.match(md, /- `notes:write`, so that it:\n  - calls notes\.update \(write\)/);
    assert.match(md, /Why: Lists my TODOs\./);
    const kept = JSON.parse(readFileSync(join(dir, "graft-requests", "todo-tagger.json"), "utf8"));
    assert.deepEqual(kept, { ...asked.request, tried: ["Show my TODOs"], surfaceVersion: "1.0.0" });
    assert.equal(r.answers[4].error.code, -32700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("what the host prints goes to stderr, so it never breaks the protocol on stdout", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "graft-mcp-chatty-")));
  try {
    writeFileSync(join(dir, "graft.dev.js"), `console.log("loading the app");\nexport { default } from ${JSON.stringify(pathToFileURL(join(notes, "graft.dev.js")).href)};\n`);
    const r = mcp(dir, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.answers, [{ jsonrpc: "2.0", id: 1, result: {} }]);
    assert.match(r.stderr, /loading the app/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("graft mcp refuses to start without a developer mode, or with extra arguments, naming the fix", () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-mcp-nodev-"));
  try {
    writeFileSync(join(dir, "graft.dev.js"), `import { surface } from ${JSON.stringify(pathToFileURL(join(root, "src/index.js")).href)};\nexport default surface({ name: "Plain", capabilities: {} });\n`);
    const none = mcp(dir, []);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /Plain has no developer mode, so graft mcp has nothing to serve\. Add devMode/);
    const extra = mcp(notes, [], ["--frob"]);
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /graft mcp takes no arguments but --host and --extensions; remove --frob/);
    assert.equal(existsSync(join(dir, "graft-requests")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("graft contract prints the contract to save, and graft migrate compares a feature's code with a saved one", () => {
  const dir = notesHost();
  const graft = (...args) => spawnSync(process.execPath, [join(root, "bin/graft.js"), ...args], { cwd: dir, encoding: "utf8" });
  try {
    writeFileSync(join(dir, "tagger.js"), tagger);
    const none = graft("migrate", "tagger.js");
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no saved contract of Notes.*graft contract > contracts\/<version>\.json/);

    const now = graft("contract");
    assert.equal(now.status, 0, now.stderr);
    const old = JSON.parse(now.stdout);
    assert.equal(old.version, "1.0.0");
    old.version = "0.9.0";
    old.capabilities.find((c) => c.name === "notes.update").input.reason = "string";
    mkdirSync(join(dir, "contracts"));
    writeFileSync(join(dir, "contracts", "0.9.0.json"), JSON.stringify(old));

    const made = graft("migrate", "tagger.js");
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, /^# Migrate "TODO tagger" to Notes 1\.0\.0\n/);
    assert.match(made.stdout, /"notes\.update" takes different input: "reason" is gone/);
    assert.ok(made.stdout.includes(tagger.trimEnd()));
    assert.match(graft("migrate", "tagger.js", "--from", "0.8.0").stderr, /no saved contract of Notes 0\.8\.0\. Saved: 0\.9\.0/);
    assert.match(graft("migrate").stderr, /graft migrate takes the feature's file/);
    assert.match(graft("migrate", "tagger.js", "--from").stderr, /--from needs the version/);
    writeFileSync(join(dir, "contracts", "bad.json"), "{");
    assert.match(graft("migrate", "tagger.js").stderr, /bad\.json can't be read as JSON.*graft contract/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a long guide's parts each fit, start at a section where they can, and join to the whole guide", () => {
  for (const file of ["examples/actual-budget/GRAFT.md", "examples/actual-budget/extensions/GRAFT.md"]) {
    const guide = readFileSync(join(root, file), "utf8");
    const parts = guideParts(guide);
    assert.equal(parts.join(""), guide);
    assert.ok(parts.length > 1 && parts.every((p) => p.length <= 10000), String(parts.map((p) => p.length)));
    assert.ok(parts.slice(1).every((p) => p.startsWith("## ")));
  }
  const lines = "## One\n" + "a line of text\n".repeat(50);
  const split = guideParts(lines, 100);
  assert.equal(split.join(""), lines);
  assert.ok(split.every((p) => p.length <= 100 && p.endsWith("\n")));
});
