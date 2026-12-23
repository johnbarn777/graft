# Opening a Graft surface on an app

For the agent or person adding Graft to an existing app. You don't have to read
Graft's source: this is enough, and `src/index.d.ts` lists every option.
People who write features get another file, GRAFT.md, which Graft writes from
your surface.

- **A surface** is what you open: the few operations features may call
  (*capabilities*), and what they may react to (*events*).
- **A feature** is one JavaScript file written by a user or their agent. It
  runs in a sealed WebAssembly sandbox: no network, no files, no imports.
- **A grant** is the list of scopes a user gives one feature at install.

A feature acts as the user who installed it, and only for them. Only JSON
crosses between it and your app. Graft checks and audits every call; what each
call does, and whose data it reaches, is your code's job.

Work in this order. The examples are for Shelf, a bookmarks app. The files in
`app/` stand for yours: `app.as(user)` is the operations the app already has,
with its own access checks, and `AppError` its errors written for users.

Graft needs Node 20 or later. In a TypeScript project, name the files below
`.ts`, except `graft.dev.js`, and add types: `options: Partial<SurfaceOptions>`,
`Store`, `SecretStore`, `Surface`, `EndpointRequest` all come from `graft-sdk`.

## 1. Choose the capabilities

Start from operations the app has: routes, tRPC procedures, services. Pick 5
to 15 that real feature requests would use, not all of them. Reading, creating
and changing the app's main things is a good first set.

```js
// graft/surface.js
import { surface } from "graft-sdk";
import { z } from "zod";
import { AppError } from "../app/errors.js";
import { asFeature } from "./instance.js";

class Internal extends Error {}

/** The surface over one copy of the app: the real one, or one with sample data. */
export function appSurface(app, options = {}) {
  /** Do one thing as this user, through the app's own access checks. */
  const as = (user, work) => asFeature(async () => {
    try {
      return await work(app.as(user));
    } catch (error) {
      if (error instanceof AppError) throw new Error(error.message);
      throw new Internal(error?.stack ?? String(error));
    }
  });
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
    events: { "bookmark.created": "The user saved a bookmark. Payload: { id, url, title, tags }. Not sent for changes features make." },
    before: { "bookmark.create": { means: "A bookmark is about to be saved. Payload: { url, title, tags }.", scope: "bookmarks:write", changes: { title: "string", tags: "array" } } },
    network: ["api.github.com"],
    secrets: { github: { domain: "api.github.com", does: "A GitHub token, to read your stars." } },
    ...options,
  });
}
```

- **Act as the user.** `who.user` is the only identity to trust. Pass it to the
  app's own access checks. An id in the input is a request, not a permission:
  look it up as that user. Use one form of user id everywhere, and make it a
  string: `String(user.id)`.
- **Names** look like `bookmarks.list`. `net.`, `storage.`, `time.`, `graft.`
  and `call` are Graft's. **`does`** is read by people granting it and agents
  calling it: say what comes back.
- **`scope`** is what a user grants. Reuse the app's own API scopes if it has
  them, or use `things:read` and `things:write`.
- **`effect`** is `"read"`, `"write"` (the default) or `"destructive"`. A
  destructive call fails with "waiting for approval" until the user says yes to
  that exact input, once. Use it for what can't be undone or reaches other
  people: deleting, sending, paying.
- **`input`** is a zod schema (4.2 or later), a JSON Schema of an object, or a
  flat shape: `string`, `number`, `boolean`, `object`, `array` or `any`, with
  `?` for optional. Prefer the schema the app has, with `z.coerce.date()` in
  place of `z.date()`, since JSON has no dates. Nothing is checked inside a flat
  `array` or `object`: do that in `run`, as `addTags` does. Write `input` before
  `run`, and TypeScript types `run` from it.
- **`run`** returns plain JSON. Pick the fields: never return a whole database
  row. Return at most a few hundred items, with a cursor for more.
- **Errors.** A plain `Error`'s message reaches the feature. Any subclass is
  shown as "internal error", and its stack goes to the audit log. Node's own
  network errors are plain too, and name addresses, so translate errors in one
  place, as `as` does. With tRPC, `app.as(user)` is
  `appRouter.createCaller(contextFor(user))`, and the errors to pass on are
  `error instanceof TRPCError && error.code !== "INTERNAL_SERVER_ERROR"`.
