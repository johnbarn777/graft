# Opening a Graft surface on an app

For the agent or person adding Graft to an existing app. You don't have to read
Graft's source: this is enough, and `src/index.d.ts` lists every option. People
who write features get GRAFT.md instead, which Graft writes from your surface.

- **A surface** is what you open: the few operations features may call
  (*capabilities*), and what they may react to (*events*).
- **A feature** is one JavaScript file written by a user or their agent. It
  runs in a sealed WebAssembly sandbox: no network, no files, no imports. It
  acts as the user who installed it, and only for them.
- **A grant** is the list of scopes a user gives one feature at install.

Graft checks and audits every call. What a call does, and whose data it
reaches, is your code's job.

Work in this order. The examples are for Shelf, a bookmarks app. `app/` stands
for yours: `app.as(user)` is the operations it has, with its own access checks,
and `AppError` its errors written for users. Graft needs Node 20 or later. In
TypeScript, name the files below `.ts`, except `graft.dev.js`, and take
`SurfaceOptions`, `Store`, `SecretStore` and `Surface` from `graft-sdk`.

## 1. Choose the capabilities

Start from operations the app has: routes, tRPC procedures, services. Pick 5
to 15 that real feature requests would use, not all of them. Reading, creating
and changing the app's main things is a good first set.

```js
// graft/surface.js
import { surface } from "graft-sdk";
import { z } from "zod";
import { AppError } from "../app/errors.js";

/** The surface over one copy of the app: the real one, or one with sample data. */
export function appSurface(app, options = {}) {
  /** Do one thing as this user, through the app's own access checks. Features read the app's errors for users, and no others. */
  const as = async (user, work) => {
    try {
      return await work(app.as(user));
    } catch (error) {
      throw error instanceof AppError ? new Error(error.message) : new Error("Unexpected", { cause: error });
    }
  };
  return surface({
    name: "Shelf",
    about: "Saves links to read later. A bookmark has an id, a url, a title and tags.",
    version: "1.0.0",
    schedule: true,
    capabilities: {
      "bookmarks.list": {
        does: "List the user's bookmarks, newest first, as [{ id, url, title, tags }].",
        scope: "bookmarks:read",
        effect: "read",
        input: z.object({ text: z.string().optional(), limit: z.number().int().min(1).max(100).default(50) }),
        run: (input, { user }) => as(user, (mine) => mine.bookmarks.list(input)),
      },
      "bookmarks.addTags": {
        does: "Add tags to a bookmark. Returns the bookmark.",
        scope: "bookmarks:write",
        input: { id: "string", tags: "array" },
        run: ({ id, tags }, { user }) => as(user, (mine) => mine.bookmarks.addTags(id, z.array(z.string().max(50)).max(20).parse(tags))),
      },
      "bookmarks.delete": {
        does: "Delete a bookmark for good.",
        scope: "bookmarks:write",
        effect: "destructive",
        input: { id: "string" },
        run: ({ id }, { user }) => as(user, (mine) => mine.bookmarks.delete(id)),
      },
    },
    events: { "bookmark.created": "The user saved a bookmark. Payload: { id, url, title, tags }." },
    before: { "bookmark.create": { means: "A bookmark is about to be saved. Payload: { url, title, tags }.", scope: "bookmarks:write", changes: { title: "string", tags: "array" } } },
    network: ["api.github.com"],
    secrets: { github: { domain: "api.github.com", does: "A GitHub token, to read your stars." } },
    ...options,
  });
}
```

- **Act as the user.** `who.user` is the only identity to trust. An id in the
  input is a request, not a permission: look it up as that user. Use one form of
  user id everywhere, a string: `String(user.id)`.
- **`does`** is read by people granting it and agents calling it: say what comes
  back. Names can't start with `net.`, `storage.`, `time.`, `graft.` or `call`.
- **`scope`** is what a user grants. Reuse the app's own API scopes if it has them.
- **`effect`** is `"read"`, `"write"` (the default) or `"destructive"`. A
  destructive call fails with "waiting for approval" until the user says yes to
  that exact input, once. Use it for what can't be undone or reaches other
  people: deleting, sending, paying.
