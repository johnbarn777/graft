// The conformance suite in a browser, on the page or in a web worker: the same cases and steps as run.js, against the
// package's browser entry. A case is left out only if it needs graft serve's endpoint() or panel(), which are
// Node's, or needs Graft to follow async work, which browsers can't do yet, or runs features on another thread.
import { surface, endpoint } from "graft-sdk";
import * as devmode from "../../src/devmode.js";
import * as mcp from "../../src/mcp.js";
import * as versions from "../../src/versions.js";
import { casesOf, runCase } from "../runner.js";

const NODE_ONLY = ["serve", "http", "tool", "panel"];
const getJSON = async (path) => (await fetch(path)).json();

/** What only a browser can show, in the shape of a case. */
const BROWSER_CASES = [
  {
    file: "browser", name: "a redirect, whose target browsers hide, fails and says so", spec: "8, Network",
    async run() {
      const s = surface({ name: "Test", network: ["api.example.com"], fetch: (url, init) => fetch("/redirect", init) });
      const f = await s.install(`export const network = ["api.example.com"]; export const commands = { go: () => graft.net.fetch({ url: "https://api.example.com/" }) };`, { user: "u", grant: ["net:api.example.com"] });
      const said = await f.run("go").then((r) => JSON.stringify(r), (error) => error.message);
      f.uninstall();
      return said.includes("api.example.com answered with a redirect") ? { ok: true } : { ok: false, reason: said };
    },
  },
  {
    file: "browser", name: "endpoint says it needs Node", spec: "13",
    async run() {
      try {
        endpoint();
      } catch (error) {
        if (error.message.includes("needs Node")) return { ok: true };
      }
      return { ok: false, reason: "endpoint() should throw an error that says it needs Node" };
    },
  },
];

/** Run every case that applies, or one file's. Returns { where, passed, total, excluded, failures, files }. */
export async function runInBrowser(where, only) {
  const files = (await getJSON("/cases")).filter((f) => !only || f === `${only}.json`);
  const suite = (await Promise.all(files.map(async (f) => casesOf(f.replace(/\.json$/, ""), await getJSON(`/conformance/cases/${f}`))))).flat();
  const report = { where, passed: 0, total: 0, excluded: {}, failures: [], files: {} };
  for (const c of [...suite, ...(only ? [] : BROWSER_CASES)]) {
    if (c.file === "causes" || c.async || c.threads || c.steps?.some((step) => [step, ...(step.together ?? [])].some((one) => NODE_ONLY.some((kind) => kind in one)))) {
      report.excluded[c.file] = (report.excluded[c.file] ?? 0) + 1;
      continue;
    }
    const { ok, reason } = await (c.run ? c.run() : runCase(c, { surface, devmode, mcp, versions }));
    const file = (report.files[c.file] ??= { passed: 0, total: 0 });
    file.total++;
    report.total++;
    if (ok) file.passed++, report.passed++;
    else report.failures.push(`${c.file} › ${c.name} [${c.spec}]${c.level === "should" ? " (SHOULD)" : ""}: ${reason}`);
  }
  return report;
}
