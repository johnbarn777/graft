# Opening a Graft surface on an app

For the agent or person adding Graft to an existing app. This is enough without
Graft's source; `src/index.d.ts` lists every option. People who write features
get GRAFT.md instead, which Graft writes from your surface.

- **A surface** is what you open: the few operations features may call
  (*capabilities*), and what they may react to (*events*).
- **A feature** is one JavaScript file written by a user or their agent. It
  runs in a sealed sandbox, as the user who installed it, and only for them.
- **A grant** is the list of scopes a user gives one feature at install.

Graft checks and audits every call. What a call does, and whose data it
reaches, is your code's job.

Work in this order. The examples are for Shelf, a bookmarks app. `app/` stands
for yours: `app.as(user)` is the operations it has, with its own access checks,
and `AppError` its errors written for users. Graft needs Node 20. In
TypeScript, name the files below `.ts`, except `graft.dev.js`, and write
`options: Omit<Partial<SurfaceOptions>, "capabilities"> = {}`: without the
`Omit`, `run`'s inputs lose their types.

## 1. Choose the capabilities

Start from operations the app has: routes, tRPC procedures, services. Pick the
5 to 15 that real feature requests would use.

```js
// graft/surface.js
import { surface } from "graft-sdk";
import { z } from "zod";
import { AppError } from "../app/errors.js";

/** The surface over one copy of the app: the real one, or one with sample data. */
export function appSurface(app, options = {}) {
  /** Do one thing as this user, through the app's own access checks. Features read the app's errors for users, and no others. */
  const as = async (user, work) => {
    try { return await work(app.as(user)); }
    catch (error) { throw error instanceof AppError ? new Error(error.message) : new Error("Unexpected", { cause: error }); }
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
        does: "Delete a bookmark for good. Returns nothing.",
        label: "Delete one of your bookmarks",
        explain: ({ id }, { user }) => app.as(user).bookmarks.get(id).title,
        scope: "bookmarks:write",
        effect: "destructive",
        input: { id: "string" },
        run: ({ id }, { user }) => as(user, (mine) => mine.bookmarks.delete(id)),
      },
    },
    events: { "bookmark.created": "The user saved a bookmark. Payload: { id, url, title, tags }." },
    before: { "bookmark.create": { means: "A bookmark is about to be saved. Payload: { url, title, tags }.", scope: "bookmarks:write", changes: { title: "string", tags: "array" } } },
    ...options,
  });
}
```

- **Act as the user.** `who.user` is the only identity to trust: look an id in
  the input up as that user. Use one form of user id everywhere, a string.
- **`does`** is for agents: say what comes back. **`label`** is the same for the
  people who grant or approve it, in a short sentence; without it they read
  `does`. Before hooks and events (`{ means, label }`) take one too.
- **`explain`** says what an approval's input stands for, like the title behind
  an id. It is shown as your words, next to the exact input.
- **`scope`** is what a user grants. Reuse the app's own API scopes if it has them.
- **`effect`** is `"read"`, `"write"` (the default) or `"destructive"`. A
  destructive call fails with "waiting for approval" until the user says yes to
  that exact input, once. Use it for what can't be undone or reaches other
  people: deleting, sending, paying.
- **`input`** is a zod schema (4.2 or later), a JSON Schema of an object, or a
  flat shape: `string`, `number`, `boolean`, `object`, `array` or `any`, with
  `?` for optional. Prefer the schema the app has, with `z.coerce.date()` for
  `z.date()`. Nothing is checked inside a flat `array` or `object`: do that in
  `run`, as `addTags` does. In TypeScript, write `input` above `run`.
- **`run`** returns plain JSON. Pick the fields: never return a whole database
  row, nor more than a few hundred items.
- **Errors.** A plain `Error`'s message reaches the feature. A subclass, or one
  with a `code` or a `cause`, is shown as "internal error", and its stack goes
  to the audit log. With tRPC, `app.as(user)` is a `createCaller`, and the
  errors to pass on are `TRPCError`s other than `INTERNAL_SERVER_ERROR`.
- **Be quick.** A command or handler has 5 seconds, waiting on your app
  included, and one stopped 3 times in a row stays stopped until the process
  restarts. For slow work, start a job and return its id, or raise
  `limits: { ms }`.

**Don't expose** passwords, tokens, sessions or API keys; admin or billing
actions; anything that changes who may see what; other users' ids or emails;
raw SQL, file paths or "call any endpoint".

## 2. Connect it to the app

