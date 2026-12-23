# Adoption: who opens the first surfaces

Written 2026-12-09. [DESIGN.md](DESIGN.md) is the build plan. Anything here that
changes it is a proposal until it is listed there.

## The bottleneck is the host

Writing a feature is easy for an agent: it is plain JavaScript, and GRAFT.md is
the whole API. The work is on the host's side: embedding the library, designing
the surface, and building the install, grant and command screens.

## What adopting Graft takes today

Read on 2026-12-21 from each app's source, at the commits below. Karakeep has
since been opened and run ([results](../examples/karakeep/README.md)), and its
column corrected. **The others weren't wired in or run**: where Graft plugs in
is traced, and the effort is a judgment. Line counts are of comparable code
already in each app.

| | Actual (`5e4727c`) | Karakeep (`9283ea4`) | Ghostfolio (`f954fab`) | Linkwarden (`9c83eff`) |
| --- | --- | --- | --- | --- |
| Where the core runs | The browser, in a worker; also Electron and Node | A web process and a workers process | One Node process (NestJS) | A web process and a worker process |
| Ready-made list of operations | Yes: about 79 `api/*` handlers | **Best:** 19 tRPC routers, about 149 procedures, with zod inputs | Services that take a `userId`; 9 MCP tools, already described | About 48 controller files taking a `userId`, returning `{ response, status }` |
| Scopes to reuse | None | **Yes:** API keys already have `tags:read`-style scopes | About 70 permissions | None |
| Acting as a user | One person per budget | **Nearly ready:** the workers already build a caller for any user, but it holds every scope, so the surface has to narrow it | `userId` argument | `userId` argument, a number |
| Events | None ready; one function to add them to | **Partly:** bookmark events go through the webhooks, list events through the rule engine. Highlights, tag changes and rule actions needed a line each | `portfolio.changed`, which says only whose | None |
| Before hook | **One place** covers bank sync and file import: `reconcileTransactions` | Done for new bookmarks | Not traced | Not traced |
| Where commands show | Command bar with sections | Search box and settings pages | None | None |
| Main blocker | Installs that follow the budget between devices (Graft in a browser: done) | None found (looping features: fixed) | Little demand | No events (two processes: done) |
| **Effort, relative** | Medium | **Measured:** 18 minutes for an agent, 1,200 lines of surface and plumbing, 123 of screens with `<graft-panel>` (642 without) | Low to medium | Medium to high |

