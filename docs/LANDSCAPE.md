# Landscape: MCP and the neighbors

Researched on 2026-12-09 from public docs, blog posts and a few source files.
None of these products was run. They move fast, so check again before relying
on a detail.

## MCP is the way in, Graft is what stays

MCP lets an agent use an app. An agent with MCP and a code sandbox can also
[save the code it writes as a skill](https://www.anthropic.com/engineering/code-execution-with-mcp),
so "agents can build features" does not set Graft apart. What does is where the
feature lives and who controls it:

| | MCP plus agent-side code | Graft |
| --- | --- | --- |
| Where the code runs | Usually with the user or their agent | Inside the host app |
| What the company can limit | Calls made with the user's access | Each feature's own needs and grants |
| App events | The [Events extension](https://modelcontextprotocol.io/extensions/events/overview) notifies a client, which decides what to do | The handler runs in the app |
| The app's own commands | Not by itself | The host lists them with `commands(user)` |
| Back to maintainers | Nothing built in | `giveBack()` |

So Graft complements MCP: **every surface should also be an MCP server.**

### The MCP door (proposed, not built)

- Plain tools only for the basics: read the guide, try, request install, run,
  read logs, give back. The newer extensions have patchy or unclear client
  support.
- A person approves grants, never the agent.
  [URL elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)
  can send them to the app's own page. Where a client lacks it, return a plain
  approval link.
- The user is whoever MCP authenticated, never a tool argument.
- "Try" runs on sample data, never on the user's real data.
- GRAFT.md can also be shipped as an MCP skill, so agents find it themselves.

## Neighbors

| | What it is | Where it overlaps | What Graft has that it doesn't |
| --- | --- | --- | --- |
| [Cloudflare Code Mode](https://blog.cloudflare.com/code-mode-mcp/) | Agents write code against a typed API; each snippet runs once | Sandboxed agent code | Code that stays, with grants and give-back |
| [Notion Workers](https://www.notion.com/help/run-custom-code-with-workers) (beta) | One TypeScript file hosted by Notion, with schedules and webhooks | The closest shipped thing to a feature | Works on any app; no give-back path found |
| [Corsair](https://github.com/corsairdev/corsair) | An embeddable library connecting your users to their other apps | Embedded in SaaS; agent-written workflows | Opens your own app; per-feature grants |
| [Executor](https://github.com/RhysSullivan/executor) (beta) | A tool gateway where agents deploy small apps | A user can build on your API without you | The company keeps control |

### Cloudflare

Cloudflare also offers
[a sandbox for agents writing code for every end user](https://blog.cloudflare.com/dynamic-workers/).
The sandbox alone is therefore not a moat. The contract, the grants and
give-back have to be.

### Notion

Narrower than it first looks: workspace owners control who can create Workers,
deploying needs the command line, and it requires a Business or Enterprise
plan. That supports VISION's point that extensibility is sold as a premium.

### Corsair: partly a competitor, and the one to watch

- No documented way to expose your own app without adding a plugin inside
  Corsair's repository. That could change.
- [`run_script`](https://raw.githubusercontent.com/corsairdev/corsair/main/packages/mcp/src/core/tools.ts)
  runs agent code with `new Function` and no isolation, and Corsair's security
  page says it is not a sandbox.
- [Workflows](https://docs.corsair.dev/workflows/execution.md) (beta) are
  isolated, with a time limit and no memory limit that we saw. They are written
  in Corsair's hosted service.
- Stronger than Graft: permission modes with human approval of single actions,
  encrypted credentials, many connectors, published and widely starred.

### Executor: more of a substitute

- No documented way to embed it in a product.
- Stronger than Graft: features with a UI and a database, immutable versions
  with rollback, secrets that app code can use but not read.
- [Approval rules are written in the app's own code](https://executor.sh/docs/concepts/tools-and-approvals),
  and its docs say to install only apps you trust.

## Where we stand

**The line:** open your own app, and you don't have to trust what users or
their agents write.

**Behind on:** publishing (nothing is on npm or PyPI), storing installed
features across restarts, approval of single actions, versions, secrets, UI.

## What to learn

| From | Idea | Notes for Graft |
| --- | --- | --- |
| Corsair | Mark capabilities read, write or destructive, and let the host require a yes | A property of a capability, not a fourth noun. A run can't wait for the answer: a timeout stops the feature until reinstall (SPEC 4.6). Fail the call with "waiting for approval" and let it be retried |
| Executor | Versions and rollback | Agents will break working features |
| Executor | Secrets the feature never sees | Matches "host-held secrets" in SPEC's open questions |
| Corsair | A generator for new plugins | Ours drafts a whole surface: see [ADOPTION.md](ADOPTION.md) |
| Code Mode | Run once, keep it if it works | The same path as try, then install |
| Notion | A command line agents can drive, and cautious defaults | `graft try` is planned in DESIGN.md. `canGrant` allows everything by default; revisit |

**Not worth chasing:** connector catalogs, hosted-only authoring, full app UIs
inside features.

Corsair is Apache-2.0 and Executor is MIT (root licenses only were checked).
Copying code means keeping their notices.
