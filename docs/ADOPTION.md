# Adoption: who opens the first surfaces

Written 2026-12-09. [DESIGN.md](DESIGN.md) is the build plan. Anything here that
changes it is a proposal until it is listed there.

## The bottleneck is the host

Writing a feature is easy for an agent: it is plain JavaScript, and GRAFT.md is
the whole API. The work is on the host's side: embedding the library, designing
the surface, and building the install, grant and command screens.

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
- Nested input shapes become `object` today, so say so in the capability's
  description.

First test: generate a surface for Actual Budget and compare it with the one
written by hand (`examples/actual-budget/surface.js`).

## Shortlist

Checked 2026-12-09. "No extension system" means none was found in the README
and an issue search, not that none exists.

| App | License | Extensions today | Sign of demand | Verdict |
| --- | --- | --- | --- | --- |
| [Actual Budget](https://github.com/actualbudget/actual) (budgeting) | MIT | A plugin loader is [in review](https://github.com/actualbudget/actual/pull/8546) and does not run code yet | [Frontend plugins request](https://github.com/actualbudget/actual/issues/5950), open, 13 reactions | **First.** Proof of concept already works |
| [Ghostfolio](https://github.com/ghostfolio/ghostfolio) (wealth tracking) | AGPL-3.0 | None found; has a public API | A [plugin request for broker imports](https://github.com/ghostfolio/ghostfolio/issues/6712) was closed as completed | Second |
| [Linkwarden](https://github.com/linkwarden/linkwarden) (bookmarks) | AGPL-3.0 | None found; has API keys | [Add-on system request](https://github.com/linkwarden/linkwarden/issues/1746), open, 1 reaction | Third |
| [Karakeep](https://github.com/karakeep-app/karakeep) (read it later) | AGPL-3.0 | A rule engine, no user code; has a REST API | None found | Backup |

All four run a Node or Next.js server. Only Actual shows clear demand, so treat
the others as experiments.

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
| Inspect a feature before granting | Needed to [share features](SHARING.md) safely | New; sharing itself fits phase 11 |
| Versions: record, update, roll back | Shared features change under people | New; [scoped in SHARING.md](SHARING.md#versions-to-scope-later) |
| Approval of single writes | Done: `effect: "destructive"` calls wait for the user's yes | Phase 6 |
| MCP server for a surface | Agents reach a surface without being handed a file | Done: `graft mcp` on sample data, `graft serve` on the real app |

Then talk to Actual's maintainers, offering Graft as a complement to their
plugin work. That conversation will teach more than further research. It is
outward-facing, so only the owner starts it.
