// Runs the language-neutral conformance suite (conformance/cases) against the
// reference SDK. MUST-level cases fail the build; SHOULD-level ones are skipped
// with a note when they fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadSuite, runCase } from "../conformance/run.js";

for (const c of await loadSuite()) {
  test(`conformance: ${c.file} › ${c.name} [${c.spec}]`, async (t) => {
    const { ok, reason } = await runCase(c);
    if (!ok && c.level === "should") return t.skip(`SHOULD-level: ${reason}`);
    assert.ok(ok, reason);
  });
}
