// A trial: Graft as a program of its own, next to a Karakeep that knows nothing of it.
//
//   BESIDE_SECRET=$(openssl rand -hex 32) KARAKEEP_URL=http://localhost:3000 node server.js
//
// Users connect with a limited API key they made in Karakeep, and add a webhook there. Keep the secret: without it,
// saved keys can't be read. Not for real use: it has no TLS, no limits on guessing and no developer mode for agents.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { panel } from "../../../src/index.js";
import { karakeep } from "./karakeep.js";
import { EVENTS, karakeepSurface } from "./surface.js";

const { BESIDE_SECRET: secret = "", KARAKEEP_URL: base, BESIDE_DB: file = "beside.db" } = process.env;
const port = Number(process.env.BESIDE_PORT ?? 4180);
if (secret.length < 32) throw new Error("Set BESIDE_SECRET to a secret of at least 32 characters, and keep it: BESIDE_SECRET=$(openssl rand -hex 32)");
if (!base) throw new Error("Set KARAKEEP_URL to where Karakeep runs, like http://localhost:3000");

const db = new DatabaseSync(file);
db.exec(`CREATE TABLE IF NOT EXISTS graft (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS audit (at TEXT NOT NULL, user TEXT NOT NULL, entry TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS people (user TEXT PRIMARY KEY, key TEXT NOT NULL, zone TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user TEXT NOT NULL, until INTEGER NOT NULL)`);
const one = (sql, ...values) => db.prepare(sql).get(...values);
const run = (sql, ...values) => db.prepare(sql).run(...values).changes;

const store = {
  get: (key) => one("SELECT value FROM graft WHERE key = ?", key)?.value,
  set: (key, value) => void run("INSERT INTO graft VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value),
  delete: (key) => void run("DELETE FROM graft WHERE key = ?", key),
  swap: (key, from, to) => (from === null ? run("INSERT INTO graft VALUES (?, ?) ON CONFLICT (key) DO NOTHING", key, to) : run("UPDATE graft SET value = ? WHERE key = ? AND value = ?", to, key, from)) === 1,
};

// ── Users' keys, encrypted, each bound to its user ──────────────────────────
const master = createHmac("sha256", secret).update("keys").digest();
function seal(user, key) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", master, iv).setAAD(Buffer.from(user));
  return Buffer.concat([iv, c.update(key, "utf8"), c.final(), c.getAuthTag()]).toString("base64");
}
function unseal(user, sealed) {
  const b = Buffer.from(sealed, "base64");
  const d = createDecipheriv("aes-256-gcm", master, b.subarray(0, 12)).setAAD(Buffer.from(user)).setAuthTag(b.subarray(-16));
  return Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString("utf8");
}
async function as(user) {
  const person = one("SELECT key FROM people WHERE user = ?", user);
  if (!person) throw new Error("This user isn't connected to Karakeep any more");
  return karakeep(base, unseal(user, person.key));
}

// ── Webhooks don't say who caused them ──────────────────────────────────────
// So what features change is remembered for a while, and the next webhook for that change is taken to be theirs.
// Without this, a feature that edits a bookmark when one is edited would set itself off for good. It's a guess: a
// person's own edit of the same bookmark in that moment may be taken for the feature's.
const OURS_MS = 60_000;
const ours = new Map();
const writing = new Map();
const nameOf = (user, bookmarkId, operation) => JSON.stringify([user, bookmarkId, operation]);

async function wrote(user, bookmarkId, operation, call) {
  const cause = graft.cause();
  const api = await as(user);
  const work = (async () => {
    const result = await call(api);
    if (cause && !result?.alreadyExists) {
      const name = nameOf(user, bookmarkId ?? result.id, operation);
      ours.set(name, [...(ours.get(name) ?? []), { cause, until: Date.now() + OURS_MS }]);
      setTimeout(() => ours.get(name)?.every((c) => c.until <= Date.now()) && ours.delete(name), OURS_MS + 1000).unref();
    }
    return result;
  })();
  // A webhook may be here before the answer is.
  const all = writing.get(user) ?? new Set();
  writing.set(user, all.add(work));
  try {
    return await work;
  } finally {
    all.delete(work);
  }
}

