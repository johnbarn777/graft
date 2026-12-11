#!/usr/bin/env node
// graft: developer mode for any app with a Graft surface.
//
//   graft try <feature.js> [steps] [options]   try a feature on the app's sample data
//   graft try                                  list the app's own steps and its sample data
//   graft new <feature.js>                     write GRAFT.md's feature template to a new file
//   graft guide                                print the app's GRAFT.md
//
// The app is found through graft.dev.js, in this folder or one above (or --host <file>):
// a module whose default export is the app's surface, with devMode set.
import { readFile, writeFile, access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tryFeature, renderReport, newFeature, USAGE } from "../src/devmode.js";

const DEV_FILE = "graft.dev.js";

async function findHost(explicit) {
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
  if (isSurface(module.default)) return module.default;
  const found = Object.values(module).filter(isSurface);
  if (found.length === 1) return found[0];
  throw new Error(`${path} should export the app's surface as its default export (export default surface({ ..., devMode }))`);
}

async function main(argv) {
  const [command, ...rest] = argv;
  const hostAt = rest.indexOf("--host");
  const hostFile = hostAt === -1 ? undefined : rest.splice(hostAt, 2)[1];
  if (!command || command === "help" || command === "--help" || rest.includes("--help")) {
    console.log(USAGE);
    return 0;
  }
  if (command === "guide") {
    process.stdout.write((await findHost(hostFile)).describe());
    return 0;
  }
  if (command === "new") {
    const [file] = rest;
    if (!file || !file.endsWith(".js")) throw new Error("graft new needs the feature's file name, ending in .js: graft new my-feature.js");
    const made = newFeature(await findHost(hostFile), file);
    await writeFile(file, made.source, { flag: "wx" }).catch((error) => {
      throw new Error(error.code === "EEXIST" ? `${file} already exists. Pick another name, or remove it first` : `Can't write ${file}: ${error.message}`);
    });
    console.log(`Wrote ${file}: the template from GRAFT.md, named "${made.name}". It runs as it is:\n  ${made.next}`);
    return 0;
  }
  if (command !== "try") throw new Error(`Unknown command "${command}". Use graft try, graft new or graft guide`);
  const host = await findHost(hostFile);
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
