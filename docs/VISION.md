# Vision

> **MCP lets agents use apps. Graft lets agents extend them.**

## The thesis

Software used to be finished goods. You bought it, and you waited for the vendor
to build what you needed. Coding agents end that. When anyone can describe a
feature and get working code in minutes, the bottleneck is no longer *writing*
the feature. It's having **a safe place to put it**.

Today there are two bad options:

1. **Wait for the vendor.** Your request joins a backlog of thousands.
2. **Fork, scrape, or hack around it.** It breaks on the next update, it isn't
   supported, and security teams hate it.

Graft is the third option: the company opens **seams** in its product, and
users, power users and in-house teams grow their own features on them. The
company keeps its roots.

## Developer mode for every app

Phones have a developer mode. Browsers have devtools. Graft is that switch for
any application: flip it, and users can extend the app themselves.

```
   user + agent                    the app                     maintainers
 ┌──────────────┐   install    ┌──────────────┐   give back   ┌──────────────┐
 │ describe it, │ ───────────▶ │ runs sandbox-│ ────────────▶ │ integrate,   │
 │ agent writes │              │ ed, for them │  code + real  │ inspire, or  │
 │ the feature  │ ◀─────────── │ alone        │  usage data   │ throw away   │
 └──────────────┘  try, fix    └──────────────┘               └──────────────┘
```

1. **Users take control back.** If the app doesn't do what you need, you and
   your agent build it today, without waiting, forking, or asking permission.
2. **Maintainers carry no burden.** A grafted feature belongs to the person who
   built it. Maintainers don't host it, support it, or answer for it. The line
   is clear: maintainers support the *surface*, authors support the *feature*.
3. **Maintainers still get the feature list.** Any feature can be given back as
   a proposal: working code, the capabilities it uses, and how often it actually
   ran. That's a feature request that arrives built and proven by real use.
   Maintainers can integrate it, take inspiration from it, or throw it away.
   It's their call, and it costs them nothing until they make it.

Today feature requests are wishes that queue. With Graft they arrive as working
software with evidence attached.

## Agent-centric, always

Graft is designed for agents first, because that's how most features will be
written. Every part has to work for an agent with no help:

- **The contract explains itself.** `GRAFT.md` is the whole API in one file.
  An agent needs nothing else.
- **Errors name the fix.** "Add `notes.update` to needs" lets an agent correct
  itself in one step.
- **The loop runs without a human.** Write, try against real data, read the
  result, fix, then give back. An agent can drive every step, and a person only
  decides what to build and what to grant.
- **Safety doesn't depend on review.** People don't read code their agent
  wrote. Trust comes from the sandbox and the grants, never from someone having
  read the diff.

How Graft fits with MCP: **MCP is the way in, Graft is what stays.** An agent
reaches an app over MCP, and it can even save the code it writes on its own
side. A Graft feature is different because the *app* holds and runs it: it
works with no agent present, inside limits the company sets per feature, and
can be given back. So Graft complements MCP, and every surface should also be
reachable as an MCP server (planned). See [LANDSCAPE.md](LANDSCAPE.md).

## Expose, don't open-source

Companies hear "let users write features" and think "give away the code". They
don't have to. Graft asks a company to *expose* capabilities, not *publish*
them.

| What a company keeps private | What it exposes through Graft |
| --- | --- |
| Google's ranking algorithm | `search.query(text)` |
| Adobe's PDF engine and licensed libraries | `pdf.extractText(file)` |
| Salesforce's institutional data model | `accounts.find(filter)` |
| A proprietary ML model | `ai.summarize(text)` |

A capability is a sealed box with a slot in it. Users can put things in and
take things out. They can't see inside.

## Why companies should want this

- **Extensibility is lock-in.** Salesforce, Shopify, Figma, VS Code and
  Obsidian grew moats out of what their users built on them. Every feature a
  customer grafts on is a reason not to leave.
- **Free product research.** The features users build for themselves are the
  roadmap, already validated, already written.
- **Fewer one-off requests.** "Can you add a button that..." becomes "Here's
  the seam, go build it."
- **A new revenue line.** Enterprise customers will pay for supported,
  governed, audited extensibility.

## IT stops maintaining, starts building

The same shift applies inside companies. Today an internal cloud team
maintains infrastructure. A ServiceNow team keeps the instance running. They
are caretakers.

With Graft and coding agents they become product teams: the cloud team ships
features for *their company's* AWS console and CLI; the ServiceNow team builds
workflows no vendor would ever prioritize. The vendor's product becomes a
platform each customer shapes to fit.

## What makes Graft different

Anyone can have this idea. Platforms with plugin systems already exist, and so
do libraries and gateways that let agents write code. Our line: **open your own
app, and you don't have to trust what users or their agents write.** And it is
**easy, on both sides, by default**:

- **For companies:** one file declares the surface. No platform team, no
  plugin marketplace to build, no new security model to invent.
- **For users:** describe the feature to your coding agent. The surface
  explains itself (`GRAFT.md`), so the agent can write a working feature from
  it alone, trying and fixing as it goes.
- **For security teams:** features run in a sealed sandbox with no network,
  no file system, and no access beyond what was granted. Every call is logged.

We follow three rules, borrowed from the best of Apple:

1. **Less is more.** Three nouns: *Surface*, *Feature*, *Grant*. If a concept
   doesn't earn its place, it goes.
2. **Simple by default, deep when needed.** Ten lines to start. Policy, limits
   and audit are there when you reach for them.
3. **Meet people where they are.** Features are plain JavaScript. The contract
   is a Markdown file an agent can read. Errors say what to do next.

