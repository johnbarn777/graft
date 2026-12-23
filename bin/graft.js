#!/usr/bin/env node
// graft: developer mode for any app with a Graft surface.
//
//   graft try <feature.js> [steps] [options]   try a feature on the app's sample data
//   graft try                                  list the app's own steps and its sample data
//   graft new <feature.js>                     write GRAFT.md's feature template to a new file
//   graft guide                                print the app's GRAFT.md
//   graft contract                             print the app's contract as JSON, to save for each version
//   graft migrate <feature.js> [--from 1.0.0]  print what an agent needs to move a feature to the version now
//
// Add --extensions to any of them to work on Graft's own surface on the app instead, for extensions.
//   graft mcp                                  serve guide, try, migrate and request_install to an agent over MCP (stdio)
//   graft serve                                serve the real app to its signed-in users' agents over MCP (HTTP)
//
// The app is found through graft.dev.js, in this folder or one above (or --host <file>):
// a module whose default export is the app's surface, with devMode set.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { tryFeature, renderReport, newFeature, USAGE } from "../src/devmode.js";
import { CONTRACTS, DEV_FILE, REQUESTS, SERVE_FILE, findUp, loadDev, loadSurface, readAll } from "../src/hostfile.js";
import { plain } from "../src/request.js";
import { serve } from "../src/serve.js";
import { serveStdio } from "../src/stdio.js";
import { migrationBrief } from "../src/versions.js";

/** For an app with no surface yet: the guide to opening one, shipped with this package. */
const HOST_GUIDE = fileURLToPath(new URL("../HOST.md", import.meta.url));

/** Graft's own surface on the app, for --extensions. */
function extensionsOf(host) {
  if (!host.extensions) throw new Error(`${host.name} has no extensions, so there's no Graft surface to work on. Add extensions: { user } to surface({ ... })`);
  return host.extensions;
}

async function findHostIn(explicit, extensions = false) {
  const path = explicit ? resolve(explicit) : await findUp(DEV_FILE);
  if (!path) throw new Error(`No ${DEV_FILE} here or in a folder above. Run graft in the app's folder, or pass --host <path to its ${DEV_FILE}>. If the app has no surface yet, ${HOST_GUIDE} says how to open one`);
  const host = await loadDev(path);
  return { host: extensions ? extensionsOf(host) : host, file: path };
}

const SERVE_HELP = `Type here to answer for the app's users:
  requests        the installs agents asked for, with what each would do
  approvals       the calls waiting for a person's yes
  approve <id>    say yes to one, like approve r1 or approve a1
  deny <id>       say no`;

/** The most of a waiting call's input graft serve prints, so it can't push the rest out of sight. */
const INPUT_SHOWN = 500;
const clipped = (text, max) => (text.length > max ? `${text.slice(0, max)}… (${text.length.toLocaleString("en-US")} characters in all: ask the app for the rest)` : text);

/** A call waiting for a person's yes, as graft serve shows it. */
const shownRequest = (r) => `For ${plain(r.user)}:\n${r.markdown}\napprove ${r.id}, or deny ${r.id}`;

const shownCall = (a) => `${a.id}: ${plain(a.user)}'s ${plain(a.feature)} wants ${a.capability}: ${a.label}${a.explanation ? ` (${a.explanation})` : ""} Input: ${clipped(plain(JSON.stringify(a.input)), INPUT_SHOWN)}`;

/** Print each call that starts waiting for a person's yes, whether an agent, an event or a schedule made it. Returns how to stop. */
function announceCalls(host) {
  let shown = new Set();
  let looking = false;
  const look = async () => {
    const waiting = (await host.approvals()).filter((a) => a.status === "waiting");
    for (const a of waiting) if (!shown.has(a.id)) console.log(`\n${shownCall(a)}\napprove ${a.id}, or deny ${a.id}`);
    shown = new Set(waiting.map((a) => a.id));
  };
  const timer = setInterval(() => {
    if (looking) return;
    looking = true;
    look().catch(() => {}).finally(() => (looking = false));
  }, 500);
  return () => clearInterval(timer);
}