async function heard(user, { operation, bookmarkId }) {
  const event = Object.hasOwn(EVENTS, operation) && EVENTS[operation];
  if (!event || typeof bookmarkId !== "string") return;
  await Promise.allSettled([...(writing.get(user) ?? [])]);
  const waiting = (ours.get(nameOf(user, bookmarkId, operation)) ?? []).filter((c) => c.until > Date.now());
  const mine = waiting.shift();
  ours.set(nameOf(user, bookmarkId, operation), waiting);
  if (!waiting.length) ours.delete(nameOf(user, bookmarkId, operation));
  const all = await graft.causedBy(mine?.cause, () => graft.emit(event, { bookmarkId }, { user }));
  for (const d of all) if (!d.ok) console.warn(`Feature ${d.id} failed on ${event}: ${d.error}`);
}

const graft = karakeepSurface({
  as,
  wrote,
  store,
  canGrant: (user) => Boolean(one("SELECT 1 FROM people WHERE user = ?", user)),
  timeZone: (user) => one("SELECT zone FROM people WHERE user = ?", user)?.zone,
  audit: (entry) => void run("INSERT INTO audit VALUES (?, ?, ?)", entry.at, entry.user, JSON.stringify(entry)),
});
for (const f of await graft.restore()) if (!f.ok) console.warn(`Feature ${f.id} of ${f.user} isn't running: ${f.error}`);

// ── Who is asking ───────────────────────────────────────────────────────────
const digest = (value) => createHash("sha256").update(value).digest("hex");
const signature = (user) => createHmac("sha256", secret).update(`webhook ${user}`).digest("hex").slice(0, 40);
const hookToken = (user) => `${user}.${signature(user)}`;
function hookUser(headers) {
  const [user, signed = ""] = (headers.authorization ?? "").replace(/^Bearer /, "").split(".");
  const real = Buffer.from(signature(user));
  return signed.length === real.length && timingSafeEqual(Buffer.from(signed.padEnd(40).slice(0, 40)), real) && one("SELECT 1 FROM people WHERE user = ?", user) ? user : null;
}
const cookieOf = (request) => /(?:^|; )beside=([\w-]+)/.exec(request.headers.cookie ?? request.headers.get?.("cookie") ?? "")?.[1];
const signedIn = (request) => {
  const id = cookieOf(request);
  return id ? one("SELECT user FROM sessions WHERE id = ? AND until > ?", digest(id), Date.now())?.user : undefined;
};

const screens = panel(graft, {
  user: signedIn,
  log: (user) => db.prepare("SELECT entry FROM audit WHERE user = ? ORDER BY at DESC LIMIT 50").all(user).map((row) => JSON.parse(row.entry)),
});