## Today, extensibility is a luxury

The incumbents prove people will pay to extend software. But they sell
extensibility as a premium: Salesforce's custom code needs its upper editions,
ServiceNow licenses custom apps separately, and Shopify reserves its deepest
hooks for Plus. Each needs its own language and certified specialists.

Graft's job is to make extensibility ordinary: available on every product, in
plain JavaScript, and written by an agent from one Markdown file.

## A protocol, not a product

Graft is a specification, [the Graft Protocol](SPEC.md), with reference SDKs,
the way LSP and MCP are. A protocol is what turns a tool into a category: once a surface
publishes a Graft contract, every agent and every feature can work with it.
Features are always JavaScript, whatever language the host is written in, so
the same feature runs on any Graft-compatible host, Node or Python.

## Who it's for, in order

1. **Open source, to spread the standard.** Free forever. Prove it on popular
   projects' "won't fix" backlogs: the long tail of requests maintainers
   rightly refuse to put in the core.
2. **Software companies, as the business.** Mid-market SaaS companies that get
   flooded with requests and can't afford a platform team. Graft gives them
   what Salesforce charges for, as a revenue line of their own.
3. **Teams stuck on locked platforms, through portability.** See below.

We recommend the model that grew Shopify's ecosystem to companies adopting
Graft: **extending is free, and only the deepest seams are premium.** The
`canGrant` policy is how a company draws that line.

## How it spreads

The hard part is getting the first hosts. Start with open-source apps,
including new stand-ins for paid products, whose users ask for what the paid
one does. Cut their setup with a surface generator that drafts a surface from
code or an API spec for a person to review. Details and a shortlist are in
[ADOPTION.md](ADOPTION.md). Support for more host languages is in
[HOSTS.md](HOSTS.md).

Features should also spread **between users**. A feature is one file, so it can
live in a Git repository and be installed by anyone on the same app, with their
own grants. The design is in [SHARING.md](SHARING.md).

## Business model

| Tier | For | Price |
| --- | --- | --- |
| **Open** | Open-source projects and individuals | Free, forever (Apache-2.0) |
| **Team** | Companies opening their product to their users | Per active surface |
| **Enterprise** | Companies whose customers build on them, and the IT teams doing it | Contract |

Graft itself is always free to adopt. The paid tiers add what companies need to
say yes: a hosted feature registry, review and approval workflows, SSO, audit
export, version migration tooling, and a support channel for features built by
customers.

## Opening locked platforms: portability, not reselling

The sharpest pain sits with teams on Salesforce, ServiceNow and their peers.
Their lock-in isn't really the license. It's **years of customizations written
in the vendor's language**. Switching means rewriting all of them, so nobody
switches.

**What we won't do: buy licenses on customers' behalf.** These licenses are
per-seat and non-transferable, and reselling requires the vendor's own partner
programs. Pooling or brokering seats would breach the vendor's terms. It would
also make us a reseller the vendor controls, put customer data through us, and
tie up capital in enterprise contracts. The real blocker, fear of an unknown
vendor, is better answered by design:

- **Runs in the customer's environment.** Graft is open source and
  self-hosted, so there's nothing new to trust with data.
- **Uses only access they already pay for**, through the vendor's supported
  APIs.

**What we will do: standard surfaces with adapters.** Define a neutral surface
for a category (a CRM surface: `accounts.find`, `contacts.update`, ...) with
adapters for Salesforce, HubSpot and open-source alternatives. A feature written
against the standard surface runs on any of them. Once customizations are
portable, switching costs collapse, and competition returns to the market.
Terraform did this for clouds and SQL did it for databases.

**We also won't ship a reverse-engineering module.** Vendor terms can forbid
it (Salesforce's do), official APIs make it unnecessary, and it would cost us
the trust of the companies we ask to open up. The reasons are in
[ADOPTION.md](ADOPTION.md).

The hard parts, stated plainly: standard surfaces tend toward the lowest common
denominator, so they need escape hatches for vendor-specific depth. And vendors
can restrict or reprice their APIs. This path comes after the protocol is
proven.

## The honest risks

Writing these down so we design against them, not around them.

- **"Ease of use" alone is not a moat.** Stripe proved developer experience can
  win a market, but only paired with trust. Our durable moat has to be the
  contract standard and the network of surfaces and features built on it.
- **Breaking changes.** When a host changes, features break. Surfaces are
  versioned, and deprecations are announced through the contract so agents can
  migrate features automatically. This must be solved early.
- **Support burden.** Companies fear owning bugs in code they didn't write.
  The answer is a clear line: the company supports the *surface*, the author
  supports the *feature*. Enterprise tiers move that line, for a price.
- **Platforms build it themselves.** Notion already hosts custom code, and
  Cloudflare sells the sandbox. Our answer has to be an open contract that
  works on any app, with grants and give-back. A sandbox alone is not a moat.
- **Shipping basics.** Nothing is published, installed features don't survive a
  restart, and there is no approval of single actions yet.
- **Incumbents profit from the gate.** Platforms that sell extensibility as a
  premium are the least likely to adopt Graft, since it cuts into that revenue.
  We don't sell to them first. We make their customers' work portable.
- **Surface design is the real work.** Graft makes the plumbing trivial, but a
  badly chosen surface makes every feature on it bad. Helping companies design
  surfaces (templates, an agent that proposes one from a codebase) may matter
  more than the runtime.
- **Security is the first question every buyer asks.** One sandbox escape ends
  the company. The sandbox is non-negotiable and gets the most scrutiny.
