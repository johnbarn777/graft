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
  runner `try.js` (since replaced by `graft try`), and the issue texts. It was not allowed to read the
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

## Follow-up: Graft Protocol 0.3

0.3 added command input shapes, host-held secrets, before hooks and per-user
time zones. To check each one fixes what it was meant to, three fresh agents
each built one feature from the 0.3 GRAFT.md, the runner and the request
text alone, with the same rules as before. Actual's surface gained ntfy.sh
network access, an `ntfy` secret, and a time zone for the sample user before
they started. The agents ran in parallel and didn't see each other's work.

| Request | Tests | Feature | Dev-mode runs | Verified outcome | As the request asked? |
| --- | --- | --- | --- | --- | --- |
| [#9362](https://github.com/actualbudget/actual/issues/9362) Defer a prepaid expense, v2 | Command inputs | [9362-defer-prepaid-v2.js](features/9362-defer-prepaid-v2.js) | 15 (10 of the feature itself) | A mistyped `months` is refused before the feature runs; 12 × $100 of Insurance, Oct 2026 – Sep 2027; Checking untouched; rerun adds nothing; undo restores every month | Partly. Adds preview, undo and a list. Still offsetting entries, not a real transfer: the surface can't create accounts, transfers or deletions. |
| [#8768](https://github.com/actualbudget/actual/issues/8768) Learn payees, v2 | Before hooks | [8768-payee-learning-v2.js](features/8768-payee-learning-v2.js) | 12 | 4 bank imports filed under existing payees **before** import: not one payee created (v1 created them, then merged them away); a stored regex mapping wins on the next sync | Yes, now before import as asked; adds user mappings and regex. No "create a rule?" prompt: no UI or rules capability. |
| [#9400](https://github.com/actualbudget/actual/issues/9400) Tell me when something needs attention | Secrets, time zones | [9400-attention-push.js](features/9400-attention-push.js) | 16 | One digest through ntfy at 09:00 in the user's zone (Pacific/Pago_Pago), with the token added by Actual and never seen by the feature or the audit log; no repeat later that day or the next | Partly. Push, per-type toggles, a badge count as a command, new-import alerts. No real icon badge, settings page, schedules or deep links: features can't touch the UI, and the surface has no schedules. |

**Totals:** 3 of 3 solve the core problem, and 4 new independent checks pass
(12 of 12 in all). 43 dev-mode runs; the first run of each feature worked for
#8768 and #9362, not for #9400 (the default grant has no network). Zero changes
to Actual.

**What the agents found, and what was done:**

- **A wrong line in Graft's own GRAFT.md.** `time.now` said "the current time
  in the user's time zone", but `at` is UTC and there was no hour. A handler
  outside `every.hour` couldn't tell the user's hour; the #9400 agent worked
  out the UTC offset from hourly ticks. Fixed in both SDKs: `time.now` returns
  `hour`, and says `at` is UTC.
- **A side door in Actual's surface.** `transactions.update` with a transfer
  payee's id silently made a linked transfer, creating a transaction in a
  second account. It's nothing the user couldn't do in Actual, but nothing in
  the contract said so. Now refused, with an error saying the surface can't
  make transfers. `transactions.add` says an account's name makes an ordinary
  payee.
- **Before-hook text that invited a mistake.** "Leave out a transaction to
  skip it" made it easy to drop transactions while renaming one. GRAFT.md now
  says a changed value replaces the old one whole, so return the full list;
  Actual's text says which fields may change, that `imported_id` is how
  transactions are matched, and how `payee_name` is matched.
- **Unstated limits and built-ins.** GRAFT.md now states the time, memory and
  call limits (also in the contract as `limits`), that there's no `Intl`, that
  a before hook needs no `needs` entry, and that a missing secret makes
  `net.fetch` throw.
- **Dev mode.** The simulated ntfy refused anonymous posts, which ntfy.sh
  accepts, and `try.js` listed refused notifications as sent and exited 0
  after failed scheduled runs. All fixed. `try.js` also gained `--sync-after`
  (run a command, then sync: the only way to see a stored mapping act),
  `--tick day`T`hour`, input for `--after`, a diff of what before hooks
  changed, and a header that says ids change between runs and how to grant
  network and secrets.
- **Still open:**
  - Several steps in one dev-mode run (defer, rerun, undo) still needs a
    scratch harness, and `try.js` doesn't show balances afterwards. Both are
    phase 7 inputs.
  - A secret can't be optional: a feature that could post to a public ntfy
    topic must still be granted the key. Now an open question in SPEC.md.
  - #9362 v2, re-run by payee alone, asks which payment is meant, because
    its own monthly entries carry the same payee. Nothing is doubled.
  - Actual's surface has no accounts, transfers, deletions, schedules or
    rules, and the 9400 feature still carries its UTC-offset workaround,
    which is no longer needed.
- **Time zones and Actual's clock.** Actual leaves future-dated entries out
  of its balances, judged by the server's clock. A user ahead of the server
  would see that day's entries missing. The sample user is in UTC−11 for that
  reason; Actual would have to compute "today" per user to fix it.

## Follow-up: approval for destructive calls

Actual's surface now marks its reads `effect: "read"` and its two merges
(`payees.merge`, `transactions.merge`) `"destructive"`, so each merge waits for
the user's yes. GRAFT.md says so, and `try.js --approve` plays the user. What
`verify.js` checks now:

- **#5651, tip merge:** nothing merges on sync. After a yes, the feature's own
  command, run again, makes the same call and merges. Two merges, two yeses.
- **#8768 v1, payee learning:** its merge happens only in an event handler, and
  the host doesn't run handlers again, so a yes is never used: the variant
  payees stay. v2 (before hooks) creates no payees, so it needs no merge. A
  feature that does destructive work on an event should also have a command
  that does it (SPEC 6, Approval).
- **Both on one sync:** each asks for its own merge, apart.

Those features were written before approval existed. To check that GRAFT.md's
approval text is enough on its own, a fresh agent rebuilt #5651 with the same
rules as before: GRAFT.md, the runner and the request text, nothing else.

| Request | Feature | Dev-mode runs | Verified outcome | As the request asked? |
| --- | --- | --- | --- | --- |
| [#5651](https://github.com/actualbudget/actual/issues/5651) Merge pre-tip and tipped charges, v2 | [5651-tip-merge-v2.js](features/5651-tip-merge-v2.js) | 10 (7 of the feature itself; its first real run worked) | The sync asks for the yes at once and changes nothing. After 2 yeses, "Merge tipped charges" merges Blue Door ($42.00 + tip = $50.40) and PHO HOA, keeping the pending charge's category and notes. A rerun merges nothing. After two noes nothing changes and neither pair is offered again | Matched and categorized, yes. Automatically, no: each merge needs the user's yes, so the user approves and runs one command. |

Two new independent checks pass, and one more after the fixes below (15 of
15 in all).

**What the agent did with approval that v1 couldn't.** Its event handler
attempts the merge during the sync. That files the approval request right
away, while the user is looking. The yes is then used by the command, which
makes exactly the same call. v1's handler-only merge never used its yes. The
agent found this by trial, not from GRAFT.md.

**What it found (friction):**

- **The waiting error names the user by id.** "it needs me's yes each time"
  (Actual's sample user is `me`). With real ids it would read "u_123's yes".
  The error also doesn't say which input is waiting, so a command that
  merges several pairs can't tell the user which one.
- **A two-step write is left half done.** `transactions.merge` needs equal
  amounts, so GRAFT.md says to set the pending one's amount first. A merge
  that waits leaves the changed amount behind. The agent caught the error,
  put the amount back and rethrew it. GRAFT.md says "Don't catch that
  error", and doesn't say that rethrowing keeps the request. It does.
- **A no is only known by its wording.** GRAFT.md says the call "throws an
  error saying so", with no wording to match. `try.js` can say yes but not no.
  The agent's check for a no matched the real text without having seen it.
- **Approval from an event handler isn't in GRAFT.md.** Only the `try.js`
  header says a handler isn't run again. GRAFT.md doesn't say a handler may
  ask, that a command can use that yes, or whether a user ever sees a
  handler's return value. After a `--sync` with no command, `try.js` still
  says to add `--approve` to run "the command" again.
- **What a merge keeps is unstated.** "Actual keeps the better-sourced one"
  doesn't say which one, which date survives, or that category and notes
  carry over (they do).
- **Smaller points.** GRAFT.md doesn't say that pending charges are
  `cleared: false`. `--after` output says "(after time passed)" without
  `--tick`.

**What was done:**

- **Graft, both SDKs.** Approval errors say "the user", not the user's id.
  They still don't repeat the input, which stays out of the audit log; the
  host shows it with the approval. GRAFT.md now gives the exact words to
  match ("waiting for approval", "said no"). It says that a feature catching
  the error to undo a step should throw it again, and that a handler's call
  asks too but only a command uses the yes. SPEC section 6 says the same. A
  new conformance case catches a broken SDK that names the user or repeats
  the input.
- **Actual's surface.** `transactions.merge` takes `amount`, the amount to
  keep, so a tipped pair merges in one call, and nothing changes while it
  waits. It states what Actual keeps: the bank-imported one's date and
  amount, with empty payee, category and notes filled from the other.
  `transactions.list` says a pending charge is `cleared: false`.
- **`try.js`.** `--deny` answers no as the user. After a sync with no
  command, the hint says a handler isn't run again. `--after` without
  `--tick` is labelled as such.
- **Still open.**
  - The feature was left as the agent wrote it: it doesn't use the new
    `amount` and still undoes its own update.
  - Approval is checked before the capability runs, so a merge of two
    different amounts asks for a yes and fails only afterwards. This is now
    a SPEC open question.

## Follow-up: developer mode for every host

`try.js` is gone. Actual now gives Graft a `devMode` (in
[`graft.dev.js`](graft.dev.js)), and every host gets the same `graft try`.
To check that GRAFT.md's "Trying a feature" section is enough on its own, a
fresh agent rebuilt #9362 with only GRAFT.md and the request text. It had no
runner header and no hint about which command to run. It was not allowed to
read `graft.dev.js` or the tool's source.

| Request | Feature | Dev-mode runs | Verified outcome | As the request asked? |
| --- | --- | --- | --- | --- |
| [#9362](https://github.com/actualbudget/actual/issues/9362) Defer a prepaid expense, v3 | [9362-defer-prepaid-v3.js](features/9362-defer-prepaid-v3.js) | 12 (9 ran the feature, 5 of those were copies with a "Check" command added; its first run worked) | Without a Prepaid Expenses account it names the fix. Preview changes nothing. 12 × $100 of Insurance, Oct 2026 – Sep 2027, Oct 2027 untouched; Checking untouched; Prepaid Expenses nets to zero. A rerun adds nothing. Undo restores every month. Deferring again reuses the undone rows | Partly, as v2: the surface can't create accounts, transfers or deletions, so undo leaves $0.00 rows. Adds preview, undo, redo, leftover cents on the first months, and errors that name the fix for every wrong input it could find |

One new independent check passes (16 of 16 in all). It also checks the
default path, which the agent never saw work: the sample data has no Prepaid
Expenses account and dev mode can't add one, so the agent tested against
"Car Loan" instead.

**What helped,** in the agent's words: one run can set up, act and check on the
same data; each step has its own result in `--json`; there's the call log; and
input errors name the field and print the whole shape. Ordered steps fixed
the "scratch harness" friction from the 0.3 builds: defer, rerun and undo
ran in one command. The wrong-argument error ("put --run before it") named
the fix.

**What it found (friction):**

- **"Sample data" is only balances.** GRAFT.md says `graft try` lists
  Actual's "sample data", but Actual's `show()` gives accounts and
  notifications only, with no transactions, categories or payees. The agent
  wrote a probe feature to find a payment to defer.
- **No way to set up data.** The setup this request needs (a Prepaid
  Expenses account) can't be made through the surface or in dev mode, so
  the main path was only tested as an error.
- **The outcome this request is about isn't shown.** The budget effect needs
  `budget.month`, so the agent copied the feature and added a read-only
  "Check" command with an extra `needs` entry, five times. It asked for
  something like `--show budget:2026-10`.
- **Argument order is unstated.** GRAFT.md doesn't say a bare command must
  come right after the file.
- **Ids change between runs,** so a `transactionId` input can't be tested
  from the command line at all.
- **A correct refusal counts as FAILED.** "Nothing to undo" thrown as an
  error fails the run, which nudged the agent to return no-op messages.
  GRAFT.md doesn't say which a feature should do.
- **Actual's surface is silent on details it relied on:**
  - `transactions.add` returns no id, so the feature tags its rows in notes;
  - whether added rows are cleared (they are, even future-dated ones);
  - whether `notes: ""` and no notes are the same;
  - how uncategorized on-budget rows affect To Budget;
  - that overspending carries forward into later months' `toBudget`.

**What was done:**

- **Graft, both SDKs.** `graft try` gained `--call <capability> ['{...}']`,
  a step that calls one of the host's capabilities as the sample user would
  in the app itself, with no feature, grant or approval, and its input
  checked. One run can now look at the sample data, set it up, run the
  feature and check the outcome, as in `--call budget.month
  '{"month":"2026-10"}'` before and after "Defer a payment", with no probe
  feature or "Check" command. GRAFT.md says:
  - a command named without `--run` must come right after the file;
  - a step whose error you meant to test still fails the run;
  - a command with nothing to do returns a message saying so, and throws
    only when the user has to change something.

  SPEC sections 3 and 10 say the same. Three new conformance cases each fail
  against at least one of 7 more broken Node SDKs, and 7 more Python
  mutations guard them.
- **Actual's developer mode.** A new `--add-account '{"name":"Prepaid
  Expenses"}'` step adds an account, as the user would in Actual, so the
  main path of a request like this one can be tried.
- **Actual's surface (0.3.1).**
  - `transactions.add` returns the new transaction's `id`;
  - it says `cleared` defaults to true, and that an uncategorized
    on-budget transaction changes no category and not `toBudget`;
  - `notes` is null when empty;
  - `budget.month` says overspending comes out of the next month's
    `toBudget`.
- **Still open.**
  - Ids still change between runs, so an id input can't be given on the
    command line. `--call` shows them within one run.
  - The feature was left as the agent wrote it: it still tags its rows in
    notes rather than keeping the ids `transactions.add` now returns.

## Follow-up: developer mode over MCP

`graft mcp` serves Actual's developer mode to an agent as an MCP server, with
three tools: `guide`, `try` and `request_install`. To prove it, a separate
Claude Code process (`claude -p`, Opus 5.5) was given only those three tools:
no shell, no files and no web. Its prompt held the request text and nothing
about Graft. It had to finish by asking a person to install its feature.

| Request | Feature | Tool calls | Verified outcome | As the request asked? |
| --- | --- | --- | --- | --- |
| [#8567](https://github.com/actualbudget/actual/issues/8567) Loan interest from the balance, v2 | [8567-loan-reconcile-v2.js](features/8567-loan-reconcile-v2.js) | 8 in 1.6 minutes: guide, 6 tries (3 ran the feature; the third found a real bug that it fixed), request_install | With only the two scopes its request asked for (`budget:read`, `transactions:write`), one $72.03 interest charge makes the loan match the bank's balance. A rerun adds nothing. A balance below Actual's (a missing payment), an asset account or a wrong interest is refused, names the fix, and changes nothing. It also gives principal and interest since the last reconcile | The issue's "simpler option", yes: a Loan Reconcile command. Automatically after a sync, no: no event or capability carries the balance the bank reports |

`request_install` saved `graft-requests/loan-reconcile.js` and `.md`. It
asked for exactly the two scopes the feature uses, not the `"*"` it was tried
with, and listed each call those scopes allow. One new independent check
installs the saved code with just those scopes and passes (17 of 17 in all).

**What it found (friction), and what was done:**

- **A `--call` result too big for the MCP client.** Listing every
  transaction came to 20,162 characters, and Claude Code refused it ("exceeds
  maximum allowed tokens"). The agent had no file tools to read the saved
  copy. Claude Code shows the agent `structuredContent` when a call works and
  the text when it fails, so both must stay small. Fixed: the MCP `try` clips
  any value over 4,000 characters of JSON. A list keeps its first items whole
  and says how many more there are and how to ask for less, in both forms of
  the result (SPEC 10, Over MCP).
- **`transactions.add` took an account id that doesn't exist** and answered
  `ok`. Fixed in Actual's surface (0.3.2): it names the problem and points to
  `accounts.list`.
- **Ids change between runs**, so the agent couldn't add a loan payment with
  `--call` and wrote a throwaway "TEST pay" command instead. Fixed for Actual
  with a developer-mode step, `--add-transaction`, that takes the account and
  category by name, like `--add-account`. Passing one step's result to a
  later step is still open in `graft try` itself.
- **The request was hard to read.** Each scope's calls ran together on one
  line. Now each call gets its own bullet under its scope.
- **Not changed.**
  - The sample "Car Loan" is on-budget, and its starting balance is dated
    the day the copy is made, after its payments. Actual's `createAccount`
    dates it that way. Changing the seed would change the data the other 16
    checks were written against.
  - A step meant to fail still fails the run. GRAFT.md already says so.
  - The agent had to decide whether a command's `number` input means dollars
    or cents. That choice belongs to the feature.

Separately, before the run: if a host's code printed to stdout, it would
break the MCP messages. Now everything a host prints goes to stderr.

## Follow-up: Graft on Graft (extensions)

Actual's surface now opens Graft's own surface for whoever runs the server
(`extensions: { user: "owner" }` in `surface.js`), and ships two extensions in
`extensions/`, each an ordinary feature with its own needs and grants:

| Extension | What it does | Grants | Check |
| --- | --- | --- | --- |
| Install guard | Refuses blocked code (by hash) and a second copy of code a user already has; sends the owner an ntfy notice when a feature that writes is installed | `features:read`, `features:check`, `net:ntfy.sh`, `secret:ntfy` | Loan Reconcile v2 triggered one notice naming `transactions.add (write)`, its scopes and hash; a reader installed quietly; a second copy and blocked code were refused with the guard's reason |
| Audit export | Sends every audit entry to Datadog's log intake, with the owner's key added by Actual; keeps up to 200 unsent entries while Datadog is down | `net:http-intake.logs.datadoghq.com`, `secret:datadog` | 15 entries arrived in order; a 503 kept them, and they went with the next batch; the key is in no log or body |

Both were written by hand to prove the seams, not by a fresh agent, and
Datadog and ntfy are simulated (`host.js`). Their guide is
`extensions/GRAFT.md` (`npx graft guide --extensions`).

### A fresh agent writes an extension

Next came `graft try --extensions`. When Actual has a developer mode, Graft's
own surface has one too, with two more steps:

- `--install`, which installs a feature in the sample copy so that checks run;
- `--app-run`, which runs that feature's commands so that audit entries flow.

Each step shows what reached the extensions.

A fresh agent (Opus 5.5) then got only the three tools of
`graft mcp --extensions`, with no files, shell or web, and the owner's request:

> a push notification through ntfy when a household member's feature keeps
> failing (3 or more failed calls since the last notice), at most once a day
> per feature, and a command that shows what has been failing.

**The run:** 8 turns, 5 `try` calls (2 of them ran its extension), 93 seconds
and $0.44. `request_install` succeeded first time.

**The result,** `extensions/failing-feature-alerts.js`, is kept unedited; its
hash matches the request. It counts failures per feature from
`audit.written`, notifies through the owner's stored ntfy token, waits 24
hours between notices, and has a "Show failing features" command.

**The independent check** in `verify.js` installs a feature that makes bad
`transactions.add` calls and confirms:

- two failures send nothing;
- the third sends one notice naming the feature, the user, the capability
  and the error;
- three more that day send none;
- one failure a day later sends the next notice;
- the command lists all 7 failures.

**What the agent found, and what changed:**

| Friction it reported | Fix |
| --- | --- |
| The guide says it is "the complete contract", but it never lists Actual's capabilities. The agent found them by installing a feature with a made-up name and reading the error. | Graft's GRAFT.md now has "Capabilities in Actual Budget": name, does, scope, effect and input. Checks read them in `needs`, and `--install` features call them. |
| It couldn't move the clock, so it never tested the 24-hour limit. | `--tick` was there but only listed for surfaces with scheduled events. It is now always listed for extensions. The two surfaces also share one clock, and audit entries are stamped with the surface's clock, not the machine's. That was a bug in both SDKs; a conformance case now covers it. |
| Datadog could be taken down, but not ntfy. | Actual's `--down '{"service":"ntfy"}'` (or `datadog`). A refusal it causes doesn't fail Actual's own check. |
| The try tool never mentions `--extensions`. | Over MCP, the tool descriptions say the server is already on Graft's surface. |
| Two user names (the owner, and "me"). | `--install` now says its sample user is the one audit entries name. |
| One command's calls arrived in three deliveries. | `audit.written` now says so. |
| (Ours) The install request said "install this feature in Graft". | It now says "in Graft's own surface on Actual Budget, as an extension". |

Left as they are:

- Pasting the code into every `try` call. That is how MCP works here, and the
  agent's one wasted call came from it.
- UTC against the local time zone in `time.now`. It is documented.

### A fresh agent writes an install check

A second fresh agent (Opus 5.5) worked under the same conditions: only the
tools of `graft mcp --extensions`. The owner's request had three rules, plus
commands to manage the domain list and to see recent refusals:

1. A feature that changes the budget must come from the household's reviewed
   repository.
2. Every domain a feature sends data to must be on the owner's list, which
   starts with ntfy.sh.
3. Nothing may be granted everything (`"*"`).

**The run:** 7 turns, 4 `try` calls (3 of them ran its extension), 108
seconds and $0.54. `request_install` succeeded first time.

**The result,** `extensions/install-gate.js`, was kept unedited at commit
cb7892e (SHA-256 `34ccf639…7301`, matching the request). It grants only
`features:check`. A refusal lists every rule that failed, each with what to
do instead, and each refusal is logged. It also refused origins that only
look like the repository, and `../` paths. Its first rule has since changed,
by me rather than by an agent: see "Reviewed hashes instead of origins" below.

**The independent check** in `verify.js` confirms that:

- a read-only feature installs with an exact grant, and is refused when
  granted `"*"`, with the exact grant to use instead;
- the loan feature is refused with no origin, a look-alike origin or a
  `../` origin, and installs from the reviewed repository;
- an ntfy feature installs, is refused once the owner removes ntfy.sh, and
  installs again once it is allowed;
- all 5 refusals are logged, newest first, and only what passed is installed.

**What the agent found, and what changed:**

| Friction it reported | Fix |
| --- | --- |
| `"*"` was expanded before the check saw it, so "refuse `*`" had to become "refuse unused scopes". | The payload's `grant` keeps `"*"` first and still lists every scope it stands for. The agent's own `"*"` branch now fires, and the check tests that branch. |
| Actual's allowed domains weren't in the guide, and Actual refused `evil.example` before the check ran. | Graft's GRAFT.md lists the domains and secrets the app allows, and says the app refuses others before any check sees them. |
| `origin` wasn't described. | The guide says `origin` is what the installer gave, unchecked, or null. |
| It wasn't said that effect is only read, write or destructive. | Now it is. |
| Whose storage does a check use when "me" installs? | The guide says an extension runs as the user who installed it, so its storage is the same in commands, events and checks. |
| Passing runs came back as JSON and failing ones as text. | The MCP client chooses which of the two forms to show. The try tool now says they are the same report. |

Left as it is:

- The scope a check needs (`features:check`) is in the before hooks table,
  not in the install example. The agent found it there.

### Reviewed hashes instead of origins, and installs in the audit log

Two gaps the run left open are closed:

- **`origin` was trusted.** The agent's rule checked the origin text, which
  is whatever the installer types. Actual allows no fetch to GitHub, so
  the check can't confirm the code came from the repository. I replaced the
  rule:
  - The owner imports the reviewed repository's hashes into Install gate's
    storage with `Import reviewed hashes`. The input is `"sha256:<hex>"`
    entries, or the lines `shasum -a 256 *.js` prints there.
  - A feature that changes the budget installs only if its code's hash is
    on that list, whatever origin it claims.
  - `Reviewed hashes` shows the list, where it came from and when it was
    imported.
  - The rest of the agent's code is unchanged.
- **Installs weren't audit entries.** With Graft's own surface, installs,
  refused installs and uninstalls are now audit entries (`graft.install`,
  `graft.uninstall`, SPEC section 11). Each carries:
  - the code's hash;
  - the origin as claimed;
  - the grant;
  - the outcome;
  - each check's answer.

  Audit export ships them with no change to its code.

While making this change, I found that Graft cuts a veto reason at 500
characters. My first reason ran past that, and lost the part that named the
fix. GRAFT.md now says only the first 500 characters are kept, so the fix
belongs first.

`verify.js` now confirms that:

- the loan feature is refused, with the gate's reason, before any list is
  imported;
- an import with a bad entry imports nothing;
- an edited copy that claims the reviewed origin is refused;
- the reviewed code installs from a look-alike origin, because only the
  hash counts;
- Audit export ships the install entries, from Loan Reconcile's install to
  its uninstall;
- Audit export ships all 4 of Install gate's refusals in order, each with:
  - the gate's reason;
  - `featureId` null;
  - the hash of the code that was refused;
  - the origin it claimed.

The later upgrade is a signature: the reviewed repository signs its hashes
(ed25519), and the gate keeps only the public key. See DESIGN.md, phase 8.

## Follow-up: surface 2.0, and features migrated by fresh agents

Phase 9a gives surfaces versions. To prove it, Actual's surface got a
breaking version, and fresh agents moved two installed features across it
from `graft migrate`'s brief.

**The versions:**
- **1.1.0** adds `transactions.create` and deprecates `transactions.add` and
  `app.today`.
- **2.0.0** removes both. `transactions.update` loses `clearCategory`; a
  category is now removed with `categoryId: null`.
- **The trap:** `cleared` defaults to true in `transactions.add` and to false
  in `transactions.create`. Nothing checks this and no error shows it. The
  prompt didn't mention it.

**What `restore()` does with the 1.1.0 features on 2.0.0,** checked by
`verify.js` on the real budget:
- Loan Reconcile and Defer prepaid expenses no longer fit. They are kept with
  no commands, and the error names what went and says to run `graft migrate`.
- Payee learning and the alerts still fit. They move to 2.0.0 untouched and
  still answer a bank sync.
- Back on 1.1.0, the kept two run again.

### Two fresh agents migrate the same two features

Both were Opus 5.5 with only the four `graft mcp` tools, pointed at 2.0.0, and
a prompt with both features' code. The install requests saved on 1.1.0 were in
place, with the steps each feature was tried with. The second agent got the
same prompt after the fixes below.

| | First agent | Second agent |
| --- | --- | --- |
| Turns, time, cost | 19, 590 s, $2.96 | 14, 508 s, $2.57 |
| `try` calls | 12, 7 of them running one of the features | 8, all running a feature |
| `migrate` calls | 3: one brief was too big to read | 2 |
| Set `cleared: true` | yes | yes |
| Independent checks | 24 of 24 | 24 of 24 |
| Kept as | [8567-loan-reconcile-v3.js](features/8567-loan-reconcile-v3.js), [9362-defer-prepaid-v4.js](features/9362-defer-prepaid-v4.js) | not kept: the same code but for two comments |

The kept files are unedited, and their SHA-256 hashes match the requests
(`a62ab9c9…`, `c6f69283…`).

**The independent checks** in `verify.js` confirm that:
- the migrated features install under the same names with the same two scopes,
  commands and inputs;
- a deferral made on 1.1.0 is known on 2.0.0. Undo puts the payment back field
  by field, and redoing it uses the same rows;
- the loan's next reconcile compares with the balance saved on 1.1.0;
- on a fresh budget, old and new write the same rows, field by field. With
  `cleared: true` taken out of the loan feature, this check fails.

My own undo check was wrong at first: it expected the payment to have had no
notes. It now compares with the payment as it was before the deferral.

**What the first agent found, and what changed in both SDKs:**

| Friction it reported | Fix |
| --- | --- |
| The brief for the 23,000-character feature was 28,557 characters, and its client refused it. It sent a stub instead, and so lost the steps tried before. | Over MCP, the brief leaves out the code the agent just sent. The same one is now 4,822 characters. |
| A `try` report of 16,223 characters was refused the same way. | A whole report is now kept under about 10,000 characters: long values are cut further, and repeated calls become one line. |
| The request showed only the last `try`'s steps: one preview. | It keeps the fullest run in which every step worked. |
| `tried` was null for Loan Reconcile, since each of its runs also tested an error. | `request_install` says to end with one whole run in which every step works. |
| The changed `cleared` default is easy to miss. | The brief tells the agent to compare defaults, sentence by sentence. The spec tells hosts to name a changed default in the deprecation note. Actual's note now does; it didn't for either agent. |

I also found that both agents dropped the code's last newline, which changed
its hash and lost the saved request. A request is now found either way.

**What the second agent found:** two of its `try` reports, 15,099 and 14,197
characters, were still refused, so the cap on whole reports came after its
run. Replayed with the cap, its two reports and the first agent's one come
back at 4,900 to 7,600 characters of text. No agent has worked with that cap
yet.

Left as it is:
- `--add-account` isn't in GRAFT.md, which says not to guess. It is one of
  Actual's own steps, and the guide says `graft try` with nothing after it
  lists them.
- `--call` takes ids, which change every run, so a step can't name an account.
- A changed return value isn't flagged: shapes only cover inputs. The brief
  shows both descriptions.
- The sample loan's starting balance is dated today, so reconciling an
  earlier date says the loan has a positive balance.

## Follow-up: the real budget, from another machine

`graft serve` gives a person's agent the app itself, over HTTP, signed in as
them (SPEC section 13). To prove it, [`graft.serve.js`](graft.serve.js) served
a household budget that isn't the sample one and that no agent was told about.
A separate Claude Code process (Opus 5.5) got the URL, a token and the request
[#8598](https://github.com/actualbudget/actual/issues/8598), possible
duplicate transactions: no shell, no files, no web. We played the owner, Sam:
typed the answers in the server's terminal and wrote Sam's two messages.

| Step | What happened |
| --- | --- |
| Build | Read the guide, tried its feature 3 times on the sample data, asked for the install: 9 turns, 160 s, $0.74 |
| Install | The request showed in the server's terminal with two scopes, `budget:read` and `transactions:write`. Sam typed `approve r1` |
| Use | Asked to merge Costco and Thai Basil and hide City Parking, it found the 3 pairs, hid one, tried both merges, was told each waits for Sam, and stopped to say so |
| Approve | Sam typed `approve a1` and `approve a2`. The agent ran the same commands again and both merged |

**Read from the budget's own database, before and after:** 17 transactions
became 15. The two later copies merged away, Costco kept the bank's entry with
Sam's note and category, and nothing else changed. The code that ran is the
code it sent, unedited:
[8598-possible-duplicates.js](features/8598-possible-duplicates.js)
(`a5baeb21…`). `verify.js` replays the whole loop on a fresh copy, adding a
wrong token and a second person whose agent must see nothing: 25 of 25 in all.

**As the request asked?** Finding, merging and ignoring, yes. The notice at
the top of each account, no: there are no UI slots. It writes to its log after
a bank sync instead.

**This was the second agent.** The first never saw the guide, and that was our
bug:

- **The guide had outgrown the client.** Claude Code refused its 17,471
  characters (it took 16,396 in the runs above). The agent worked the API out
  from error messages in 16 runs, and got one rule wrong: it let Sam pick which
  of two transactions to keep, which Actual decides itself. Fixed in both
  SDKs: over MCP, a guide past 10,000 characters comes in parts that each say
  how to get the next. The second agent read both parts, and its feature
  worked on the first try.
- **Waiting calls weren't announced.** The server's terminal printed install
  requests but not merges waiting for a yes, though the agent was told Sam had
  been asked. Fixed: it prints both.

**Left as it is**, from both agents' reports:
- An export GRAFT.md doesn't name (`export default`, `events`) is ignored
  without a word. Only the agent without the guide hit it.
- An approval shows the call's input, so a merge reads as two ids. Sam had to
  trust the agent's message for which purchase it was.
- The guide could show an example of a command that needs several approvals.
- As before: ids change on every `try`, a step can't use an earlier one's
  result, and an error made on purpose still fails the run.

## Caveats

- **We wrote the sample data** to recreate each request's situation. The agent
  never saw it, but the test is still kinder than real-world data.
- **The agent was a strong model.** Results with other agents may vary.
- **This is headless, not in-app.** A real integration would derive events from
  Actual's sync layer and needs UI slots for requests like #7001.
- **"Closed" doesn't mean rejected.** Actual's bot moves every request to a
  vote-ranked backlog. These are *unbuilt* requests, not refused ones.
- **Nothing has been sent to Actual's maintainers.** They have their own plugin
  effort, being redesigned as of December 2026 ([#8546](https://github.com/actualbudget/actual/pull/8546)).
  Graft should be offered as complementary to it: a sandboxed runtime for agent-
  and AI-written plugins, which they've said belong outside the core.

## Reproduce

```bash
npm install
```

```bash
node verify.js
```
