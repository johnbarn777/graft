# Graft, for maintainers

*Release candidate `v0.3.0-rc.2`, 23 December 2026. Apache-2.0. Not published yet.*

**Graft lets your users add their own features to your app, usually written by
their coding agent, without a fork or a pull request to you.** You decide what
features may touch. Your users decide what to install.

## How it works

1. **You open a surface:** a list of things features may do ("list bookmarks",
   "delete a bookmark"), each calling code you already have, plus events they
   can react to.
2. **An agent writes a feature** in plain JavaScript, from a guide Graft
   generates. It tries it on sample data, never on the user's.
3. **The user reads what it may do, and installs it** from a settings screen that
   comes with Graft. You can have risky actions ask them every time.

Features run in a sandbox, on threads of their own. They have no access to your
files, network, database or keys except through what you opened. Every call is
checked against what the user granted, and logged. There are SDKs for Node and
Python that pass the same 474 test cases.

## Seen working: Karakeep

We connected a local copy of [Karakeep](https://github.com/karakeep-app/karakeep).
Its maintainers haven't been involved.

- An agent that had never seen Graft connected it in 18 minutes from our guide.
  It now takes about 1,320 added lines, without tests and generated files.
- A second agent built one of the most-wanted requests,
  [bookmark reminders](https://github.com/karakeep-app/karakeep/issues/705),
  using only the app's own endpoint. In a test with the clock moved close to the
  hour, the reminder arrived on the hour.
- With a feature stuck in an endless loop, the app's health check still answered
  within 25 ms on a production build. Before we fixed this, everyone waited 5
  seconds.

[Details and measurements](../examples/karakeep/README.md)

## Which would you prefer?

There are two ways Graft could connect to your app. **Only the first is ready.**
The second is a trial that worked with Karakeep. We'd like your answer before
building it properly.

| | A. Built in (works today) | B. A separate program (a trial) |
| --- | --- | --- |
| What it is | A library inside your app | A program run next to your app, using your API and webhooks |
| Code you maintain | About 1,320 lines in Karakeep | None in Karakeep, whose API and webhooks cover enough |
| What features can do | Anything you open | Only what your API allows |
| What they react to | Anything you announce | Only what your webhooks send |
| Stop or change something before it's saved | Yes | No |
| Stopping a feature that sets itself off | Built in | A guess, which can miss a user's own change |
| Changes made while Graft is off | Not possible: it's in your app | Lost, unless your webhooks keep trying |
| Extra to run | Nothing | One more program, on the same server as your app |
| Acting for a user | Inside your app, no keys | Needs a permission from each user (below) |

We ran B next to a Karakeep without a single changed line. All 12 actions worked,
its webhooks cover 5 of our 11 events, and the same reminders feature ran as it
was. [What we found](../examples/karakeep/README.md#beside-karakeep-not-inside-it-2026-12-23)

**No keys would ever come to us.** There is no Graft company server: whoever runs
your app would run B too. But a reminder has to arrive while the user is away, so
B needs some standing permission to act for them. It could be:

- **a limited key the user makes** in your app, for only what they choose, and can
  cancel there at any time. Features never see it. It's stored on that server, so
  someone who broke in could use it, as with any tool that uses your API; or
- **short-lived passes your app hands out**, so no lasting key is stored. Safer,
  but it's code you'd write and maintain.

If neither feels right, A needs no keys at all.

**Three questions for you:**

1. Would you take A, B, or neither?
2. For B, which permission would you accept: a limited key, short-lived passes, or
   neither?
3. What would your users miss most if features only had your API and webhooks?

## Known limits

- **Nobody uses it in production.** It was largely built and reviewed by AI agents;
  no outside security firm has audited it.
- **Tested on macOS and in Linux containers** (Debian 12, Node 22, Python 3.12).
  The test suites pass on ARM, and on Intel under emulation. Not tried: a real
  Intel server, Alpine, Windows, serverless and edge hosts, Bun, Deno, and
  Postgres or Redis on real servers.
- **In Karakeep, not tried:** its Docker image, AI tagging, RSS, imports and rate
  limits.
- **Features can't add buttons or pages** to your app. They have commands,
  reactions to events, and schedules, at most hourly.
- **A looping feature can still slow things down:** a hook that runs *before* an
  action can hold its own user's action for 5 seconds, up to three times. Several
  users looping at once can delay other users' features, though not the app.
- **If you run Graft in the browser,** features share your page's or worker's
  thread, so a loop does freeze it.
- **A user can grant too much.** A feature allowed both to read data and to reach a
  website can send that data there. The screen says so.
- **A failure at the wrong moment can leave data:** if a feature saves something
  just as it's uninstalled and the database then fails, that write can stay.
- **The screens** are in English unless you translate them, and were checked in
  Chromium only, without a screen reader.

## Trying it

[HOST.md](../HOST.md) is written for your coding agent and covers the whole job.
`npm run demo:panel` in this repository opens a small example.
