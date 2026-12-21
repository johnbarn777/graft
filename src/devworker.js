// One developer-mode call in a process of its own, for serve.js: it loads the app's graft.dev.js, so sample data and
// code nobody has approved yet stay out of the process that holds the real app, and can be stopped with it.
// The parent sends { op, args } once and reads { value } or { error } back as JSON from fd 4, cut down here so the
// parent never holds what a feature made big. When the parent goes, so does this.
import { createWriteStream } from "node:fs";
import { clipReport, requestOf, MCP_TRY } from "./mcp.js";
import { tryFeature } from "./devmode.js";
import { migrationBrief } from "./versions.js";
import { CONTRACTS, loadSurface, readAll } from "./hostfile.js";
import { hostError } from "./surface.js";

const [, , file] = process.argv;
for (const level of ["log", "info", "debug"]) console[level] = (...args) => console.error(...args);
process.once("disconnect", () => process.exit(1));

/** Run something of the host's: what goes wrong there names its files and data, so the agent isn't shown it. */
const hosts = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (error) {
    throw hostError(error.message, error);
  }
};

process.once("message", async ({ op, args }) => {
  let answer;
  try {
    const host = await hosts(loadSurface)(file);
    if (host.devMode) host.devMode = hosts(host.devMode);
    const ops = {
      try: async () => clipReport(await tryFeature(host, args[0], args[1], MCP_TRY)),
      request: () => requestOf(host, ...args),
      migrate: async () => migrationBrief(host, args[0], { ...args[1], contracts: await hosts(readAll)(file, CONTRACTS) }),
    };
    answer = { value: await ops[op]() };
  } catch (error) {
    answer = { error: error.message, hostOnly: error.hostOnly };
  }
  createWriteStream(null, { fd: 4 }).end(JSON.stringify(answer), () => process.exit(0));
});
