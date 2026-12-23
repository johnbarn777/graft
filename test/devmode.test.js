// graft try and graft guide, run as a person or an agent would: the CLI, its output and its exit code.
// The rules of developer mode are in conformance/cases/devmode.json; this checks the command around them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const notes = join(root, "examples/notes");
const graft = (args, cwd = notes) => spawnSync(process.execPath, [join(root, "bin/graft.js"), ...args], { cwd, encoding: "utf8" });

test("graft guide prints the app's GRAFT.md", () => {
  const r = graft(["guide"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, readFileSync(join(notes, "GRAFT.md"), "utf8"));
  assert.match(r.stdout, /## Trying a feature/);
});

test("graft try with no file lists the app's steps and sample data", () => {
  const r = graft(["try"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /# Notes: developer mode/);
  assert.match(r.stdout, /### Ana's notes/);
});

test("a run that works exits 0 and says OK; one that fails exits 1 and names the step", () => {
  const ok = graft(["try", "features/todo-tagger.js", "Show my TODOs"]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /## 1\. Run "Show my TODOs"/);
  assert.match(ok.stdout, /\nOK: every step worked\.\n$/);
  const bad = graft(["try", "features/todo-tagger.js", "--emit", "note.saved", "{}"]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /FAILED: step 1 \(Emit note\.saved\)\.\n$/);
  const refused = graft(["try", "features/todo-tagger.js", "--grant", "notes:read"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /## Install failed\n.*notes:write/);
});

test("--json prints the report", () => {
  const r = graft(["try", "features/todo-tagger.js", "Show my TODOs", "--json"]);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.user, "ana");
  assert.equal(report.steps[0].result.length, 2);
});

test("wrong arguments exit 1 with an error that names the fix", () => {
  const r = graft(["try", "features/todo-tagger.js", "--frob"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /## Error\nUnknown option --frob\. Steps: --run/);
  const missing = graft(["try", "features/nope.js"]);
  assert.match(missing.stderr, /Can't read features\/nope\.js/);
});

test("a developer mode that fails to load names the app's own file and line, whichever way it was loaded", () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-broken-"));
  try {
    const sdk = JSON.stringify(join(root, "src/index.js"));
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    writeFileSync(join(dir, "db.js"), "export const a = 1;\n\nexport const at = __dirname;\n");
    writeFileSync(join(dir, "typo.js"), "export const a = 1;\nexport const b = };\n");
    const run = (code) => {
      writeFileSync(join(dir, "graft.dev.js"), code);
      const r = graft(["try"], dir);
      assert.equal(r.status, 1);
      return r.stderr;
    };
    assert.match(run('import "./db.js";'), /graft\.dev\.js didn't load: __dirname is not defined.* \(\/.*\/db\.js:3\)/s);
    assert.match(run('import "./typo.js";'), /graft\.dev\.js didn't load: Unexpected token '}'\. .*node --check/);
    assert.match(run(`import { surface } from ${sdk};\nexport default surface({ name: "App", devMode: async () => import("./db.js") });`), /App's devMode failed: __dirname is not defined.* \(\/.*\/db\.js:3\)/s);
    assert.match(run('import "./nowhere.js";'), /graft\.dev\.js didn't load: Cannot find module .*nowhere\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("graft finds graft.dev.js in a folder above, or takes --host", () => {
  assert.equal(graft(["try"], join(notes, "features")).status, 0);
  const empty = mkdtempSync(join(tmpdir(), "graft-nohost-"));
  try {
    const none = graft(["try"], empty);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /No graft\.dev\.js here or in a folder above\. Run graft in the app's folder, or pass --host/);
    const given = graft(["try", join(notes, "features/todo-tagger.js"), "--host", join(notes, "graft.dev.js")], empty);
    assert.equal(given.status, 0, given.stderr);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("graft new writes the template, named after the file, that runs as it is; it never overwrites", () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-new-"));
  try {
    const file = join(dir, "show-todos.js");
    const made = graft(["new", file]);
    assert.equal(made.status, 0, made.stderr);
    assert.match(made.stdout, /named "Show todos"\. It runs as it is:\n {2}graft try .*show-todos\.js "Do the thing"\n$/);
    assert.match(readFileSync(file, "utf8"), /^export const name = "Show todos";\n/);
    assert.equal(graft(["try", file, "Do the thing"]).status, 0);
    writeFileSync(file, "// mine\n");
    const again = graft(["new", file]);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /already exists\. Pick another name/);
    assert.equal(readFileSync(file, "utf8"), "// mine\n");
    assert.match(graft(["new", join(dir, "x.ts")]).stderr, /ending in \.js: graft new my-feature\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