/** Answer install requests and approvals typed in the terminal that runs graft serve. */
async function answerTyped(host, line) {
  const [word, id, extra] = line.trim().split(/\s+/);
  if (!word) return null;
  if (word === "requests" && !id) {
    const waiting = (await host.installRequests()).filter((r) => r.status === "waiting");
    return waiting.map(shownRequest).join("\n") || "No install requests are waiting.";
  }
  if (word === "approvals" && !id) {
    return (await host.approvals()).filter((a) => a.status === "waiting").map(shownCall).join("\n") || "No calls are waiting.";
  }
  if ((word === "approve" || word === "deny") && id && !extra) {
    if (/^r\d+$/.test(id)) {
      if (word === "deny") return await host.denyInstall(id), `Denied ${id}.`;
      const f = await host.approveInstall(id);
      return `Installed ${plain(f.name)} (${f.id}) for ${plain(f.user)}.`;
    }
    const a = await host[word](id);
    return `${word === "approve" ? "Approved" : "Denied"} ${id}: ${a.capability} for ${plain(a.user)}'s ${plain(a.feature)}.${word === "approve" ? " It goes ahead when the same command runs again." : ""}`;
  }
  return SERVE_HELP;
}

async function main(argv) {
  const [command, ...rest] = argv;
  const hostAt = rest.indexOf("--host");
  const hostFile = hostAt === -1 ? undefined : rest.splice(hostAt, 2)[1];
  const extensionsAt = rest.indexOf("--extensions");
  const extensions = extensionsAt !== -1;
  if (extensions) rest.splice(extensionsAt, 1);
  const findHost = (file) => findHostIn(file, extensions);
  if (!command || command === "help" || command === "--help" || rest.includes("--help")) {
    console.log(`${USAGE}\n\nTo open a surface on an app that has none, read ${HOST_GUIDE}`);
    return 0;
  }
  if (command === "guide") {
    if (rest.length) throw new Error(`graft guide takes --extensions and --host; remove ${rest[0]}`);
    process.stdout.write((await findHost(hostFile)).host.describe());
    return 0;
  }
  if (command === "contract") {
    if (rest.length) throw new Error(`graft contract takes --extensions and --host; remove ${rest[0]}`);
    process.stdout.write(JSON.stringify((await findHost(hostFile)).host.contract, null, 2) + "\n");
    return 0;
  }
  if (command === "migrate") {
    const fromAt = rest.indexOf("--from");
    const from = fromAt === -1 ? undefined : rest.splice(fromAt, 2)[1];
    if (fromAt !== -1 && !from) throw new Error("--from needs the version the feature was written for, like --from 1.0.0");
    const [file, extra] = rest;
    if (!file || file.startsWith("--") || extra) throw new Error(`graft migrate takes the feature's file, and --from and --host: graft migrate my-feature.js --from 1.0.0${extra ? `; remove ${extra}` : ""}`);
    const source = await readFile(file, "utf8").catch(() => {
      throw new Error(`Can't read ${file}. Pass the feature's file first: graft migrate my-feature.js`);
    });
    const { host, file: hostPath } = await findHost(hostFile);
    const brief = await migrationBrief(host, source, { from, file, contracts: await readAll(hostPath, CONTRACTS), requests: await readAll(hostPath, REQUESTS) });
    process.stdout.write(brief.markdown);
    return 0;
  }
  if (command === "new") {
    const [file] = rest;
    if (!file || !file.endsWith(".js")) throw new Error("graft new needs the feature's file name, ending in .js: graft new my-feature.js");
    const made = newFeature((await findHost(hostFile)).host, file);
    await writeFile(file, made.source, { flag: "wx" }).catch((error) => {
      throw new Error(error.code === "EEXIST" ? `${file} already exists. Pick another name, or remove it first` : `Can't write ${file}: ${error.message}`);
    });
    console.log(`Wrote ${file}: the template from GRAFT.md, named "${made.name}". It runs as it is:\n  ${made.next}`);
    return 0;
  }
  if (command === "mcp") {
    if (rest.length) throw new Error(`graft mcp takes no arguments but --host and --extensions; remove ${rest[0]}`);
    for (const level of ["log", "info", "debug"]) console[level] = (...args) => console.error(...args);
    const { host, file: hostPath } = await findHost(hostFile);
    if (typeof host.devMode !== "function") throw new Error(`${host.name} has no developer mode, so graft mcp has nothing to serve. Add devMode to surface({ ... })`);
    const folder = join(dirname(hostPath), REQUESTS);
    await serveStdio(host, {
      async save({ slug, source, request, markdown }) {
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, `${slug}.js`), source);
        await writeFile(join(folder, `${slug}.json`), JSON.stringify(request, null, 2) + "\n");
        await writeFile(join(folder, `${slug}.md`), markdown);
        return `${join(folder, `${slug}.md`)}, with the code next to it in ${slug}.js`;
      },
      contracts: () => readAll(hostPath, CONTRACTS),
      requests: () => readAll(hostPath, REQUESTS),
    });
    return 0;
  }
  if (command === "serve") {
    if (extensions) throw new Error("graft serve serves the app, not its extensions; remove --extensions");
    const option = (flag, example) => {
      const at = rest.indexOf(flag);
      if (at === -1) return undefined;
      const [, value] = rest.splice(at, 2);
      if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value, like ${flag} ${example}`);
      return value;
    };
    const [port, listen, dev] = [option("--port", "8484"), option("--listen", "127.0.0.1"), option("--dev", DEV_FILE)];
    if (port !== undefined && !(/^\d{1,5}$/.test(port) && +port <= 65535)) throw new Error(`--port needs a number up to 65535, not ${port}`);
    if (rest.length) throw new Error(`graft serve takes --port, --listen, --dev and --host; remove ${rest[0]}`);
    const path = hostFile ? resolve(hostFile) : await findUp(SERVE_FILE);
    if (!path) throw new Error(`No ${SERVE_FILE} here or in a folder above. Make one that exports the real app's surface, with authenticate (export default surface({ ..., authenticate })), or pass --host <its path>. An app with a web server of its own can call serve(surface, { dev: "${DEV_FILE}" }) instead`);
    const devFile = dev ? resolve(dev) : await findUp(DEV_FILE, dirname(path));
    if (!devFile) throw new Error(`No ${DEV_FILE} next to ${path} or above, so agents would have no sample data to try features on. Pass --dev <path to it>`);
    const host = await loadSurface(path, "export default surface({ ..., authenticate })");
    if (host.authenticate) for (const r of await host.restore()) if (!r.ok) console.log(`${plain(r.name ?? r.id)} (${r.id}) was kept but isn't running: ${plain(r.error)}`);
    const served = await serve(host, {
      dev: devFile, ...(port !== undefined && { port: +port }), ...(listen !== undefined && { listen }),
      onRequest: (r) => console.log(`\n${shownRequest(r)}`),
    });
    console.log(`Serving ${host.name} to its users' agents at ${served.url}\n${SERVE_HELP}`);
    if (!/^(127\.|::1$|localhost$)/.test(listen ?? "127.0.0.1")) console.log(`\nCareful: other machines can reach this, and sign-in headers go over the network as they are. Put TLS in front of it.`);
    const quiet = announceCalls(host);
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    let queue = Promise.resolve();
    lines.on("line", (line) => (queue = queue.then(() => answerTyped(host, line)).then((text) => text && console.log(text), (error) => console.log(plain(error.message)))));
    await new Promise((done) => ["SIGINT", "SIGTERM"].forEach((signal) => process.once(signal, done)));
    quiet();
    await served.close();
    await host.flush();
    return 0;
  }
  if (command !== "try") throw new Error(`Unknown command "${command}". Use graft try, graft new, graft guide, graft contract, graft migrate, graft mcp or graft serve`);
  const { host } = await findHost(hostFile);
  const file = rest.length && !rest[0].startsWith("--") ? rest.shift() : null;
  const source = file === null ? null : await readFile(file, "utf8").catch(() => {
    throw new Error(`Can't read ${file}. Pass the feature's file first: graft try my-feature.js`);
  });
  const report = await tryFeature(host, source, rest);
  process.stdout.write(rest.includes("--json") ? JSON.stringify(report, null, 2) + "\n" : renderReport(report));
  return report.ok ? 0 : 1;
}

let code;
try {
  code = await main(process.argv.slice(2));
} catch (error) {
  console.error(`\n## Error\n${error.message}`);
  code = 1;
}
process.exit(code);
