// Find and load the module that holds an app's surface: graft.dev.js (its developer mode, for graft try and the
// rest) or graft.serve.js (the real app, for graft serve), in this folder or one above.
import { access, readFile, readdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { whereOf } from "./devmode.js";

export const DEV_FILE = "graft.dev.js";
export const SERVE_FILE = "graft.serve.js";
export const REQUESTS = "graft-requests";
export const CONTRACTS = "contracts";

/** Every JSON file in a folder next to the app's graft.dev.js; none if the folder isn't there. */
export async function readAll(hostPath, folder) {
  const dir = join(dirname(hostPath), folder);
  const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".json")).sort();
  return Promise.all(files.map(async (f) => {
    try {
      return JSON.parse(await readFile(join(dir, f), "utf8"));
    } catch (error) {
      throw new Error(`${join(dir, f)} can't be read as JSON: ${error.message}. ${folder === CONTRACTS ? "Save it again with graft contract" : "Delete it, and request the install again"}`);
    }
  }));
}

/** The path of `file` in `from` or the closest folder above it, or null. */
export async function findUp(file, from = process.cwd()) {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, file);
    if (await access(candidate).then(() => true, () => false)) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

/** Load the surface of graft.dev.js. The app's own code can refuse to open its real data while GRAFT_DEV is set, whatever order its modules load in. */
export function loadDev(path) {
  process.env.GRAFT_DEV = "1";
  return loadSurface(path);
}

/** Load the surface a module exports. `like` says what to export, for the error. */
export async function loadSurface(path, like = "export default surface({ ..., devMode })") {
  const module = await import(pathToFileURL(resolve(path)).href).catch((error) => {
    throw new Error(`${path} didn't load: ${error.message}${whereOf(error)}`);
  });
  const isSurface = (v) => typeof v?.install === "function" && typeof v?.describe === "function";
  if (isSurface(module.default)) return module.default;
  const found = Object.values(module).filter(isSurface);
  if (found.length === 1) return found[0];
  throw new Error(`${path} should export the app's surface as its default export (${like})`);
}