**The surface isn't the big cost. The screens are.** Every host has to build
screens for install requests, grants, commands, approvals and the log, and
Graft gave it none until phase 10d's `<graft-panel>`. Comparable settings screens already in these apps are
667 lines (Karakeep's webhooks), 455 (Actual's theme installer) and 319 at
least (Ghostfolio's access page). Actual's whole surface in our example is
323 lines.

### What stands in the way, in Graft

Each was checked against commit b43a1f3 unless it says otherwise.

| Gap | Who it stops | What we saw |
| --- | --- | --- |
| ~~Two processes on one store aren't safe~~ **Fixed 2026-12-22** (phase 10b): the store needs one more method, `swap` | Karakeep, Linkwarden, anyone running replicas | Before: a feature installed in one process is missing in the other. One uninstalled in one **keeps running in the other**. Of two simultaneous installs, one was lost without an error. A daily handler wrote twice |
| ~~No TypeScript types~~ **Fixed 2026-12-22** (phase 10b) | All four are TypeScript | Before: `import` failed under `strict` (TS7016), as Karakeep and Linkwarden are set, and the others got no help from the editor |
| ~~No screens~~ **Fixed 2026-12-22** (phase 10d): `panel()` and `<graft-panel>` | All four | A host now writes one mount and one tag. Not yet tried in any of the four apps |
| ~~Input shapes are written twice~~ **Fixed 2026-12-22** (phase 10b): `input` takes a zod schema or JSON Schema | Karakeep, Ghostfolio, Linkwarden | All three have zod 4 schemas, and Graft took only its own flat shapes. Karakeep's schemas for creating and updating a bookmark now open as they are. The one for listing them doesn't: its `cursor.createdAt` is a bare `z.date()`, which JSON can't carry, and the error says to use `z.coerce.date()` |
| ~~No host guide~~ **Fixed 2026-12-22** (phase 10b): [HOST.md](../HOST.md), in the package | All four | Before: feature authors got GRAFT.md, and hosts a README. A fresh agent opened Karakeep with it (phase 10c) |
| **Not proven in Actual's own worker** | Actual | Graft's core now runs in a browser worker (phase 10a), but not yet inside Actual. Actual's content policy already allows WebAssembly (`'unsafe-eval'`) |
| **One person, several devices** | Actual | Each device is a host. Installs would need to travel with the budget, and a scheduled event would fire on each device |

Runtime cost isn't in the way: 100 installed features took 0.2 s to load and
about 60 MB, on one Mac.

### What this says about order

- **Karakeep was the right second host,** ahead of Ghostfolio, and its most-wanted requests look like features: reminders
  ([#705](https://github.com/karakeep-app/karakeep/issues/705), 18 votes,
  approved but unbuilt) and archive.org as a middle-man
  ([#1652](https://github.com/karakeep-app/karakeep/issues/1652), 17).
- **Actual is still the best first conversation.** Its maintainers want
  plugins, and it is redesigning them now (below).
- **Ghostfolio is easy to connect, but nobody is asking.** Its one plugin
  request has no votes and is closed.

### How these projects take contributions

- **Karakeep** closes feature pull requests nobody asked for, and blocks
  accounts that use autonomous agents to answer issues. The way in is an
  issue written by a person, linking to a working demo.
- **Actual** accepts AI-written code but wants a person in every
  conversation, and a summary written by a person.

So an agent can build the demo. The owner has to do the talking.

### Actual's plugin work, December 2026

The loader pull request
([#8546](https://github.com/actualbudget/actual/pull/8546)) was closed as stale
on 2026-12-19. A maintainer said there that they will take it over, "early Jan I
think", modeled on Obsidian: a `main.js`, a manifest and a stylesheet, with no
shared components. They will share a design first. Graft could be the sandbox
under it, or a second kind of plugin for code nobody has reviewed. Neither has
been suggested to them.

## Start with open-source apps

Open-source stand-ins for paid products get a steady stream of "the paid one
does X" requests. With Graft, users build X themselves, and maintainers see
which features get real use before taking any into the core.

This is not limited to old projects. In October 2026 a developer published
[open-source clones of Adobe's apps built with an AI agent](https://www.declic.media/en/news/artcraft-adobe-clean-room/),
early alpha and, reportedly, in Rust. Builders like that are future hosts. (We
have only press accounts; we did not read the project.)

Graft suits automation and workflows better than image or video processing,
because data crosses the sandbox as JSON under tight time and memory limits.

## No reverse-engineering module

We considered shipping one (for example on top of
[REA](https://github.com/morluto/rea)) so users could build on closed SaaS. We
won't.

- **Terms.** Salesforce's
  [Main Services Agreement](https://www.salesforce.com/en-us/wp-content/uploads/sites/4/documents/legal/salesforce_MSA.pdf)
  (October 2026, section 3.4) bars customers from reverse engineering the
  service, or accessing it to copy its features, except where law permits. Users
  would be risking their accounts. ServiceNow's terms were not read.
- **Little to gain.** Analysis tools see files and browser traffic, not a
  vendor's server code, and both vendors publish official APIs.
- **Trust.** We ask companies to open their apps to us. Shipping a way to pick
  apps apart works against that.
- REA already exists for people doing authorized work, such as recovering their
  own software whose source is lost.

This is not legal advice. Get a lawyer's view before building anything that
helps users leave a vendor.

## Instead: a surface generator (proposed)

Surface design is the real work (VISION.md), so draft it for the host.

1. Point it at a codebase, an OpenAPI file or an MCP server you are allowed to
   use.
2. It drafts capabilities, scopes and events, and marks which ones write.
3. A person reviews the draft.
4. GRAFT.md comes out, and users start building.

Rules for the generator:

- Nothing is exposed until a person has reviewed it.
- Scopes and write marks are guesses. Don't trust a source's own "read only"
  hints.
- The draft `canGrant` denies writes until the host says otherwise.
- Keep a source's own schema as the capability's `input`, nested fields
  included.

First test: generate a surface for Actual Budget and compare it with the one
written by hand (`examples/actual-budget/surface.js`).

## Shortlist

Checked 2026-12-09. "No extension system" means none was found in the README
and an issue search, not that none exists.

| App | License | Extensions today | Sign of demand | Verdict |
| --- | --- | --- | --- | --- |
| [Actual Budget](https://github.com/actualbudget/actual) (budgeting) | MIT | None yet. The first plugin loader was [closed as stale](https://github.com/actualbudget/actual/pull/8546) on 2026-12-19; a redesign is planned for January | [Frontend plugins request](https://github.com/actualbudget/actual/issues/5950), open, 13 reactions | **First.** Proof of concept already works |
| [Ghostfolio](https://github.com/ghostfolio/ghostfolio) (wealth tracking) | AGPL-3.0 | None found; has a public API | A [plugin request for broker imports](https://github.com/ghostfolio/ghostfolio/issues/6712) was closed, with no votes | Third (was second) |
| [Linkwarden](https://github.com/linkwarden/linkwarden) (bookmarks) | AGPL-3.0 | None found; has API keys | [Add-on system request](https://github.com/linkwarden/linkwarden/issues/1746), open, 1 reaction | Fourth (was third) |
| [Karakeep](https://github.com/karakeep-app/karakeep) (read it later) | AGPL-3.0 | A rule engine, no user code; has a REST API | No plugin request with many votes, but popular requests that look like features | **Second** (was backup; see above) |

All four run a Node or Next.js server. Only Actual shows clear demand for
plugins, so treat the others as experiments.

Not now:

- **Twenty** (CRM) already runs user code through
  [its own apps](https://docs.twenty.com/developers/extend/apps/getting-started).
- **Documenso** has paused outside pull requests.
- **Immich** is very large and has its own workflow feature.
- **Outline** is source-available (BSL), not open source.
- **Formbricks** has a non-open enterprise folder, and no demand was seen.

## What has to be true first

| Need | Why | Where it fits in DESIGN.md |
| --- | --- | --- |
| Publish `graft-sdk` | Nobody can try it | Owner's decision (section 7) |
| Installed features survive a restart | Done: saved in the host's store, `restore()` at startup | Phase 6 |
| `graft try` on sample data | A trial must never change real data | Phase 7 |
| Surface generator | Cuts host setup | New |
| Inspect a feature before granting | Needed to [share features](SHARING.md) safely | New; sharing itself fits phase 12 |
| Versions: record, update, roll back | Shared features change under people | New; [scoped in SHARING.md](SHARING.md#versions-to-scope-later) |
| Approval of single writes | Done: `effect: "destructive"` calls wait for the user's yes | Phase 6 |
| MCP server for a surface | Agents reach a surface without being handed a file | Done: `graft mcp` on sample data, `graft serve` on the real app |
| Types, a shared store, screens, a host guide | Found by reading four apps (above) | Phase 10 |

Then talk to Actual's maintainers, offering Graft as a complement to their
plugin work. That conversation will teach more than further research. It is
outward-facing, so only the owner starts it.
