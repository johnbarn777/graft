// HOST.md's code, run as written: every snippet that starts with a file name is written to that file, around a small
// stand-in for the app it opens (Shelf, below). The Postgres, Redis, tsx and Next.js snippets need packages this
// repo doesn't have, so they aren't run here.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const guide = readFileSync(join(root, "HOST.md"), "utf8");
const blocks = [...guide.matchAll(/^```(\w+)\n([\s\S]*?)^```/gm)].map(([, language, code]) => ({ language, code }));
const tables = blocks.find((b) => b.language === "sql").code;

const dir = realpathSync(mkdtempSync(join(tmpdir(), "graft-hostguide-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const put = (file, code) => (mkdirSync(dirname(join(dir, file)), { recursive: true }), writeFileSync(join(dir, file), code));
const files = blocks.flatMap(({ language, code }) => (language === "js" && /^\/\/ (\S+\.js)\n/.exec(code) ? [[/^\/\/ (\S+)/.exec(code)[1], code]] : []));
for (const [file, code] of files) put(file, code);

put("package.json", '{ "type": "module" }');
mkdirSync(join(dir, "node_modules"));
symlinkSync(root, join(dir, "node_modules/graft-sdk"));
symlinkSync(join(root, "node_modules/zod"), join(dir, "node_modules/zod"));
put("app/errors.js", "export class AppError extends Error {}");
put("app/schemas.js", 'import { z } from "zod";\nexport const bookmarkInput = z.object({ url: z.url(), title: z.string().max(200), tags: z.array(z.string()).max(20) });');
put("app/shelf.js", `
import { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";
export function shelf(path) {
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE IF NOT EXISTS bookmarks (id INTEGER PRIMARY KEY, user TEXT, url TEXT, title TEXT, tags TEXT)");
  const read = (row) => ({ id: String(row.id), url: row.url, title: row.title, tags: JSON.parse(row.tags) });
  db.insertBookmark = (user, { url, title, tags }) => read(db.prepare("INSERT INTO bookmarks (user, url, title, tags) VALUES (?, ?, ?, ?) RETURNING *").get(user, url, title, JSON.stringify(tags)));
  const as = (user) => {
    const find = (id) => {
      const row = db.prepare("SELECT * FROM bookmarks WHERE id = ? AND user = ?").get(id, user);
      if (!row) throw new AppError('No bookmark "' + id + '"');
      return read(row);
    };
    return { bookmarks: {
      list: ({ limit }) => db.prepare("SELECT * FROM bookmarks WHERE user = ? ORDER BY id DESC LIMIT ?").all(user, limit).map(read),
      addTags(id, tags) {
        db.prepare("UPDATE bookmarks SET tags = ? WHERE id = ?").run(JSON.stringify([...new Set([...find(id).tags, ...tags])]), id);
        return find(id);
      },
      delete: (id) => (find(id), void db.prepare("DELETE FROM bookmarks WHERE id = ?").run(id)),
    } };
  };
  return { db, as, close: () => db.close(), isActive: (user) => user !== "gone", timeZoneOf: () => "Europe/Paris", userForSession: (request) => request.headers.get("cookie")?.replace("session=", ""), userForApiKey: (header) => ({ "Bearer sams-key": "sam" })[header] };
}`);
put("app/sample.js", `
import { createBookmark } from "./create-bookmark.js";
import { shelf } from "./shelf.js";
export const emptyApp = () => shelf(":memory:");
export async function fill(app) {
  for (const user of ["kim", "sam"]) await createBookmark(app.db, user, { url: "https://example.com/" + user, title: "One of " + user + "'s", tags: [] });
}`);
put("app/index.js", `
import { shelf } from "./shelf.js";
if (process.env.GRAFT_DEV || !process.env.SHELF_DB) throw new Error("The real app was opened");
export const app = shelf(process.env.SHELF_DB);
export const db = app.db;`);

const skip = !(await import("node:sqlite").then(() => true, () => false)) && "needs node:sqlite (Node 22.13)";

const TAGGER = `export const name = "Tagger <b>x</b>";
export const needs = ["bookmarks.list", "bookmarks.addTags"];
export const on = { "bookmark.created": ({ id }) => graft.bookmarks.addTags({ id, tags: ["new"] }), "before.bookmark.create": ({ title }) => (title === "bad" ? { veto: "No" } : { change: { title: title.trim() } }) };
export const commands = { "Count": async () => (await graft.bookmarks.list()).length };`;

const node = (...args) => {
  const { SHELF_DB, NODE_TEST_CONTEXT, ...env } = process.env;
  const r = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", env });
  return { ok: r.status === 0, json: r.stdout, out: r.stdout + r.stderr };
};

test("HOST.md's files are all here, and its test passes", { skip }, () => {
  assert.deepEqual(files.map(([file]) => file), ["graft/surface.js", "graft/instance.js", "app/create-bookmark.js", "graft/open.js", "graft/store.js", "graft.dev.js", "graft/agents.js", "graft/screens.js", "graft/surface.test.js"]);
  const r = node("--test", "graft/surface.test.js");
  assert.ok(r.ok, r.out);
});

test("its developer mode works from the command line, without opening the real app", { skip }, () => {
  const graft = (...args) => node(join(root, "bin/graft.js"), ...args);
  assert.match(graft("guide").out, /# Building features for Shelf/);
  const made = graft("new", "hello.js").out;
  assert.match(made, /graft try hello\.js "Do the thing" --grant "\*,net:api\.github\.com,secret:github"/);
  const hello = graft("try", "hello.js", "Do the thing", "--grant", "*,net:api.github.com,secret:github");
  assert.ok(hello.ok, hello.out);
  put("tagger.js", TAGGER);
  const saved = graft("try", "tagger.js", "--save", '{"url":"https://example.com","title":" Example ","tags":[]}', "--json");
  assert.ok(saved.ok, saved.out);
  assert.deepEqual(JSON.parse(saved.json).sample["Sam's bookmarks"][0], { id: "3", url: "https://example.com", title: "Example", tags: ["new"] });
  assert.doesNotMatch(saved.out, /real app/);
});

test("with the sample data added too early, its developer mode still never opens the real app, and says why", { skip }, () => {
  const early = readFileSync(join(dir, "graft.dev.js"), "utf8").replace(/ +useSurface\(s\);.*\n( +await fill\(app\);\n)/, "$1    useSurface(s);\n");
  assert.match(early, /fill\(app\);\n +useSurface/);
  put("early.dev.js", early);
  assert.match(node(join(root, "bin/graft.js"), "try", "tagger.js", "Count", "--host", "early.dev.js").out, /Developer mode reached the real app/);
});

test("its real side works: screens, events, agents, secrets, the audit log and a restart", { skip }, async () => {
  const from = process.cwd();
  process.chdir(dir);
  after(() => process.chdir(from));
  process.env.SHELF_DB = join(dir, "shelf.db");
  process.env.GRAFT_SECRET_KEY = "ab".repeat(32);
  const load = (file) => import(new URL(file, pathToFileURL(`${dir}/`)).href);
  const { db } = await load("app/index.js");
  db.exec(tables);
  let [{ graft, settled }, screens, agents, { createBookmark }] = await Promise.all(["graft/instance.js", "graft/screens.js", "graft/agents.js", "app/create-bookmark.js"].map(load));

  /** The panel, as its page asks it, signed in as `user`. */
  const page = async (user, path, body) => {
    const response = await screens.screens(new Request(`https://shelf.example/graft/${path}`, {
      method: body ? "POST" : "GET",
      headers: { "x-graft": "1", "sec-fetch-site": "same-origin", "content-type": "application/json", ...(user && { cookie: `session=${user}` }) },
      ...(body && { body: JSON.stringify(body) }),
    }));
    const said = await response.json();
    if (!response.ok) throw new Error(`${response.status}: ${said.error}`);
    return said;
  };
  const overview = (user) => page(user, "state");
  await assert.rejects(overview(null), /401/);

  const seen = await page("sam", "inspect", { source: TAGGER });
  assert.deepEqual(seen.asks.map((a) => a.scope), ["bookmarks:read", "bookmarks:write", "bookmarks:write"]);
  const scopes = [...new Set(seen.asks.map((a) => a.scope))];
  for (const time of [1, 2]) await page("sam", "install", { source: TAGGER, name: seen.name, scopes });
  const { features } = await overview("sam");
  assert.deepEqual(features.map((f) => f.name), ["Tagger <b>x</b>"]);
  const [{ id }] = features;

  await createBookmark(db, "sam", { url: "https://example.com", title: " Hi ", tags: [] });
  await assert.rejects(createBookmark(db, "sam", { url: "https://example.com", title: "bad", tags: [] }), /stopped this: No/);
  await settled();
  assert.deepEqual(db.prepare("SELECT title, tags FROM bookmarks").all().map((b) => ({ ...b })), [{ title: "Hi", tags: '["new"]' }]);
  assert.equal((await page("sam", "run", { id, command: "Count" })).value, 1);
  await assert.rejects(page("kim", "run", { id, command: "Count" }), /no such command/);
  await assert.rejects(page("gone", "install", { source: TAGGER, name: "x", scopes }), /isn't allowed/);

  const server = createServer((request, response) => agents.agents(request, response));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const ask = (code, key = "sams-key") => new Request(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_install", arguments: { code } } }) });
  const cleaner = 'export const name = "Cleaner"; export const needs = ["bookmarks.delete"]; export const commands = { go: (input) => graft.bookmarks.delete(input) };';
  assert.equal((await agents.agents(ask(cleaner, "wrong"))).status, 401);
  assert.equal((await agents.agents(ask("x".repeat(2 ** 21)))).status, 413);
  assert.equal((await fetch(ask(cleaner))).status, 200);
  server.close();
  const [request] = (await overview("sam")).requests;
  assert.deepEqual(request.asks.map((a) => [a.effect, a.approval]), [["destructive", true]]);
  await page("sam", "approveInstall", request);
  const command = (await overview("sam")).commands.find((c) => c.feature === "Cleaner");
  const run = () => page("sam", "run", { ...command, input: { id: "1" } });
  await assert.rejects(run(), /waiting for approval/);
  await page("sam", "approve", (await overview("sam")).approvals[0]);
  await run();
  assert.equal(db.prepare("SELECT count(*) AS n FROM bookmarks").get().n, 0);

  await page("sam", "setSecret", { name: "github", value: "made-up-value" });
  assert.equal((await overview("sam")).secrets[0].stored, true);
  assert.doesNotMatch(db.prepare("SELECT value FROM graft_secrets").get().value, /made-up/);
  assert.ok(db.prepare("SELECT count(*) AS n FROM graft_audit WHERE user_id = 'sam'").get().n >= 4);

  assert.equal((await overview("sam")).log[0].capability, "bookmarks.delete");
  await assert.rejects(page("sam", "nope", {}), /404/);

  (await graft()).close();
  globalThis.appGraft = undefined;
  screens = await load("graft/screens.js?restarted");
  assert.deepEqual((await overview("sam")).features.map((f) => f.name), ["Tagger <b>x</b>", "Cleaner"]);
  for (const f of (await overview("sam")).features) await page("sam", "uninstall", f);
  assert.deepEqual((await overview("sam")).commands, []);
  (await graft()).close();
  db.close();
});
