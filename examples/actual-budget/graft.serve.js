// The real app for graft serve: a household's own budget, kept in ./budget between runs, with the features its owner
// installed. Agents reach it with the owner's token; graft.dev.js, next to this, is where they try features.
//
//   GRAFT_TOKEN=$(openssl rand -hex 24) npx graft serve
import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openActual } from "./host.js";
import { household } from "./seed.js";

/** Who the token signs in. Actual has one user per budget. */
export const PERSON = "sam";

const token = process.env.GRAFT_TOKEN ?? "";
if (token.length < 24) throw new Error("set GRAFT_TOKEN to the token your agent will send, at least 24 characters: GRAFT_TOKEN=$(openssl rand -hex 24) npx graft serve");
const budget = process.env.GRAFT_BUDGET ?? fileURLToPath(new URL("budget", import.meta.url));

/** Installs, requests and features' storage in one JSON file, replaced whole on each write. */
function fileStore(path) {
  const saved = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const write = () => (writeFileSync(`${path}.new`, JSON.stringify(saved)), renameSync(`${path}.new`, path));
  return {
    get: (key) => (Object.hasOwn(saved, key) ? saved[key] : undefined),
    set: (key, text) => ((saved[key] = text), write()),
    delete: (key) => (delete saved[key], write()),
  };
}

const digest = (text) => createHash("sha256").update(text).digest();
const expected = digest(`Bearer ${token}`);

mkdirSync(budget, { recursive: true });
const { graft } = await openActual({
  budget,
  fill: household,
  store: fileStore(join(budget, "graft.json")),
  authenticate: (headers) => (timingSafeEqual(digest(headers.authorization ?? ""), expected) ? PERSON : null),
});

export default graft;
