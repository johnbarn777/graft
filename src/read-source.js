import { readFile } from "node:fs/promises";

/** A feature's code from a file, for graft try --extensions's --install. Browsers get read-source.browser.js instead. */
export async function readSource(file) {
  return readFile(file, "utf8").catch(() => {
    throw new Error(`Can't read ${file}. Give a path from the folder you run graft in, or pass the code as "source"`);
  });
}