- **`input`** is a zod schema (4.2 or later), a JSON Schema of an object, or a
  flat shape: `string`, `number`, `boolean`, `object`, `array` or `any`, with
  `?` for optional. Prefer the schema the app has, with `z.coerce.date()` for
  `z.date()`. Nothing is checked inside a flat `array` or `object`: do that in
  `run`, as `addTags` does. TypeScript types `run` from an `input` above it.
- **`run`** returns plain JSON. Pick the fields: never return a whole database
  row. Return at most a few hundred items, with a cursor for more.
- **Errors.** A plain `Error`'s message reaches the feature. A subclass, or one
  with a `code` or a `cause`, is shown as "internal error", and its stack goes
  to the audit log. With tRPC, `app.as(user)` is
  `appRouter.createCaller(contextFor(user))`, and the errors to pass on are
  `error instanceof TRPCError && error.code !== "INTERNAL_SERVER_ERROR"`.
- **Be quick.** A command or handler has 5 seconds, waiting on your app
  included. One that runs over is stopped, and starts afresh on its next run;
  after 3 stops in a row, not until the process restarts. For slow work, start
  a job and return its id, or raise `limits: { ms }`.

**Don't expose** passwords, tokens, sessions or API keys; admin or billing
actions; anything that changes who may see what; other users' ids or emails
that this user can't already see; raw SQL, file paths or "call any endpoint".

## 2. Connect it to the app

```js
// graft/instance.js
import { AppError } from "../app/errors.js";

const pending = new Set();

/** This process's surface, opened once. It's on globalThis because a bundler may load this file twice. */
export const graft = () =>
  (globalThis.appGraft ??= openReal().catch((error) => {
    globalThis.appGraft = undefined;
    throw error;
  }));

async function openReal() {
  if (process.env.GRAFT_DEV) throw new Error("Developer mode reached the real app: call useSurface() before anything else");
  return (await import("./open.js")).open();
}

/** For developer mode: the app's own code reaches this surface, never the real one. */
export const useSurface = (s) => void (globalThis.appGraft = Promise.resolve(s));

/** Tell a user's features what happened, after it's saved. The user's action doesn't wait for them or fail with them. */
export function notify(event, payload, user) {
  const sent = graft()
    .then((s) => s.emit(event, payload, { user }))
    .then((all) => { for (const d of all) if (!d.ok) console.warn(`Feature ${d.id} failed on ${event}: ${d.error}`); })
    .catch((error) => console.error(`Features weren't told of ${event}:`, error))
    .finally(() => pending.delete(sent));
  pending.add(sent);
}

/** Wait for every notify() so far: before the process stops, and in developer mode. */
export const settled = () => Promise.all(pending);

/** Ask a user's features before doing something. Returns what to do it with. Check that again: features may have written it. */
export async function ask(action, input, user) {
  const s = await graft().catch(() => null);
  if (!s) return input;
  const { payload, vetoed } = await s.before(action, input, { user });
  if (vetoed) throw new AppError(`${vetoed.feature} stopped this: ${vetoed.reason}`);
  return payload;
}
```

Then, in the app, wherever a bookmark is created:

```js
// app/create-bookmark.js
import { ask, notify } from "../graft/instance.js";
import { bookmarkInput } from "./schemas.js";

export async function createBookmark(db, user, input) {
  const checked = bookmarkInput.parse(await ask("bookmark.create", bookmarkInput.parse(input), user));
  const { id, url, title, tags } = await db.insertBookmark(user, checked);
  notify("bookmark.created", { id, url, title, tags }, user);
  return { id, url, title, tags };
}
```

- **Events.** Call `notify` after the commit, in every place that makes the
  change: the UI's route, the API, imports, workers. Best is one function that
  they all go through. Send one event per user who should know. Delivery is at
  most once.
- **Loops.** While a capability that a feature called runs, `emit` and `before`
  skip that feature, and every feature whose call led there. Others still hear
  it. So a feature that tags bookmarks on `bookmark.updated` doesn't loop.
- **Queues** end that. If the app sends events from a queue's worker, Graft
  can't know a feature caused one: mark the jobs that a capability's `run`
  queues, and don't emit for those.
- **Before hooks** are optional. A handler that fails is skipped. Each may take
  up to `limits.ms`, so use them only where the user can wait. Graft checks only
  the top-level types of `changes`: parse the result with the app's own schema.
  Hooks don't guard the app, since a feature's own isn't asked about what it did
  itself. Rules that must hold belong in `canGrant` or the app.

## 3. Open it, once in each process

```js
// graft/open.js
import { app, db } from "../app/index.js";
import { appSurface } from "./surface.js";
import { encrypted, sqlStore } from "./store.js";

