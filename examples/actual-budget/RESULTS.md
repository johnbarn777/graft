# Proof of concept: Graft on Actual Budget

**The question:** can a company open a small surface on a real app, and can an
agent then build real, requested features from the contract alone, with no
changes to the app?

**The answer, on this test:** yes, with gaps the protocol now knows it must fill.

## Setup

- **App:** [Actual Budget](https://github.com/actualbudget/actual) 26.12.0, run
  headless through its official API package. There's no fork and no change to
  Actual.
- **Surface:** [`surface.js`](surface.js), 189 lines. It covers 11 capabilities
  over accounts, categories, payees, transactions and the budget, plus one event
  (`transactions.imported`).
- **Requests:** six real feature requests from Actual's tracker, each closed by
  their bot into a vote-ranked backlog. None had a merged implementation at the
  time of this test (#8768 partly overlaps the merged #8710).
- **Builder:** a fresh agent, given only [GRAFT.md](GRAFT.md), the dev-mode
  runner [`try.js`](try.js), and the issue texts. It was not allowed to read the
  surface, the sample data, or Graft's source.
- **Verification:** [`verify.js`](verify.js) reruns every feature on fresh data
  and checks the outcome by reading the budget directly, not through the
  feature's own output.

## Results

| Request | Feature | Dev-mode runs | Worked on first run | Verified outcome | As the request asked? |
| --- | --- | --- | --- | --- | --- |
| [#9362](https://github.com/actualbudget/actual/issues/9362) Defer a prepaid expense | [9362-defer-prepaid.js](features/9362-defer-prepaid.js) | 4 | no | $1,200 insurance shows as $100/month, Oct 2026 – Sep 2027; the real payment is untouched; rerun refused | Core problem solved. Needs a holding account the user creates, and uses offsetting entries instead of a real transfer. |
| [#8567](https://github.com/actualbudget/actual/issues/8567) Loan interest from balance | [8567-loan-reconcile.js](features/8567-loan-reconcile.js) | 3 | partly (date off by one) | One $305.70 interest charge; loan matches lender; rerun adds nothing | Manual only. Automatic on sync needs the bank-reported balance. |
| [#8768](https://github.com/actualbudget/actual/issues/8768) Learn payees from bank text | [8768-payee-learning.js](features/8768-payee-learning.js) | 3 | yes | New variants ("STARBUCKS 09876") land on existing payees; no duplicates left | Yes, cleaning up after import rather than before. |
| [#7001](https://github.com/actualbudget/actual/issues/7001) Category suggestions | [7001-category-suggestions.js](features/7001-category-suggestions.js) | 3 | yes | Suggests from history; nothing changes until accepted; no guess without history | Core logic, no UI. Suggestions come back as a list, not inline. |
| [#6714](https://github.com/actualbudget/actual/issues/6714) Asset depreciation | [6714-asset-depreciation.js](features/6714-asset-depreciation.js) | 3 | yes | 12 × $250 straight-line, $30,000 → $27,000; rerun posts nothing; true-up works | Yes, except monthly automation, since there are no timers. |
| [#5651](https://github.com/actualbudget/actual/issues/5651) Merge pre-tip and tipped charges | [5651-tip-merge.js](features/5651-tip-merge.js) | 5 | dry run yes, merge no | Pending $42.00 and posted $50.40 become one $50.40 on sync | Yes. |

**Totals:** 6 of 6 solve the core problem, and 7 of 7 independent checks pass,
including two features handling the same bank sync. 3 of 6 match the request as
written. 21 dev-mode runs in all, 3 of 6 right on the first run. 597 lines of
feature code. Zero changes to Actual.

A sample give-back proposal, the artifact a maintainer would receive, is in
[proposals/9362-defer-prepaid.md](proposals/9362-defer-prepaid.md).

## What the agent taught us about the contract

The friction report was the most valuable output. Under the agent-first
principle, friction is a bug in the contract.

**Fixed in surface 0.1.1** (backward compatible; all features still pass):

- `transactions.merge` didn't say both amounts must match, and its error didn't
  name the fix. Both now do.
- A category couldn't be cleared. Added `clearCategory`.
- `accounts.list` balance excludes future-dated entries. Now documented. The
  verification script hit this too: two of its own checks were wrong for this
  reason.
- There was no notion of "today", and `toISOString()` is UTC, which dated one
  charge a day in the future. Added `app.today`.
- Transfers couldn't be identified. Added `transferAccountId`.
- `payeeName` reuse on add is now documented.
- The runner's flag parsing and its GRAFT.md rewrites on every run are fixed.

**Fixed in the Graft Protocol:** handlers for one event now run one at a time
in install order, instead of concurrently.

**Moved to the protocol's 0.2 open questions:**

- a granted network capability;
- scheduled events;
- per-feature storage (the depreciation feature hid its settings in transaction
  notes);
- command input shapes;
- "before" hooks;
- UI slots.

**Specific to Actual's surface** (more capabilities needed): create account,
transfers, delete or undo, split transactions, bank-reported balances, and
rules.

## Follow-up: Graft Protocol 0.2

The friction above led to built-in storage, time, network access and scheduled
events. To check they fix what they were meant to, a fresh agent rebuilt
#6714 from the 0.2 GRAFT.md alone:
[6714-asset-depreciation-v2.js](features/6714-asset-depreciation-v2.js).

- **Set up once, runs monthly.** Settings live in `graft.storage`, not in
  transaction notes, and an `every.month` handler posts the month that just
  ended. Independently verified: three monthly events take the car from
  $30,000 to $29,250, a repeated event posts nothing, and missed months catch up.
- **About 9 dev-mode runs.** The first run posted correctly but reported the
  wrong value, because Actual's balance ignores the simulated clock.
- **New friction, now fixed:**
  - Actual's `app.today` now follows the same clock as `graft.time.now`.
  - Scheduled events document when they fire, their payload, and that delivery
    is at most once.
  - Payloads carry `previous`, so features can see what they missed.
  - Dev mode gained `--after` to inspect state once time has passed.
- **Still open:** Actual computes balances from its own real clock, so in dev
  mode simulated time doesn't move Actual's "today". Features should sum
  transactions to get a value on a given day.

A security review of 0.2 found no network allowlist bypass. Its six fixes (byte
quota, request concurrency caps, schedule state that survives restarts, an
unambiguous storage namespace, leak fixes, audit destinations) each have a
regression test.

## Caveats

- **We wrote the sample data** to recreate each request's situation. The agent
  never saw it, but the test is still kinder than real-world data.
- **The agent was a strong model.** Results with other agents may vary.
- **This is headless, not in-app.** A real integration would derive events from
  Actual's sync layer and needs UI slots for requests like #7001.
- **"Closed" doesn't mean rejected.** Actual's bot moves every request to a
  vote-ranked backlog. These are *unbuilt* requests, not refused ones.
- **Nothing has been sent to Actual's maintainers.** They have their own plugin
  effort in progress ([#8546](https://github.com/actualbudget/actual/pull/8546)).
  Graft should be offered as complementary to it: a sandboxed runtime for agent-
  and AI-written plugins, which they've said belong outside the core.

## Reproduce

```bash
npm install
```

```bash
node verify.js
```