- **Be quick.** A command or handler has 5 seconds, waiting on your app
  included. One that runs over is stopped, and every later run of that feature
  fails until it is installed again or the process restarts. For slow work,
  start a job and return its id, or raise `limits: { ms }`.

**Don't expose** passwords, tokens, sessions or API keys; admin or billing
actions; anything that changes who may see what; other users' ids or emails
that this user can't already see; raw SQL, file paths or "call any endpoint".

## 2. Connect it to the app

```js
// graft/instance.js
import { AsyncLocalStorage } from "node:async_hooks";
import { AppError } from "../app/errors.js";

const features = new AsyncLocalStorage();
const pending = new Set();

/** This process's surface, opened once. It's on globalThis because a bundler may load this file twice. */
export const graft = () =>
  (globalThis.appGraft ??= import("./open.js").then((m) => m.open()).catch((error) => {
    globalThis.appGraft = undefined;
    throw error;
  }));

/** For developer mode: the app's own code reaches this surface, never the real one. */
export const useSurface = (s) => void (globalThis.appGraft = Promise.resolve(s));

export const asFeature = (work) => features.run(true, work);
export const madeByFeature = () => features.getStore() === true;

/** Tell a user's features what happened, after it's saved. The user's action doesn't wait for them or fail with them. */
export function notify(event, payload, user) {
  if (madeByFeature()) return;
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
  if (madeByFeature()) return input;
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

- **Events.** Call `notify` after the change is saved (after the commit), in
  every place that makes the change: the UI's route, the API, imports, workers.
  One function that they all go through is best. Send one event per user who
  should know. Delivery is at most once.
- **Loops.** Graft does not detect them. A feature that tags a bookmark on
  `bookmark.updated` causes another `bookmark.updated`, forever. So `notify`
  skips changes that features make, and the event's text says so.
- **Never await `emit` or `before` inside a capability's `run`.** A feature runs
  one thing at a time, so one that hears its own change waits for itself until
  the time limit stops it. `notify` and `ask` skip those. It also means one
  feature's `before` hook doesn't see what another feature does.
- **Queues.** If the app sends events through a queue, call `await s.emit(...)`
  in its worker instead. Put `madeByFeature()` on the job where you queue it,
  and skip those jobs: the flag doesn't travel by itself.
- **Before hooks** are optional. A handler that fails is skipped, so a broken
  feature can't block the user. Each may take up to `limits.ms`, so use them
  only where the user can wait. Graft checks the top-level types of `changes`
  and nothing inside them: parse the result with the app's own schema.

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
  try {
    for (const f of await s.restore()) if (!f.ok) console.warn(`Feature ${f.id} of ${f.user} isn't running: ${f.error}`);
    return s;
  } catch (error) {
    s.close();
    throw error;
  }
}
```

Call `await graft()` when each process starts, so that schedules run before
anyone visits. When it stops: `(await graft()).close()`, then `await settled()`.

- **`restore()`** runs saved installs again. Without it, nothing installed
  before, or in another process, runs here.
- **`canGrant`** is your policy, asked at install and on every call. The default
  is yes to everything. Only `true` allows; an error, or 2 seconds, is a no.
  Refuse disabled accounts here. It is also asked about `net:<domain>` and
  `secret:<name>`.
- **`network`** (step 1) lists the only domains features may ask for. Keep it
  short, or leave it out: a feature can send there anything it can read.
  **`secrets`** are keys that users store, added to requests for one domain.
  Features never see them.
- **`audit`** gets every capability call. In memory, Graft keeps only this
  process's last 1,000. Catch your own errors: a promise that rejects here is
  not handled by Graft and can stop Node. Entries for installs and uninstalls
  come only with the `extensions` option, so log those in your routes (step 6).
- **`schedule: true`** gives features `every.hour`, `every.day` and
  `every.month`. It is part of the contract, so set it the same in every
  process. All of them may run the clock: with `swap`, one fires each event.
- A feature that uses CPU blocks its process for up to `limits.ms`.

### The store

Two tables that only Graft writes, `graft` and `graft_secrets`, and your audit
table. Add them in a migration of the app's own:

```sql
CREATE TABLE graft (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE graft_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE graft_audit (at TEXT NOT NULL, user_id TEXT NOT NULL, entry TEXT NOT NULL);
```

`swap` lets several processes share the store: save `to` only if the saved text
is still `from`, in one statement, and say whether it did. Without `swap`, only
one process may use it. This is for better-sqlite3 (with drizzle, `db.$client`):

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

For Redis, with `ioredis`, only if it is persistent and never evicts keys:

```js
const SWAP = `local saved = redis.call("GET", KEYS[1])
if ARGV[1] == "new" and saved or ARGV[1] == "old" and saved ~= ARGV[2] then return 0 end
redis.call("SET", KEYS[1], ARGV[3])
return 1`;
export const redisStore = {
  get: (key) => redis.get(`graft:${key}`),
  set: (key, text) => redis.set(`graft:${key}`, text),
  delete: (key) => redis.del(`graft:${key}`),
  swap: async (key, from, to) => (await redis.eval(SWAP, 1, `graft:${key}`, from === null ? "new" : "old", from ?? "", to)) === 1,
};
```

The Postgres and Redis stores were run against in-process stand-ins (PGlite and
ioredis-mock), not real servers.

## 4. Developer mode

Agents try features on sample data before anyone installs them. `devMode`
returns a new surface over a fresh copy each time. `sampleApp()` is yours to
write: the app's own code over an empty in-memory or temporary database, with
made-up data for two users. **It must never open the real database, send mail or
call a real service.** Many apps open the database when a module is imported, so
check what `graft/surface.js` imports, and set the environment to a temporary
folder before importing the rest.

```js
// graft.dev.js
import { createBookmark } from "./app/create-bookmark.js";
import { sampleApp } from "./app/sample.js";
import { settled, useSurface } from "./graft/instance.js";
import { appSurface } from "./graft/surface.js";

export default appSurface(null, {
  devMode() {
    const app = sampleApp();
    const s = appSurface(app);
    useSurface(s);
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

The `graft` command looks for `graft.dev.js` in this folder or one above. It is
always plain JavaScript. With TypeScript sources, put the code above in
`graft/dev.ts`, ending in `export const dev = appSurface(...)`, install `tsx`,
and write this. It works with or without `"type": "module"`, and with
`tsconfig.json`'s `paths` when run from that folder:

```js
import { tsImport } from "tsx/esm/api";
const { dev } = await tsImport("./graft/dev.ts", import.meta.url);
export default dev;
```

Where the sources aren't shipped, as in a container, build `graft.dev.js`
instead. Keep `graft-sdk` and native packages external:

```bash
npx esbuild graft/dev.ts --bundle --platform=node --format=esm --external:graft-sdk --external:better-sqlite3 --outfile=graft.dev.js
```

Now check it. Read the guide as a stranger would: it is all a feature's author
gets. `new` writes a template to try, and prints the command that runs it.

```bash
npx graft guide > GRAFT.md
npx graft new hello.js
npx graft try hello.js --grant '*,net:api.github.com,secret:github' --save '{"url":"https://example.com","title":"Example","tags":[]}'
```

An agent on this machine can use the same over MCP: `npx graft mcp`.

## 5. Let users' agents in

One MCP endpoint in the app's own server. A signed-in agent can read the guide,
try a feature on sample data, ask for an install, and run what is installed. It
can't install anything or answer an approval.

```js
// graft/agents.js
import { endpoint } from "graft-sdk";
import { graft } from "./instance.js";

let respond;
const answer = async (request) => (respond ??= endpoint(await graft(), { dev: "graft.dev.js" }))(request);

/** The body as it was sent, or null when it's over `max` bytes. It is read to its end, so that the connection can be used again. */
async function bytes(stream, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream ?? []) {
    size += chunk.length;
    if (size <= max) chunks.push(chunk);
  }
  return size > max ? null : Buffer.concat(chunks);
}

/** For Hono, Next.js, and others with a web Request and Response. */
export async function handleWeb(request) {
  const { status, headers, body } = await answer({ method: request.method, headers: request.headers, signal: request.signal, body: (max) => bytes(request.body, max) });
  return new Response(body || null, { status, headers });
}

/** For Node's own http server, and Express. */
export async function handleNode(request, response) {
  const hangUp = new AbortController();
  response.once("close", () => response.writableFinished || hangUp.abort());
  const { status, headers, body } = await answer({ method: request.method, headers: request.headers, signal: hangUp.signal, body: (max) => bytes(request, max) });
  response.writeHead(status, headers).end(body);
}
```

| Server | Mount it |
| --- | --- |
| Express | `server.all("/mcp", handleNode)`, **before** `express.json()` |
| Hono | `server.all("/mcp", (c) => handleWeb(c.req.raw))`, before anything that reads the body |
| Next.js | `app/mcp/route.ts`: `export const POST = (request: Request) => handleWeb(request)` |
| Node `http` | `if (request.url === "/mcp") handleNode(request, response).catch(() => response.destroy())` |

- **`authenticate`** gets each request's headers, in lowercase, and returns the
  user's id as a string, or nothing. Use the app's API keys, not its session
  cookie. If keys have scopes, accept only full ones, or ones with a scope made
  for this: Graft can't narrow a request to the key's scopes.
- `dev` is a path from the folder the process runs in. Each try is a process of
  its own that gets none of the app's environment but `PATH` and the like, and
  variables named `GRAFT_DEV_*`.
- Requests with an `Origin` header are refused, so web pages can't call it. Put
  it behind TLS, and let the app's own CSRF check pass this route.
- An app with no server of its own can run `npx graft serve`, with a
  `graft.serve.js` that exports the real surface.

## 6. The screens

One page in the user's settings, and commands wherever the app has a menu or
command palette. Ready-made screens are planned, so keep yours thin: these
functions, behind the app's own routes, session and CSRF checks. `user` is
always the signed-in user, never a value from the request.

```js
// graft/screens.js
import { graft } from "./instance.js";
import { appSurface } from "./surface.js";

const mine = async (user, id) => {
  const s = await graft();
  await s.sync(user);
  const feature = s.features(user).find((f) => f.id === id);
  if (!feature) throw new Error("You have no such feature");
  return feature;
};

/** Everything the page shows. */
export async function overview(user) {
  const s = await graft();
  await s.sync(user);
  const waiting = (all) => all.filter((x) => x.status === "waiting");
  return {
    features: s.features(user).map((f) => ({ id: f.id, name: f.name, scopes: [...f.grant], installedAt: f.stats.installedAt })),
    commands: s.commands(user).map(({ id, feature, command, does, input }) => ({ id, feature, command, does, input })),
    requests: waiting(await s.installRequests(user)).map(({ id, name, markdown, source }) => ({ id, name, markdown, source })),
    approvals: waiting(await s.approvals(user)).map(({ id, feature, does, input, expiresAt }) => ({ id, feature, does, input, expiresAt })),
    secrets: await s.secrets(user),
  };
}

export const runCommand = async (user, { id, command, input }) => (await mine(user, id)).run(command, input);
export const uninstall = async (user, { id }) => (await mine(user, id)).uninstall();
export const approve = async (user, { id }) => void (await (await graft()).approve(id, { user }));
export const deny = async (user, { id }) => void (await (await graft()).deny(id, { user }));
export const approveInstall = async (user, { id }) => void (await (await graft()).approveInstall(id, { user }));
export const denyInstall = async (user, { id }) => (await graft()).denyInstall(id, { user });
export const setSecret = async (user, { name, value }) => (await graft()).setSecret(user, name, value || null);

/** What pasted code asks for. It loads on a surface with no app behind it, and nothing is installed. */
export async function inspect(source) {
  const s = appSurface(null);
  s.close();
  const { capabilities, before, network, secrets } = s.contract;
  const extra = [...network.map((d) => `net:${d}`), ...secrets.map((x) => `secret:${x.name}`)];
  const f = await s.install(source, { user: "preview", grant: ["*", ...extra] });
  const asks = [
    ...capabilities.filter((c) => f.needs.includes(c.name)).map((c) => ({ scope: c.scope, means: c.does })),
    ...before.filter((h) => f.on.includes(`before.${h.name}`)).map((h) => ({ scope: h.scope, means: h.means })),
    ...f.network.map((d) => ({ scope: `net:${d}`, means: `Send anything it can read to ${d}` })),
    ...f.secrets.map((x) => ({ scope: `secret:${x}`, means: `Use your ${x} key` })),
  ];
  await f.uninstall();
  return { name: f.name, asks };
}

/** Install the code the user saw, with the scopes they saw. It replaces their older feature of that name, and keeps its data. */
export async function install(user, { source, name, scopes }) {
  const s = await graft();
  await s.sync(user);
  const older = s.features(user).filter((f) => f.name === name);
  const { id } = await s.install(source, { user, name, grant: scopes });
  for (const f of older) await f.uninstall();
  return { id };
}
```

- **Install requests** come from agents, through step 5. Show `markdown`: it
  lists every scope and what it allows. Render it as Markdown with HTML off, or
  as plain text. Put `source` next to it, as text.
- **Pasted code:** `inspect`, show the scopes, then `install`. With a wildcard
  in `network`, a feature that names a subdomain fails to inspect with an error
  that names the `net:` scope to add.
- **Commands:** make a form from `input`, one field for each (`"string"`,
  `"number?"` and so on), or a single button when it is null. Show a string
  result as text and anything else as formatted JSON.
- **Approvals:** show `does` and all of `input`. After a yes, the call goes
  through only when the same command runs again with the same input, so offer
  to run it.
- **Secrets:** a password field. Show only whether one is stored.
- **The log:** the user's rows of `graft_audit`: when, feature, capability,
  whether it worked. Keep `error` for admins, since it can hold a stack trace.
- **It is all untrusted text.** Names, commands, `does`, results, errors and
  veto reasons come from features. Insert them as text, never as HTML, and
  don't turn them into links.
- A feature that `restore()` couldn't run isn't in `features(user)`. Its id is in
  `restore()`'s answer, and `s.uninstall(id)` removes it. That takes any user's
  id, so check whose it is first.
- When a user is deleted, uninstall their features and set their secrets to
  `null`.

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
| TypeScript, ES modules | `"moduleResolution": "bundler"` or `"nodenext"` |
| A browser page or worker | The core works, `endpoint` and `serve` don't. The Content-Security-Policy needs `'wasm-unsafe-eval'` in `script-src`. Checked in Chromium only. Use a worker: a busy feature freezes its thread |

Import `graft/` from server code only. Not tried anywhere: Bun, Deno,
Cloudflare Workers.

## 8. Change it later

Save each version's contract next to `graft.dev.js`:
`npx graft contract > contracts/1.0.0.json`. Adding things breaks nothing: raise
the minor version. Before removing one, mark it `deprecated: "Use x; this goes in
2.0"`, and the audit log shows who still uses it. Removing or narrowing something
needs a new major version: `restore()` then runs the features that still fit and
keeps the rest, not running. `npx graft migrate feature.js` writes what an agent
needs to update one.

## 9. Test it

Test what Graft can't know. This one matters most:

```js
// graft/surface.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { sampleApp } from "../app/sample.js";
import { appSurface } from "./surface.js";

test("Sam's feature can't reach Kim's bookmark", async () => {
  const app = sampleApp();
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
from each place that makes the change, that saving works when a feature throws,
and that an uninstall in one process stops the feature in the others.

## Checklist

Security first. Each line is something to check, not to assume.

- [ ] Every `run` acts as `who.user` through the app's own access checks, and a
      test proves another user's id is refused.
- [ ] No capability returns or takes credentials, or does an admin's work.
- [ ] `canGrant` is set, and refuses disabled users.
- [ ] What can't be undone, or reaches other people, is `destructive`.
- [ ] Unexpected errors reach features as "internal error" only.
- [ ] Every screen's route takes the user from the session, and answers a request
      or an approval with `{ user }`.
- [ ] Text from features is shown as text. Try a feature named `<b>x</b>`.
- [ ] `authenticate` refuses a missing, wrong, revoked or narrow key.
- [ ] Secrets are encrypted, in a table of their own.
- [ ] `npx graft try` works with the real database's settings unset.
- [ ] An installed feature still runs after a restart, in every process.
- [ ] Saving in the app works, and isn't slower, when a feature fails or hangs.
- [ ] A feature that changes what it reacts to doesn't loop.
- [ ] The audit rows are in the database, with the user and the feature.
- [ ] A fresh agent given only `npx graft guide`'s output can write a feature.

## Python

The same surface, from the module `graft`, with these differences:

- Names are in Python style: `graft.surface(can_grant=..., dev_mode=...)`,
  `await s.install(source, user=..., grant=[...])`, `s.audit_log`.
- `run(input, who)` has `who.user`. Raise `graft.CapabilityError(message)` for
  errors features may read. `input` may be a Pydantic model class.
- The files are `graft.dev.py` and `graft.serve.py`; the command is
  `python -m graft`.
- `respond = graft.endpoint(s, dev="graft.dev.py")`, then
  `await respond(method, headers, body)` gives `.status`, `.headers`, `.body`.
- The schedule starts with the first `restore()` or `install()`, inside your
  event loop.
- Node and Python processes can't share one store.
