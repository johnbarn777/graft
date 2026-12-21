// Which file each import loads in a browser, as a bundler for browsers decides it: package.json's "browser", "import"
// and "default" conditions. server.js rewrites package names with it, and test/browser.test.js walks the browser
// entry's whole module graph with it. Imports are found by pattern, dynamic ones included.
import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CONDITIONS = ["browser", "import", "default"];
const IMPORT = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)(["'])([^"'\s]+)\2(?=\s*(?:[;)]|$))/gm;

const readPackage = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

/** The path a package.json target names under the browser's conditions, or undefined. */
function pick(target) {
  if (typeof target === "string") return target;
  for (const [condition, inner] of Object.entries(target ?? {})) {
    const found = CONDITIONS.includes(condition) ? pick(inner) : undefined;
    if (found) return found;
  }
}

/** The package.json `imports` or `exports` target for `key`. Exports may be the "." target itself. */
const targetOf = (map, key) => pick(Object.keys(map ?? {}).some((k) => /^[.#]/.test(k)) ? map[key] : key === "." ? map : undefined);

/** The file `specifier` loads when imported from `file`. Throws if there's none: a Node built-in, or a package that isn't installed. */
export function resolveImport(specifier, file) {
  if (/^\.{0,2}\//.test(specifier)) return join(dirname(file), specifier);
  if (isBuiltin(specifier)) throw new Error(`${file} imports ${specifier}, which browsers don't have`);
  const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
  const inside = `.${specifier.slice(name.length)}`;
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) {
      const own = readPackage(dir);
      const target = specifier.startsWith("#") ? targetOf(own.imports, specifier) : own.name === name ? targetOf(own.exports, inside) : undefined;
      if (target) return join(dir, target);
    }
    const installed = join(dir, "node_modules", name);
    if (!specifier.startsWith("#") && existsSync(installed)) {
      const target = targetOf(readPackage(installed).exports, inside);
      if (target) return join(installed, target);
    }
    if (dirname(dir) === dir) throw new Error(`${file} imports ${specifier}, and nothing installed provides it for browsers`);
  }
}

/** `source`, a module's code at `file`, with each package name it imports replaced by `urlOf` its file. */
export function rewriteImports(source, file, urlOf) {
  return source.replace(IMPORT, (whole, start, quote, specifier) =>
    /^\.{0,2}\//.test(specifier) ? whole : `${start}${quote}${urlOf(resolveImport(specifier, file))}${quote}`);
}

/** Every module that loading `entry` in a browser can reach, as file -> source. */
export function moduleGraph(entry) {
  const graph = new Map();
  const waiting = [entry];
  for (let file; (file = waiting.pop()); ) {
    if (graph.has(file)) continue;
    const source = readFileSync(file, "utf8");
    graph.set(file, source);
    for (const [, , , specifier] of source.matchAll(IMPORT)) waiting.push(resolveImport(specifier, file));
  }
  return graph;
}
