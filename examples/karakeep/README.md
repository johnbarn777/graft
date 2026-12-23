# Second host: Graft inside Karakeep

[Karakeep](https://github.com/karakeep-app/karakeep) (a self-hosted read-it-later
app: Next.js, tRPC, SQLite, a web and a workers process), at `9283ea4`, run
locally on 2026-12-22. Nothing was sent to its maintainers.

**The question:** can someone who doesn't know Graft open a surface on a real app
from [HOST.md](../../HOST.md) alone, and can an agent then build a requested
feature through the app's own endpoint alone?

**The answer, on this test:** yes to both. It also found one problem that has to
be fixed before a busy server should use Graft: a feature that loops blocks it.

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
   time until its third stop (host).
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

## Where the code is

Not here: it's a change to Karakeep, which is AGPL-3.0, and Graft is Apache-2.0.
The owner has the patch. [GRAFT.md](GRAFT.md) is what the surface generates.