export async function open() {
  const s = appSurface(app, {
    store: sqlStore(db, "graft"),
    secretStore: encrypted(sqlStore(db, "graft_secrets"), Buffer.from(process.env.GRAFT_SECRET_KEY, "hex")),
    canGrant: (user, scope) => app.isActive(user),
    timeZone: (user) => app.timeZoneOf(user),
    authenticate: (headers) => app.userForApiKey(headers.authorization),
    audit(entry) {
      try {
        db.prepare("INSERT INTO graft_audit (at, user_id, entry) VALUES (?, ?, ?)").run(entry.at, entry.user, JSON.stringify(entry));
      } catch (error) {
        console.error("Graft's audit entry wasn't saved:", error);
      }
    },
  });
  const all = await s.restore().catch((error) => {
    s.close();
    throw error;
  });
  for (const f of all) if (!f.ok) console.warn(`Feature ${f.id} of ${f.user} isn't running: ${f.error}`);
  return s;
}
```

Call `await graft()` when each process starts, so that schedules run before
anyone visits. When it stops: `(await graft()).close()`, then `await settled()`.

- **`restore()`** runs saved installs again. Without it, nothing installed
  before, or in another process, runs here.
- **`canGrant`** is your policy, asked at install and on every call, also about
  `net:<domain>` and `secret:<name>`. The default is yes to everything. Only
  `true` allows; an error, or 2 seconds, is a no. Refuse disabled accounts here.
- **`network`** (step 1) lists the only domains features may ask for. Keep it
  short, or leave it out: a feature can send there anything it can read.
  **`secrets`** are keys that users store, added to requests for one domain.
  Features never see them.
- **`audit`** gets every capability call, install and uninstall. Graft itself
  keeps only this process's last 1,000. It ignores an error here, so log yours.
- **`schedule: true`** gives features `every.hour`, `every.day` and
  `every.month`. Set it the same in every process: with `swap`, one fires each.
- A feature that uses CPU blocks its process for up to `limits.ms`.

### The store

Two tables that only Graft writes, and your audit table, in a migration of the
app's own:

```sql
CREATE TABLE graft (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE graft_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE graft_audit (at TEXT NOT NULL, user_id TEXT NOT NULL, entry TEXT NOT NULL);
```

`swap` lets several processes share the store: save `to` only if the saved text
is still `from`, in one statement, and say whether it did. Without it, only one
process may. This is for better-sqlite3 (with drizzle, `db.$client`):

```js
// graft/store.js
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const sqlStore = (db, table) => ({
  get: (key) => db.prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key)?.value,
  set: (key, text) => void db.prepare(`INSERT INTO ${table} VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(key, text),
  delete: (key) => void db.prepare(`DELETE FROM ${table} WHERE key = ?`).run(key),
  swap: (key, from, to) =>
    (from === null
      ? db.prepare(`INSERT INTO ${table} VALUES (?, ?) ON CONFLICT (key) DO NOTHING`).run(key, to)
      : db.prepare(`UPDATE ${table} SET value = ? WHERE key = ? AND value = ?`).run(to, key, from)
    ).changes === 1,
});

/** Users' keys, encrypted with a 32-byte key that isn't in the database. */
export const encrypted = (store, key) => ({
  async get(name) {
    const saved = await store.get(name);
    if (!saved) return null;
    const [iv, tag, text] = saved.split(".").map((part) => Buffer.from(part, "base64"));
    const opened = createDecipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(name)).setAuthTag(tag);
    return Buffer.concat([opened.update(text), opened.final()]).toString("utf8");
  },
  set(name, value) {
    const iv = randomBytes(12);
    const sealed = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(name));
    const text = Buffer.concat([sealed.update(value, "utf8"), sealed.final()]);
    return store.set(name, [iv, sealed.getAuthTag(), text].map((part) => part.toString("base64")).join("."));
  },
  delete: (name) => store.delete(name),
});
```

Make the key once with `openssl rand -hex 32`. For Postgres, with `pg` (keep
the column `TEXT`: `JSONB` rewrites the text, and `swap` would never match):

```js
const rows = async (sql, ...values) => (await pool.query(sql, values)).rows;
export const pgStore = {
  get: async (key) => (await rows("SELECT value FROM graft WHERE key = $1", key))[0]?.value,
  set: (key, text) => rows("INSERT INTO graft VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, text),
  delete: (key) => rows("DELETE FROM graft WHERE key = $1", key),
  swap: async (key, from, to) =>
    (from === null
      ? await rows("INSERT INTO graft VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key", key, to)
      : await rows("UPDATE graft SET value = $3 WHERE key = $1 AND value = $2 RETURNING key", key, from, to)
    ).length === 1,
};
```

Redis works too, if it is persistent and never evicts keys, with a Lua script
for `swap`. The Postgres store was run against PGlite, not a real server.

## 4. Developer mode

Agents try features on sample data before anyone installs them. `devMode`
returns a new surface over a fresh copy each time. `app/sample.js` is yours to
write: `emptyApp()` is the app's own code over an empty in-memory or temporary
database, and `fill(app)` adds made-up data for two users. **Nothing here may
open the real database, send mail or call a real service.** Many apps open the
database when a module is imported, and bundlers move `import` lines up. So set
the environment first, and load everything of the app with `await import(...)`:

```js
// graft.dev.js
process.env.SHELF_DB = ":memory:";
const { createBookmark } = await import("./app/create-bookmark.js");
const { emptyApp, fill } = await import("./app/sample.js");
const { settled, useSurface } = await import("./graft/instance.js");
const { appSurface } = await import("./graft/surface.js");

export default appSurface(null, {
  async devMode() {
    const app = emptyApp();
    const s = appSurface(app, { timeZone: "Europe/Paris" });
    useSurface(s); // Before the sample data: saving that sends events
    await fill(app);
    return {
      surface: s,
      user: "sam",
      actions: {
        save: {
          does: 'Save a bookmark as Sam would: --save \'{"url":"https://example.com","title":"Example","tags":[]}\'',
          run: async (input) => {
            const saved = await createBookmark(app.db, "sam", input);
            await settled();
            return { Saved: saved };
          },
        },
      },
      show: async () => ({ "Sam's bookmarks": await app.as("sam").bookmarks.list({ limit: 100 }) }),
      close: () => app.close(),
    };
  },
});
```

If the app's code uses another surface meanwhile, `graft try` fails and says so.
The `graft` command also sets `GRAFT_DEV` before it loads this file: have the
module that opens the real database throw if that is set and the path is real.

The command looks for `graft.dev.js` in this folder or one above, always
plain JavaScript. With TypeScript sources, put the code above in `graft/dev.ts`,
ending in `export const dev = appSurface(...)`, install `tsx`, and write this
(run it from `tsconfig.json`'s folder if you use `paths`):

```js
import { tsImport } from "tsx/esm/api";
const { dev } = await tsImport("./graft/dev.ts", import.meta.url);
export default dev;
```

Where the sources aren't shipped, as in a container, build it instead, with
native packages external:

```bash
npx esbuild graft/dev.ts --bundle --platform=node --format=esm --external:graft-sdk --external:better-sqlite3 --outfile=graft.dev.js
```

Read the guide as a stranger would: it is all a feature's author gets. `new`
writes a template, and prints the command that runs it.

```bash
npx graft guide > GRAFT.md
npx graft new hello.js
npx graft try hello.js --grant '*,net:api.github.com,secret:github' --save '{"url":"https://example.com","title":"Example","tags":[]}'
```

## 5. Let users' agents in

One MCP endpoint in the app's own server. A signed-in agent can read the guide,
try a feature on sample data, ask for an install, and run what is installed. It
can't install anything or answer an approval.

```js
// graft/agents.js
import { endpoint } from "graft-sdk";
import { graft } from "./instance.js";

let mcp;
/** Takes a web Request and returns a Response, or takes Node's (request, response) and answers it. */
export const agents = async (...request) => (mcp ??= endpoint(await graft(), { dev: "graft.dev.js" }))(...request);
```

| Server | Mount it |
| --- | --- |
| Express | `server.all("/mcp", (req, res, next) => agents(req, res).catch(next))`, **before** `express.json()` |
| Hono | `server.all("/mcp", (c) => agents(c.req.raw))`, before anything that reads the body |
| Next.js | `app/mcp/route.ts`: `export const POST = (request: Request) => agents(request)` |
| Node `http` | `if (request.url === "/mcp") return agents(request, response).catch(() => response.destroy())` |

- **`authenticate`** gets each request's headers, in lowercase, and returns the
  user's id, or nothing. Use the app's API keys, not its session cookie. For a
  key with scopes, return `{ user, scopes }`, in this surface's scopes: what its
  agent runs, and what that causes, can then use no others. Include the before
  hooks' scopes: a hook without its scope is skipped, and the action goes ahead.
- Each try is a process of its own. Of the app's environment it gets `PATH` and
  the like, and variables named `GRAFT_DEV_*`. `dev` is a path from the folder
  the app runs in.
- Requests with an `Origin` header are refused, so web pages can't call it. Put
  it behind TLS, and let the app's own CSRF check pass this route.
- An app with no server of its own can run `npx graft serve`, with a
  `graft.serve.js` that exports the real surface.

## 6. The screens

`panel` is every screen a user needs: install requests and approvals to answer,
their features, a form for each command, installing pasted code, keys and the
log. Mount it at one path, after what reads the app's session:

```js
// graft/screens.js
import { panel } from "graft-sdk";
import { app, db } from "../app/index.js";
import { graft } from "./instance.js";

let mounted;
export const screens = async (...request) => (mounted ??= panel(await graft(), {
  user: (request) => app.userForSession(request),
  log: (user) => db.prepare("SELECT entry FROM graft_audit WHERE user_id = ? ORDER BY at DESC LIMIT 50").all(user).map((row) => JSON.parse(row.entry)),
  mcp: "/mcp",
}))(...request);
```

| Server | Mount it |
| --- | --- |
| Express | `server.use("/graft", (req, res, next) => screens(req, res).catch(next))` |
| Hono | `server.all("/graft/*", (c) => screens(c.req.raw))` |
| Next.js | `app/graft/[...path]/route.ts`: `export const GET = (request: Request) => screens(request); export const POST = GET` |
| Node `http` | `if (request.url.startsWith("/graft/")) return screens(request, response).catch(() => response.destroy())` |

Then put this in the settings page, or `import "graft-sdk/panel"` in the
frontend's own bundle instead of the script:

```html
<script type="module" src="/graft/panel.js"></script>
<graft-panel src="/graft"></graft-panel>
```

- **`user`** gets the request as the server has it, and returns the signed-in
  user's id **from the app's own session**, or nothing to refuse. Never read it
  from a query, a body or a header the browser can set.
- Other sites' requests are refused, so it needs no CSRF token. A proxy must
  pass on `Host`, and `Origin` or `Sec-Fetch-Site`.
- An app that signs in with a header, not a cookie, sets the element's `fetch`:
  `el.fetch = (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization } })`.
- A strict Content-Security-Policy needs only `script-src 'self'` and
  `connect-src 'self'`. Send `frame-ancestors 'self'` with the page that holds
  the panel: only that page can stop another site from framing it.
- `show="commands"` picks sections, to put some on another page: `waiting`,
  `features`, `commands`, `install`, `keys`, `activity`.
- It takes the page's font and colors. For more, set `--graft-accent`,
  `--graft-on-accent`, `--graft-danger` and `--graft-radius`, or style its
  `::part(button)`, `::part(section)` and `::part(result)`.
- To translate it: `import { text } from "graft-sdk/panel"`, then
  `Object.assign(text, { run: "Los" })` before it is shown.
- It fires `graft-change`, which bubbles, after an action: reload what a command
  may have changed. Call its `refresh()` when the app changed something.
- When a user is deleted, uninstall their features and set their secrets to
  `null`.

To write your own screens instead, `src/panel.js` shows what they must do: pass
`{ user }` with every id, call `sync(user)` first, show all of an approval's
`input`, and insert everything a feature wrote as text, never as HTML.

## 7. Bundlers and platforms

| Where | What to do |
| --- | --- |
| Next.js | `serverExternalPackages: ["graft-sdk"]` in `next.config`. Without it, `next build` fails. Checked with Next 16.5: `next dev`, `next start` and `output: "standalone"` with Turbopack, and `next start` with webpack. Not tried: the Edge runtime, serverless hosts |
| Next.js, at startup | `instrumentation.ts`: `export async function register() { if (process.env.NEXT_RUNTIME === "nodejs") await (await import("./graft/instance")).graft(); }` |
| Next.js, standalone | Build `graft.dev.js` with esbuild (step 4), and add `outputFileTracingIncludes: { "/mcp": ["./graft.dev.js"] }`, with your route's path |
| A monorepo | Add `graft-sdk` to the package of each app that runs it, not only to a shared package |
| esbuild and others, for a server | Keep `graft-sdk` external |
| TypeScript, for `graft/instance.ts` | `declare global { var appGraft: Promise<Surface> \| undefined }` |
| CommonJS | `require("graft-sdk")` works in Node 22.12 or later. TypeScript needs `"module": "nodenext"` and version 5.8 or later; otherwise use `await import("graft-sdk")` |
| A browser page or worker | The core works, `endpoint`, `panel` and `serve` don't. The Content-Security-Policy needs `'wasm-unsafe-eval'` in `script-src`. Checked in Chromium only. Use a worker: a busy feature freezes its thread |

Import `graft/` from server code only. Not tried: Bun, Deno, Cloudflare Workers.

## 8. Change it later

Save each version's contract: `npx graft contract > contracts/1.0.0.json`.
Adding things needs a minor version. Before removing one, mark it
`deprecated: "Use x; this goes in 2.0"`, and the audit log shows who uses it.
Removing or narrowing needs a major version: `restore()` runs the features that
still fit and keeps the rest, not running. `npx graft migrate feature.js` writes
what an agent needs to update one.

## 9. Test it

```js
// graft/surface.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { emptyApp, fill } from "../app/sample.js";
import { appSurface } from "./surface.js";

test("Sam's feature can't reach Kim's bookmark", async () => {
  const app = emptyApp();
  await fill(app);
  const s = appSurface(app);
  const [kims] = await app.as("kim").bookmarks.list({ limit: 1 });
  const source = `export const needs = ["bookmarks.addTags"];
    export const commands = { go: (input) => graft.bookmarks.addTags(input) };`;
  const feature = await s.install(source, { user: "sam", grant: ["bookmarks:write"] });
  await assert.rejects(feature.run("go", { id: kims.id, tags: ["mine"] }), /No bookmark/);
  s.close();
});
```

Do the same for every capability that takes an id. Then test that an event fires
from each place that makes the change, and that saving works when a feature throws.

## Checklist

Check each line, don't assume it. Security first.

- [ ] Every `run` acts as `who.user` through the app's own access checks, and a
      test proves another user's id is refused.
- [ ] No capability returns or takes credentials, or does an admin's work.
- [ ] `canGrant` is set, and refuses disabled users.
- [ ] What can't be undone, or reaches other people, is `destructive`.
- [ ] Unexpected errors reach features as "internal error" only.
- [ ] `panel`'s `user` comes from the session, and signed out it answers 401.
- [ ] The panel works on the deployed site: behind its proxy and its CSP.
- [ ] Screens of your own pass `{ user }` with every id, and show features' text
      as text. Try a feature named `<b>x</b>`.
- [ ] `authenticate` refuses a missing, wrong or revoked key, and returns
      `scopes` for a narrow one.
- [ ] Secrets are encrypted, in a table of their own.
- [ ] `npx graft try` works with the real database's settings unset.
- [ ] An installed feature still runs after a restart, and an uninstall in one
      process stops it in the others.
- [ ] Saving in the app works, and isn't slower, when a feature fails or hangs.
- [ ] A feature that changes what it reacts to doesn't loop, through queues too.
- [ ] The audit rows are in the database, with the user and the feature.
- [ ] A fresh agent given only `npx graft guide`'s output can write a feature.

## Python

The same surface, from the module `graft`, in Python's style:
`graft.surface(can_grant=...)`, `python -m graft`, `graft.dev.py`,
`graft.serve.py`. `run(input, who)` has `who.user`; raise
`graft.CapabilityError(message)` for errors features may read. An `endpoint`
and a `panel` are ASGI apps: `app.mount("/graft", graft.panel(surface,
user=lambda scope: scope["session"].get("user")))`. `python/README.md` in Graft's repository sets both APIs side by
side. Node and Python processes can't share one store.
