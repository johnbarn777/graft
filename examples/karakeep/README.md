# Second host: Graft inside Karakeep

[Karakeep](https://github.com/karakeep-app/karakeep) (a self-hosted read-it-later
app: Next.js, tRPC, SQLite, a web and a workers process), at `9283ea4`, run
locally on 2026-12-22. Nothing was sent to its maintainers.

**The question:** can someone who doesn't know Graft open a surface on a real app
from [HOST.md](../../HOST.md) alone, and can an agent then build a requested
feature through the app's own endpoint alone?

**The answer, on this test:** yes to both. The first round found one serious
problem, a looping feature froze the whole app. It's fixed, and the second round
measured it.

## Second round: the release candidate (2026-12-23)

The same agent moved Karakeep to Graft's release candidate, with the ready-made
screens instead of its own.

| Lines added | First round | Release candidate |
| --- | --- | --- |
| Surface | 427 | 486 |
| Plumbing | 720 | 714 |
| Screens | 642 | 123 |
| Tests | 467 | 478 |

A feature with `while (true) {}` on every new bookmark, on production builds
(standalone web, bundled workers), worst times in ms:

| | First round | Release candidate |
| --- | --- | --- |
| `GET /api/health`, for anyone | 5,004 | 8 |
| Saving a bookmark, the user with the loop | 5,018 | 13 |
| Saving a bookmark, another user | not measured | 7 |

A loop in a *before* hook still holds that user's own save for 5 s, up to three
times. Checked again separately on `0.3.0-rc.1`, production build: the sign-in,
read-only key, separate-user and cross-site rules; an approval that names the
bookmark, clicked through in Chromium; and a looping feature (health 23 ms at
worst).

What the round found in the screens is fixed: `--graft-radius: var(--radius)`
gave square corners, and the log called a call that waits for a yes "Failed".
Still open: some errors use a developer's words, `<graft-panel>` has no JSX
types, and `cause()` is awkward where queues live in a package below the surface.

The rest of this page is the first round.

## Opening the surface

A fresh agent had HOST.md, the README, the types and the CLI's output, and not
Graft's source. It took about 18 minutes.

| Part | Lines added |
| --- | --- |
| Surface: 12 capabilities, 11 events, 1 before hook | 427 |
| Plumbing: store, instance, users, developer mode, marks on queued jobs | 720 |
| Screens and their routes | 642 |
| Tests | 467 |

19 files are new and 29 changed, besides a generated migration and lockfile.

| Checked | By whom |
| --- | --- |
| Install, run, events from a new bookmark, uninstall in web stopping the feature in workers, in development and production builds | The agent |
| No key is refused; a read-only key can't write, even through a call the feature doesn't wait for; one user can't read, or uninstall from, another | Checked again separately, in development |
| Docker image, AI tagging, RSS, imports, Restate, rate limits with features on, scheduled events in production | **Nobody** |

## Building a request on it

Another fresh agent got only the MCP endpoint and this, in our words after
[#705](https://github.com/karakeep-app/karakeep/issues/705): "I want reminders
on bookmarks". It read `guide`, used `try`, and asked for an install within
5 minutes: [reminders.js](features/reminders.js), 497 lines, about half of
them reading dates as people write them.

We approved it as a test user and ran the app with its clock moved to four
minutes before the hour:

- the reminder came on the hour, as a note at the top of the bookmarks and a tag
  on the bookmark;
- a bookmark archived, and one deleted, before then brought nothing;
- listing, moving, cancelling and clearing worked, and "yesterday" was refused
  with examples of what works.

**What it couldn't do:** notify the user outside the list (the surface has no
such capability), or come at 14:30 (the finest schedule is hourly).

## What to fix in Graft

In order. "Host" is from opening the surface, "feature" from building on it.
Items 2 to 5 and 7 to 10 were fixed on 2026-12-22 and 23, and are written as the
trial found them. They haven't been tried again in Karakeep.

1. **A looping feature blocks the process for everyone,** about 5 seconds at a
   time until its third stop (host). **Fixed:** features run on threads of their
   own.
2. **`graft try` could open the real database** when the app's bundler reorders
   imports, and reported OK (host). **Fixed:** the guide loads the app after
   setting the environment, and a try that reaches another surface is refused.
