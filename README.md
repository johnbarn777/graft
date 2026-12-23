# Graft

**Let people grow their own features on your app. Keep your roots.**

*MCP lets agents use apps. Graft lets agents extend them.*

Coding agents mean anyone can write a feature in minutes. What they can't do is
put it in *your* product. Graft is the safe place to put it: you open a few
seams, your users (and your customers' IT teams) build on them, and your
proprietary core never leaves your hands.

## For companies: open a surface

```js
import { surface } from "graft-sdk";

export const notes = surface({
  name: "Notes",
  capabilities: {
    "notes.list": {
      does: "List the user's notes.",
      scope: "notes:read",
      run: (_, { user }) => db.notesFor(user),
    },
    "ai.summarize": {
      does: "Summarize text using our own model.",
      scope: "ai",
      input: { text: "string" },
      run: ({ text }) => ourPrivateModel(text), // the model stays private
    },
  },
  events: { "note.saved": "The user saved a note. Payload: { id, title, body }" },
});
```

You expose *capabilities*, not code. Nothing has to be open-sourced.

In TypeScript, `run`'s input gets its type from `input`, so write `input` first.

Already have a schema? Pass it as `input`, and write nothing twice:

```js
"tags.add": {
  does: "Add tags to a note.",
  input: z.object({ note: z.string(), tags: z.array(z.string()).max(10) }), // zod 4.2 or later
  run: ({ note, tags }, { user }) => db.addTags(user, note, tags),
},
```

zod checks each call, and `run` gets what it returns. GRAFT.md gets the fields
from it. A plain JSON Schema works too, and so does any
[Standard Schema](https://standardschema.dev) that gives its JSON Schema.

The same import works in Node, a browser page and a web worker. In a browser, a
Content-Security-Policy needs `'wasm-unsafe-eval'` in its `script-src`, and
`serve` stays on your server.

**Deciding whether to?** [One page for maintainers](docs/FOR-MAINTAINERS.md): what
it does, a demo in a real app, and its known limits.

**Adding Graft to your app?** Give your coding agent [HOST.md](HOST.md). It
covers the whole job, in order: choosing capabilities, events, the store,
developer mode, agents, the settings page, Next.js and other bundlers, and a security
checklist. It ships in the package, at `node_modules/graft-sdk/HOST.md`.

## For users: describe it, and let your agent write it

`notes.describe()` writes **GRAFT.md**, the whole contract in one file. Give it
to Claude or any coding agent and ask for what you want. You get back one plain
JavaScript file:

```js
export const name = "TODO tagger";
export const needs = ["notes.list"];

export const commands = {
  "Show my TODOs": async () => {
    const notes = await graft.notes.list();
    return notes.filter((n) => n.body.includes("TODO"));
  },
};
```

## Install, run, react

```js
const feature = await notes.install(source, { user: "ana", grant: ["notes:read"] });

await feature.run("Show my TODOs");
await notes.emit("note.saved", note, { user: "ana" });
notes.commands("ana"); // your command palette, with each input form
notes.auditLog;        // every call: who, what, outcome
feature.giveBack({ why: "..." }); // a proposal for maintainers: code + real usage
```

## Developer mode for every app

Users and their agents build the features they need today. Maintainers don't
host, support, or answer for them. When a feature proves itself, its author
gives it back: working code plus how much it was actually used. Maintainers
integrate it, take inspiration from it, or throw it away.

Give your surface a `devMode`, a fresh copy of your app on sample data, and
every feature can be tried there before anyone installs it:

```bash
npx graft try todo-tagger.js "Show my TODOs" --emit note.saved '{"id":"n1"}'
```

Steps run in order on the same sample data. The output shows each result, the
data after the run and every call the feature made, and the exit code says
whether it all worked. Python hosts get the same with `python -m graft try`.

Agents can also reach it over MCP, with no file handed to them:

```bash
claude mcp add notes -- npx graft mcp --host /path/to/notes/graft.dev.js
```

The agent reads the guide, tries its feature on the sample data, and then
calls `request_install`. That never installs anything: it saves the code and
a request for exactly the scopes the feature uses in `graft-requests/`, and a
person approves it or deletes it.

## Let your users' agents reach the real app

Tell Graft how you sign people in, and their agents can work from anywhere:

```js
// graft.serve.js
export default surface({
  // ...your app, as above
  authenticate: (headers) => db.userForToken(headers.authorization),
});
```

```bash
npx graft serve
```

Over MCP, an agent signed in as Ana can read the guide, try a feature on
sample data, ask Ana to install it, and run what Ana has installed. It can't
install anything or say yes for Ana, and it sees nothing of anyone else's.
Ana answers in your app, on the screens below. To put it inside your own server, mount
`endpoint(surface, { dev: "graft.dev.js" })`: it takes a web `Request` (Next.js,
Hono) or Node's `(req, res)` (Express). If a key is limited, return
`{ user, scopes }`, and what its agent runs is limited too.

## The screens

You don't write any. Mount `panel` in your server and put its tag in your
settings page:

```js
import { panel } from "graft-sdk";

server.use("/graft", panel(notes, { user: (request) => request.session.userId }));
```

```html
<script type="module" src="/graft/panel.js"></script>
<graft-panel src="/graft"></graft-panel>
```

People get install requests and approvals to answer, their features, a form for
each command, installing pasted code, keys and a log. It is one plain custom
element for any framework, with no build step, in your page's font and colors.
Try it with `npm run demo:panel`.

## Several processes

If a web server and a worker share a store, give it one more method, `swap`:
save the new text only if the saved one is still what Graft read. In SQL that's
one statement. With SQLite:

```js
const store = {
  get: (key) => db.prepare("SELECT value FROM graft WHERE key = ?").get(key)?.value,
  set: (key, text) => db.prepare("INSERT INTO graft VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, text),
  delete: (key) => db.prepare("DELETE FROM graft WHERE key = ?").run(key),
  swap: (key, from, to) =>
    (from === null
      ? db.prepare("INSERT INTO graft VALUES (?, ?) ON CONFLICT (key) DO NOTHING").run(key, to)
      : db.prepare("UPDATE graft SET value = ? WHERE key = ? AND value = ?").run(to, key, from)
    ).changes === 1,
};
```

Call `await s.restore()` in each process. An install, an uninstall or an approval
in one then holds in the others, and a scheduled event fires in one of them. Call
`await s.sync(user)` before `commands(user)` or `features(user)`, which only list
what this process knows. Without `swap`, let only one process use the store.

## Safe by default

- **Sealed.** Each feature runs in its own WebAssembly sandbox. No network, no
  files, no imports. The only way out is `graft`.
- **Declared and granted.** Features list what they need; users grant scopes;
  your `canGrant` policy decides who may grant what.
- **Acting as the user.** A feature can never do more than the person who
  installed it, and only sees their events.
- **Asked first.** Features can stop or adjust an action you name before you
  do it (`before`), within the fields you allow; a broken one is skipped.
- **A person says yes.** Mark a capability `effect: "destructive"` and each
  call waits for the user's approval; the feature runs it again once they
  say yes.
- **Keys stay with you.** A user stores an API key with your app once; features
  can have it added to requests for one domain, but never read it.
- **Bounded and recorded.** CPU, time and memory limits: a run over them is
  stopped, and a feature stopped 3 times in a row stays stopped until a restart.
  Every call, install and uninstall audited, with the hash of the code.
- **No loops.** A feature isn't told of what it caused itself, so two that react
  to each other's changes come to rest.
- **Read before you install.** `await s.inspect(source)` says what code asks
  for, without running a command or saving anything.
- **Still there after a restart.** Installs are saved in your store; call
  `await s.restore()` at startup (and `await s.extensions.restore()` if you have
  extensions) and each runs again, its grants checked again.
- **Off means off.** Each run first checks the store, so a feature uninstalled in
  one of your processes stops in all of them.
- **Change your API without breaking them.** Mark something `deprecated` and
  the audit log shows who still uses it. After a breaking `version`,
  `restore()` runs the features that still fit and keeps the rest, unrun.
  Save each version's contract (`npx graft contract > contracts/1.0.0.json`),
  and `npx graft migrate feature.js` writes what an agent needs to update one.
- **Extensible the same way.** Pass `extensions: { user: "admin" }` and
  `s.extensions` is Graft's own surface: install features there that check
  every install before it happens or ship the audit log (installs, refusals
  and uninstalls included) to your log service, under the same sandbox,
  grants and audit. `npx graft guide --extensions`
  prints its GRAFT.md, and `npx graft try --extensions` tries one on your
  sample data.

## Try it

```bash
npm install
```

```bash
npm run demo
```

```bash
npm test
```

The demo installs a helpful feature and a malicious one, and shows every attack
being stopped.

**A real app:** [`examples/actual-budget`](examples/actual-budget) opens a Graft
surface on [Actual Budget](https://github.com/actualbudget/actual) using only its
official API, with no fork. An agent then built features for real requests from its
backlog, working only from GRAFT.md.

## Learn more

- [Host guide](HOST.md): opening a surface on an app, start to finish.
- [Vision](docs/VISION.md): why this should exist, who it's for, how it makes money, and the honest risks.
- [Landscape](docs/LANDSCAPE.md): how Graft fits with MCP and compares with its neighbors.
- [Adoption](docs/ADOPTION.md): who opens the first surfaces, and what has to be true first.
- [Sharing](docs/SHARING.md): passing features between users, and versioning (proposed).
- [Hosts](docs/HOSTS.md): host SDKs in Rust and other languages (proposed).
- [Architecture](docs/ARCHITECTURE.md): the three nouns and the trust model.
- [Design and build phases](docs/DESIGN.md): what's done, what's next, and why.
- [The Graft Protocol](docs/SPEC.md): the `graft/0.3` spec any host SDK implements, so features run on any Graft-compatible host.
- [Conformance suite](conformance/README.md): language-neutral cases that prove a host is Graft-compatible.
- [Python SDK](python/README.md): the same API in Python, over the same engine.

## Status

Early. Two host SDKs implement the Graft Protocol `graft/0.3` and pass the same
conformance suite: the reference Node SDK (`src/`) and a Python SDK
([`python/`](python/README.md)). Both run features in the same QuickJS
WebAssembly engine, so a feature written for one runs unchanged on the other.
Free and open source under Apache-2.0, forever.
