#!/usr/bin/env node
// graft: developer mode for any app with a Graft surface.
//
//   graft try <feature.js> [steps] [options]   try a feature on the app's sample data
//   graft try                                  list the app's own steps and its sample data
//   graft new <feature.js>                     write GRAFT.md's feature template to a new file
//   graft guide                                print the app's GRAFT.md
//
// Add --extensions to any of them to work on Graft's own surface on the app instead, for extensions.
//   graft mcp                                  serve guide, try and request_install to an agent over MCP (stdio)
//
// The app is found through graft.dev.js, in this folder or one above (or --host <file>):
// a module whose default export is the app's surface, with devMode set.
import { readFile, writeFile, access, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tryFeature, renderReport, newFeature, USAGE } from "../src/devmode.js";
import { serveStdio } from "../src/mcp.js";

const DEV_FILE = "graft.dev.js";
const REQUESTS = "graft-requests";

/** Graft's own surface on the app, for --extensions. */
function extensionsOf(host) {
  if (!host.extensions) throw new Error(`${host.name} has no extensions, so there's no Graft surface to work on. Add extensions: { user } to surface({ ... })`);
  return host.extensions;
}

async function findHostIn(explicit, extensions = false) {
  let path = explicit && resolve(explicit);
  if (!path) {
    for (let dir = process.cwd(); ; dir = dirname(dir)) {
      const candidate = join(dir, DEV_FILE);
      if (await access(candidate).then(() => true, () => false)) {
        path = candidate;
        break;
      }
      if (dirname(dir) === dir) break;
    }
  }
  if (!path) throw new Error(`No ${DEV_FILE} here or in a folder above. Run graft in the app's folder, or pass --host <path to its ${DEV_FILE}>`);
  const module = await import(pathToFileURL(path).href).catch((error) => {
    throw new Error(`${path} didn't load: ${error.message}`);
  });
  const isSurface = (v) => typeof v?.install === "function" && typeof v?.describe === "function";
  const pick = (host) => ({ host: extensions ? extensionsOf(host) : host, file: path });
  if (isSurface(module.default)) return pick(module.default);
  const found = Object.values(module).filter(isSurface);
  if (found.length === 1) return pick(found[0]);
  throw new Error(`${path} should export the app's surface as its default export (export default surface({ ..., devMode }))`);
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
    console.log(USAGE);
    return 0;
  }
  if (command === "guide") {
    if (rest.length) throw new Error(`graft guide takes --extensions and --host; remove ${rest[0]}`);
    process.stdout.write((await findHost(hostFile)).host.describe());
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
      async save({ slug, source, markdown }) {
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, `${slug}.js`), source);
        await writeFile(join(folder, `${slug}.md`), markdown);
        return `${join(folder, `${slug}.md`)}, with the code next to it in ${slug}.js`;
      },
    });
    return 0;
  }
  if (command !== "try") throw new Error(`Unknown command "${command}". Use graft try, graft new, graft guide or graft mcp`);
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
