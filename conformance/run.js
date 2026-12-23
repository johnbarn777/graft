// The Node runner for the Graft conformance suite. It reads the language-neutral
// cases in ./cases and runs them against a host SDK, with the steps in ./runner.js.
// ./browser runs the same steps in a browser, and a Python SDK ships its own runner
// over the same cases. The case format is documented in ./README.md.
//
//   node conformance/run.js            run every case
//   node conformance/run.js network    run the cases in cases/network.json
import { readdir, readFile } from "node:fs/promises";
import { surface } from "../src/index.js";
import * as devmode from "../src/devmode.js";
import * as mcp from "../src/mcp.js";
import * as versions from "../src/versions.js";
import * as serving from "../src/serve.js";
import { panel } from "../src/panel.js";
import { casesOf, runCase as run } from "./runner.js";

const CASES = new URL("./cases/", import.meta.url);

export async function loadSuite(only) {
  const files = (await readdir(CASES)).filter((f) => f.endsWith(".json") && (!only || f === `${only}.json`)).sort();
  const suite = [];
  for (const file of files) {
    suite.push(...casesOf(file.replace(/\.json$/, ""), JSON.parse(await readFile(new URL(file, CASES), "utf8"))));
  }
  return suite;
}

/** Run one case against the reference SDK, or against the modules given in its place. */
export const runCase = (c, modules = {}) => run(c, { surface, devmode, mcp, versions, serving, panel, ...modules });

export async function runSuite(options = {}) {
  const suite = await loadSuite(options.only);
  const results = [];
  for (const c of suite) results.push({ c, ...(await runCase(c, options)) });
  return results;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const results = await runSuite({ only: process.argv[2] });
  let mustFailed = 0;
  let shouldFailed = 0;
  for (const { c, ok, reason } of results) {
    const should = c.level === "should";
    if (!ok) should ? shouldFailed++ : mustFailed++;
    console.log(`${ok ? "✓" : should ? "!" : "✗"} ${c.file} › ${c.name} [${c.spec}]${ok ? "" : `\n    ${reason}`}`);
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed} of ${results.length} cases passed${shouldFailed ? ` (${shouldFailed} SHOULD-level warnings)` : ""}.`);
  console.log(mustFailed ? "Not Graft-compatible." : `Graft-compatible with the Graft Protocol ${(await import("../src/index.js")).SPEC}.`);
  process.exit(mustFailed ? 1 : 0);
}