```js
// graft/instance.js
import { AppError } from "../app/errors.js";

const pending = new Set();

/** This process's surface, opened once. It's on globalThis because a bundler may load this file twice. */
export const graft = () =>
  (globalThis.appGraft ??= openReal().catch((error) => { globalThis.appGraft = undefined; throw error; }));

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

- **Events.** Call `notify` after the commit, best in one function that every
  change goes through: the UI's route, the API, imports, workers. Send one event
  per user who should know. Delivery is at most once.
- **Loops.** While a capability that a feature called runs, `emit` and `before`
  skip that feature, and every feature whose call led there. So one that tags
  bookmarks on `bookmark.updated` doesn't loop.
- **Queues** end that, unless each job carries what led to it. Where the app
  adds a job, save `cause: (await graft()).cause()` in it (plain JSON, or null).
  In the worker, do it in `(await graft()).causedBy(job.cause, () => work(job))`.
- **Cost.** Each `emit` or `before` reads the store once, and once more for each
  feature that hears it.
- **Before hooks** are optional. A handler that fails is skipped. Each may take
  up to `limits.ms`, so use them only where the user can wait. Parse the result
  with the app's own schema. Hooks don't guard the app, since a feature's own
  isn't asked about what it did itself: rules that must hold belong in the app.

## 3. Open it, once in each process

```js
// graft/open.js
import { app, db } from "../app/index.js";
import { appSurface } from "./surface.js";
import { sqlStore } from "./store.js";

