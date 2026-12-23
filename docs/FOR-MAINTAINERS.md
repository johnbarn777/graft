# Graft, for maintainers

*Release candidate `v0.3.0-rc.1`, 23 December 2026. Apache-2.0. Not published yet.*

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

## Known limits

- **Nobody uses it in production.** It was largely built and reviewed by AI agents;
  no outside security firm has audited it.
- **Tested on macOS only.** Linux, Docker and Windows are untried. So are
  serverless and edge hosts, Bun, Deno, and Postgres or Redis on real servers.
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