3. **Nothing deletes what a user's features saved.** Uninstalling keeps it
   (host). **Fixed:** uninstalling deletes it, and `forget(user)` everything.
4. **`does` is written for agents and shown to people,** an approval shows bare
   ids, and requests name the user by id (host). **Fixed:** `label`, `explain`,
   and "the user".
5. The developer-mode example seeds before `useSurface`, so events sent while
   seeding reach the real surface (host). **Fixed** in the guide, and refused by
   `graft try`.
6. An approved call has to be found and run again by hand (host). **Partly fixed:**
   `<graft-panel>` offers to run it again.
7. Marking queued jobs needed the host's own `AsyncLocalStorage` (host).
   **Fixed:** `cause()` and `causedBy()`.
8. Following the guide's `options` pattern loses the types of `run`'s input
   (host). **Fixed** in the guide.
9. The guide doesn't give the characters a storage key may have, say that a
   feature isn't told of its own changes, or how results are shown (feature).
   **Fixed** in GRAFT.md.
10. `try` can't use an id from an earlier step, or another time zone. The sample
    zone, Vancouver, no longer changes its clocks in 2026 time zone data, so
    daylight saving can't be tried at all (feature). **Fixed:** `"$step1.id"` and
    `--zone`.

## Beside Karakeep, not inside it (2026-12-23)

**The question:** can Graft run as a program of its own, next to a Karakeep that
isn't changed at all, with only its public API and webhooks?

**The answer, on this test:** yes. [beside/](beside/) is that program, 429 lines
over the release candidate. Karakeep ran from a clean checkout of `9283ea4`, in
development mode.

| Checked | Result |
| --- | --- |
| Lines changed in Karakeep | 0. One setting, `CRAWLER_ALLOWED_INTERNAL_HOSTNAMES`, since its webhooks don't call the same machine otherwise |
| [reminders.js](features/reminders.js), not changed either | The reminder came on the hour, with the clock moved. Moving on from an archived and a deleted bookmark worked |
| All 12 capabilities, 5 of the 11 events | The capabilities work. Of the events, created, updated and deleted were seen; crawled and AI-tagged weren't tried |
| From a change to the feature hearing of it | About 0.5 s |
| A read-only key, a key cancelled in Karakeep, another user, forged webhooks, other sites | Refused, each with a reason |
| `while (true) {}` on every new bookmark | Karakeep's health: 9 ms at worst |
| Disconnecting | Removed the user's key, features, storage and log |

**What's worse than inside:**

1. **A webhook doesn't say who caused it.** Without help, a feature that edits
   bookmarks when one is edited set itself off once a second, for good. The
   program guesses, by remembering what features just changed. That stopped it,
   and the user's own quick edits were still heard. But after a feature wrote
   something that changed nothing, the user's next edit within a minute was missed.
2. **What happens while it's off is lost.** Karakeep tries four times at once,
   then gives up.
3. **Users do two things by hand:** make a key, and add the webhook.
4. **No before hooks,** and nothing on lists, highlights or deleted tags.
5. **The user's time zone** comes from their browser, since the API doesn't give it.
6. **Something is still written per app:** the 188 lines of `surface.js`. They
   just aren't the maintainers'.

Item 1 would go away if webhooks carried back an id sent with the API call.

**Then by hand, in a browser (2026-12-24),** as a new user: signing up, making the
key, connecting, adding the webhook, installing the reminders, setting one and
disconnecting. It found what the scripts had missed:

- **Nobody could connect from a browser.** The pages' `no-referrer` policy made
  browsers send forms with `Origin: null`, which the check against other sites
  refused. Fixed; other sites are still refused.
- The connect page named permissions as the API does (`users:read`), not as
  Karakeep's form does ("User account: Read"). Fixed.
- **The reminders feature can't find a plain note by its text,** only by its id: a
  note without a title has none to search. Links work. Left as the agent wrote it.

**Not tried:** a production build, Docker, several people at once for long, and a
fresh agent building over it (it has no developer mode, so no agent endpoint).

## Where the code is

The first two rounds': not here. It's a change to Karakeep, which is AGPL-3.0, and Graft is Apache-2.0.
The owner has the patch. [GRAFT.md](GRAFT.md) is what the surface generates.