export async function open() {
  const s = appSurface(app, {
    store: sqlStore(db, "graft"),
    canGrant: (user, scope) => app.isActive(user),
    timeZone: (user) => app.timeZoneOf(user),
    authenticate: (headers) => app.userForApiKey(headers.authorization),
    audit(entry) {
      try {
        db.prepare("INSERT INTO graft_audit (at, user_id, entry) VALUES (?, ?, ?)").run(entry.at, entry.user, JSON.stringify(entry));
      } catch (error) { console.error("Graft's audit entry wasn't saved:", error); }
    },
  });
  const all = await s.restore().catch((error) => { s.close(); throw error; });
  for (const f of all) if (!f.ok) console.warn(`Feature ${f.id} of ${f.user} isn't running: ${f.error}`);
  return s;
}
```

Call `await graft()` when each process starts, so that schedules run before
anyone visits. When it stops: `(await graft()).close()`, then `await settled()`.

- **`restore()`** runs saved installs again. Without it, nothing installed
  before, or in another process, runs here.
- **`canGrant`** is your policy, asked at install and on every call. Only `true`
  allows, and without it everything is. Refuse disabled accounts here.
- **`network: ["api.github.com"]`** lets features ask for a domain. Leave it out
  if you can: they can send there anything they can read.
- **`secrets`**, like `{ github: { domain: "api.github.com", does: "A token." } }`,
  are keys users store. They are added to requests there, and features never see
  them. They need a `secretStore`: a store like the one below, in a table of its
  own, that encrypts with AES-256-GCM, using a key kept out of the database. Use
  a fresh random IV for each `set`, and the row's whole key (user and name) as
  additional data, so that a row copied to another user doesn't decrypt. `get`
  returns `null` when nothing is stored.
- **`timeZone`** decides when a user's day starts. Without it, everyone's starts
  with the server's.
- **`audit`** gets every capability call, install and uninstall, and features'
  `storage.*` calls too: several rows for an event. Delete old ones on a
  schedule, like `DELETE FROM graft_audit WHERE at < ?` with the ISO time 90
  days ago. Graft ignores an error here, so log yours.
- **`schedule: true`** gives features `every.hour`, `every.day` and
  `every.month`. Set it the same in every process: with `swap`, one fires each.
- A feature that loops doesn't hold up your app: features run on threads of
  their own, which start with the first one. It uses a core for up to
  `limits.ms`, 3 times in a row at most. One user can keep two threads busy, so limit
  how many features and requests a user may have, and lower `limits` on a small
  machine. In Python, start your server's worker processes before installing
  or restoring features, not after.

### The store

A table that only Graft writes, and your audit table:

```sql
CREATE TABLE graft (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE graft_audit (at TEXT NOT NULL, user_id TEXT NOT NULL, entry TEXT NOT NULL);
```

`swap` lets several processes share the store: save `to` only if the saved text
is still `from`, in one statement, and say whether it did. Without it, only one
process may. This is for better-sqlite3 (with drizzle, `db.$client`):

```js
// graft/store.js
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
```

Postgres takes the same statements, with `$1` and `await`, and `rowCount === 1`
for `swap`. Keep the column `TEXT`: `JSONB` rewrites the text, and `swap` would never
match. Redis needs a Lua script for `swap`, and must be persistent and never
evict keys.

### Deleting a user

`await (await graft()).forget(user)` deletes everything Graft keeps for them:
features and what they saved, requests, approvals and keys. Call it again if it
fails. Then delete what's yours: their `graft_audit` rows, `forget`'s own
included, and keys saved for a secret you no longer declare. Uninstalling a feature deletes what it saved, and updating it doesn't.

## 4. Developer mode

Agents try features on sample data before anyone installs them. `devMode`
returns a new surface over a fresh copy each time. In `app/sample.js`, yours to
write, `emptyApp()` is the app's own code over an empty in-memory or temporary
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
      actions: { save: {
        does: 'Save a bookmark as Sam would: --save \'{"url":"https://example.com","title":"Example","tags":[]}\'',
        run: async (input) => {
          const saved = await createBookmark(app.db, "sam", input);
          await settled();
          return { Saved: saved };
        },
      } },
      show: async () => ({ "Sam's bookmarks": await app.as("sam").bookmarks.list({ limit: 100 }) }),
      close: () => app.close(),
    };
  },
});
```

If the app's code uses another surface meanwhile, `graft try` fails and says so.
The `graft` command also sets `GRAFT_DEV` before it loads this file: have the
module that opens the real database throw if that is set and the path is real.
Pick a zone that changes its clocks, as Europe/Paris does.

`graft.dev.js` is always plain JavaScript. With TypeScript sources, put the code
above in `graft/dev.ts`, ending in `export const dev = appSurface(...)`, install
`tsx`, and write this (run it from `tsconfig.json`'s folder if you use `paths`):

```js
import { tsImport } from "tsx/esm/api";
const { dev } = await tsImport("./graft/dev.ts", import.meta.url);
export default dev;
```

Agents who connect to the deployed app (step 5) try features there, so ship
`graft.dev.js` with **everything it imports**: migrations, native packages,
workspace packages. Where the sources aren't shipped, build it, then run
`graft try` inside the container to check:

```bash
npx esbuild graft/dev.ts --bundle --platform=node --format=esm --external:graft-sdk --external:better-sqlite3 --outfile=graft.dev.js
```

Read the guide as a stranger would: it is all a feature's author gets.

```bash
npx graft guide > GRAFT.md
npx graft new hello.js
npx graft try hello.js --save '{"url":"https://example.com","title":"Example","tags":[]}'
```

## 5. Let users' agents in

One MCP endpoint in the app's own server. A signed-in agent can read the guide,
try a feature on sample data, ask for an install, and run what is installed. It
can't install or approve anything.

```js
// graft/agents.js
import { endpoint } from "graft-sdk";
import { graft } from "./instance.js";

let mcp;
/** Takes a web Request and returns a Response, or takes Node's (request, response) and answers it. */
export const agents = async (...request) => (mcp ??= endpoint(await graft(), { dev: "graft.dev.js" }))(...request);
```

| Server | Mount `agents`, **before** anything that reads the body, and step 6's `screens`, after what reads the session |
| --- | --- |
| Express | `server.all("/mcp", (req, res, next) => agents(req, res).catch(next))`, and `server.use("/graft", (req, res, next) => screens(req, res).catch(next))` |
| Hono | `server.all("/mcp", (c) => agents(c.req.raw))`, and `server.all("/graft/*", (c) => screens(c.req.raw))` |
| Next.js | `app/mcp/route.ts`: `export const POST = (request: Request) => agents(request)`, and `app/graft/[...path]/route.ts`: `export const GET = (request: Request) => screens(request); export const POST = GET` |
| Node `http` | `if (request.url === "/mcp") return agents(request, response).catch(() => response.destroy())`, and the same for `screens` if it starts with `/graft/` |

- **`authenticate`** gets each request's headers, in lowercase, and returns the
  user's id, or nothing. Use the app's API keys, not its session cookie. For a
  key with scopes, return `{ user, scopes }`, in this surface's scopes: what its
  agent runs, and what that causes, can then use no others. A before hook whose
  scope isn't there is skipped, and the action goes ahead.
- Each try is a process of its own, with only `PATH` and the like and
  `GRAFT_DEV_*` from the app's environment. `dev` is a path from the folder the
  app runs in.
- Web pages can't call it: an `Origin` header is refused. Put it behind TLS, and
  let the app's own CSRF check pass this route.

## 6. The screens

`panel` is every screen a user needs: install requests and approvals to answer,
their features, a form for each command, installing pasted code, keys and the
log. Mount it as step 5's table says:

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

Then put this in the settings page, or `import "graft-sdk/panel"` in the
frontend's own bundle instead of the script:

```html
<script type="module" src="/graft/panel.js"></script>
<graft-panel src="/graft"></graft-panel>
```

- **`user`** returns the signed-in user's id **from the app's own session**, or
  nothing to refuse. Never read it from a query, a body or a header the browser
  can set.
- Other sites' requests are refused, so it needs no CSRF token. A proxy must
  pass on `Host`, and `Origin` or `Sec-Fetch-Site`.
- An app that signs in with a header, not a cookie, sets the element's `fetch`:
  `el.fetch = (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization } })`.
- It needs only `script-src 'self'` and `connect-src 'self'` of a strict CSP.
  The page that holds it should send `frame-ancestors 'self'`: nothing else
  stops another site from framing it.
- `show="commands"` picks sections: `waiting`, `features`, `commands`,
  `install`, `keys`, `activity`. It takes the page's font and colors; for more,
  set `--graft-accent`, `--graft-on-accent`, `--graft-danger` and
  `--graft-radius`, or style `::part(button)`, `(section)` and `(result)`.
- To translate it: `import { text } from "graft-sdk/panel"`, then
  `Object.assign(text, { run: "Los" })` before it is shown.
- It fires `graft-change`, which bubbles, after an action: reload what a command
  may have changed. Call its `refresh()` when the app changed something.

To write your own screens instead, do as `src/panel.js` does: pass `{ user }`
with every id, call `sync(user)` first, show all of an approval's `input` (and
of a command's you offer to run again), and insert features' words as text.

## 7. Bundlers and platforms

| Where | What to do |
| --- | --- |
| Next.js | `serverExternalPackages: ["graft-sdk"]` in `next.config`. Without it, `next build` fails. Checked with Next 16.5: `next dev`, and `next start` and `output: "standalone"` with Turbopack and webpack. Not tried: the Edge runtime, serverless hosts |
| Next.js, at startup | `instrumentation.ts`: `export async function register() { if (process.env.NEXT_RUNTIME === "nodejs") await (await import("./graft/instance")).graft(); }` |
| Next.js, standalone | Build `graft.dev.js` (step 4), and list it and what it loads in `outputFileTracingIncludes: { "/mcp": ["./graft.dev.js"] }`, with your route's path |
| A monorepo, or a bundled server | Add `graft-sdk` to the package of each app that runs it, and keep it external |
| TypeScript, for `graft/instance.ts` | `declare global { var appGraft: Promise<Surface> \| undefined }` |
| CommonJS | `require("graft-sdk")` works in Node 22.12 or later. TypeScript needs `"module": "nodenext"` and version 5.8 or later; otherwise use `await import("graft-sdk")` |
| A browser worker | The core works, `endpoint`, `panel` and `serve` don't. The Content-Security-Policy needs `'wasm-unsafe-eval'` in `script-src`. Checked in Chromium only |

Import `graft/` from server code only. Not tried: Bun, Deno, Cloudflare Workers.

## 8. Change it later

Save each version's contract: `npx graft contract > contracts/1.0.0.json`.
Before removing something, mark it `deprecated: "Use x; this goes in 2.0"`, and
the audit log shows who uses it. Removing or narrowing needs a major version:
features that no longer fit are kept, not running, and `npx graft migrate
feature.js` writes what an agent needs to update one.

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

Do the same for every capability that takes an id, and test that an event fires
from each place that makes the change.

## Checklist

Check each line, don't assume it.

- [ ] A test proves that every `run` refuses another user's id.
- [ ] No capability returns or takes credentials, or does an admin's work.
- [ ] What can't be undone, or reaches other people, is `destructive`, and its
      approval reads well to someone who has never seen an id.
- [ ] Unexpected errors reach features as "internal error" only.
- [ ] On the deployed site, the panel works, answers 401 when signed out, and a
      try over MCP works too.
- [ ] `authenticate` refuses a missing, wrong or revoked key, and returns
      `scopes` for a narrow one.
- [ ] `npx graft try` works with the real database's settings unset.
- [ ] Deleting a user leaves no row with their id in Graft's tables.
- [ ] Installs survive a restart, and uninstalls hold in every process.
- [ ] Saving in the app works, and isn't slower, when a feature fails or hangs.
- [ ] A feature that changes what it reacts to doesn't loop, through queues too.
- [ ] A fresh agent given only `npx graft guide`'s output can write a feature.

## Python

The same surface, from the module `graft`, in Python's style: `can_grant=`,
`python -m graft`, `graft.dev.py`. Raise `graft.CapabilityError(message)` for
errors features may read. `endpoint` and `panel` are ASGI apps to mount.
`python/README.md` in Graft's repository sets both APIs side by side. Node and
Python processes can't share one store.