// ── Pages ───────────────────────────────────────────────────────────────────
const safe = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title, body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title>
<link rel="stylesheet" href="/style.css"><main><h1>${title}</h1>${body}</main></html>`;
const STYLE = "body{font:16px/1.5 system-ui;margin:0;background:#fafafa;color:#1a1a1a}main{max-width:44rem;margin:3rem auto;padding:0 1rem}input{font:inherit;width:100%;box-sizing:border-box;padding:.5rem}button{font:inherit;padding:.5rem 1rem;margin-top:.75rem}code{overflow-wrap:anywhere}[role=alert]{color:#a00}";
const connectPage = (problem) => page("Connect to Karakeep", `${problem ? `<p role="alert">${safe(problem)}</p>` : ""}
<p>In Karakeep, open Settings, then API keys, and make a key with Limited scopes. It should allow only what you want features to do:</p>
<ul><li>User account: Read. Always needed, to know whose key it is.</li><li>Bookmarks: Read/write, or Read if features shouldn't change any.</li><li>Tags: Read.</li><li>Lists and Highlights: only if a feature needs them.</li></ul>
<p>You can cancel the key there at any time.</p>
<form method="post" action="/connect"><label>API key<input name="key" type="password" required autocomplete="off"></label><input name="zone" type="hidden"><button>Connect</button></form><script src="/zone.js"></script>`);
const homePage = (user) => page("Your features", `<graft-panel src="/graft"></graft-panel><script type="module" src="/graft/panel.js"></script>
<h2>Hear about changes</h2><p>In Karakeep, open Settings, then Webhooks, and add one for all events:</p>
<p>Address: <code>http://localhost:${port}/hook</code></p><p>Token: <code>${safe(hookToken(user))}</code></p>
<form method="post" action="/disconnect"><p>Disconnecting removes your features, what they saved, and your key.</p><button>Disconnect</button></form>`);

// Not "no-referrer": browsers would then send forms with "Origin: null", and the check below would refuse our own.
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "same-origin", "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" };
async function bodyOf(request) {
  let all = "";
  for await (const chunk of request) if ((all += chunk).length > 100_000) throw new Error("too long");
  return all;
}

async function answer(request, response) {
  const send = (status, body, headers = {}) => response.writeHead(status, { ...HEADERS, "content-type": "text/html; charset=utf-8", ...headers }).end(body);
  const go = (to, headers) => send(303, "", { location: to, ...headers });
  const { pathname } = new URL(request.url, "http://beside");
  if (pathname.startsWith("/graft/")) return screens(request, response);
  if (request.method === "GET") {
    if (pathname === "/style.css") return send(200, STYLE, { "content-type": "text/css" });
    if (pathname === "/zone.js") return send(200, "document.querySelector('[name=zone]').value=Intl.DateTimeFormat().resolvedOptions().timeZone", { "content-type": "text/javascript" });
    if (pathname !== "/") return send(404, "Not found");
    const user = signedIn(request);
    return send(200, user ? homePage(user) : connectPage());
  }
  if (request.method !== "POST") return send(405, "Not allowed");

  if (pathname === "/hook") {
    const user = hookUser(request.headers);
    if (!user) return send(401, "");
    let told;
    try {
      told = JSON.parse(await bodyOf(request));
    } catch {
      return send(400, "");
    }
    send(204);
    return heard(user, told ?? {});
  }

  if (request.headers.origin !== `http://${request.headers.host}`) return send(403, "This request comes from another site");
  if (pathname === "/connect") {
    const form = new URLSearchParams(await bodyOf(request));
    const key = (form.get("key") ?? "").trim();
    let user;
    try {
      user = (await karakeep(base, key)("GET", "/users/me")).id;
    } catch (error) {
      return send(400, connectPage(`${error.message}. The key also needs User account: Read, to know whose it is.`));
    }
    let zone = form.get("zone") || "UTC";
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
    } catch {
      zone = "UTC";
    }
    // The key given last is the only one, and ends other sessions: nobody gets at more than their own key allows.
    run("DELETE FROM sessions WHERE user = ?", user);
    run("INSERT INTO people VALUES (?, ?, ?) ON CONFLICT (user) DO UPDATE SET key = excluded.key, zone = excluded.zone", user, seal(user, key), zone);
    const id = randomBytes(32).toString("base64url");
    run("INSERT INTO sessions VALUES (?, ?, ?)", digest(id), user, Date.now() + 30 * 86_400_000);
    return go("/", { "set-cookie": `beside=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${30 * 86_400}` });
  }
  if (pathname === "/disconnect") {
    const user = signedIn(request);
    if (user) {
      await graft.forget(user);
      for (const table of ["people", "sessions", "audit"]) run(`DELETE FROM ${table} WHERE user = ?`, user);
    }
    return go("/");
  }
  return send(404, "Not found");
}

const server = createServer((request, response) => answer(request, response).catch((error) => {
  console.error(error);
  if (!response.headersSent) response.writeHead(500).end();
}));
server.listen(port, "127.0.0.1", () => console.log(`Graft beside ${base}: http://localhost:${port}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => (graft.close(), server.close(), process.exit()));
