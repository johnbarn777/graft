# Building features for Notes

A simple notes app. Each user has their own notes, each with an id, a title and a body.

This file is the complete contract for writing features on Notes (surface version 1.0.0, graft/0.3).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

```js
export const name = "My feature";

// Every Notes capability you call must be listed here. Built-ins (time, storage) need no listing.
export const needs = ["notes.list"];

// Commands appear in Notes's UI. Declare each one's input with the capability input types:
// Notes shows a form for it, and refuses input that doesn't fit before run is called.
export const commands = {
  "Do the thing": {
    does: "One sentence the user sees next to the command.",
    input: { note: "string?" },
    run: async (input) => {
      const result = await graft.notes.list();
      return result;
    },
  },
};

// Event handlers run when something happens in Notes.
export const on = {
  "note.saved": async (payload) => {
    console.log("got", payload);
  },
};
```

## Rules

- Call Notes only through the global `graft` object: `graft.<capability>(input)`, or `graft.call("<capability>", input)`.
- Every Notes capability you call must be in `needs`, and its scope must be granted at install.
- Capabilities are async: always `await` them. Inputs and results are plain JSON.
- A command is `{ does, input, run }`, or just an async function, which takes any input. Declare `input` whenever the command takes one: unknown, missing or mistyped fields are refused, and the error names the field.
- When a command has nothing to do (it already ran, or there's nothing to undo), return a message saying so. Throw only when the user has to change something, and say what.
- What a command returns is shown to the user. Return a short text, or a list of flat objects, which reads as a table.
- There is no `fetch`, `require`, `import`, file system, or timers. There is no network access on this surface.
- For the current date and hour, use `graft.time.now()`: the sandbox's own clock may not be in the user's time zone.
- There is no `Intl`, and `toLocaleString` doesn't localize: format numbers and dates yourself.
- To remember things between runs (settings, learned data), use `graft.storage`, not Notes's own data. Keys are 1–200 characters: letters, digits, `.`, `_`, `:` and `-`.
- `console.log` writes to the feature's log.
- Each command or event handler may run 5 s, use 32 MB and make 1000 calls (Notes may set other limits for a feature).
- Your feature acts as the user who installed it, and sees only what they can see.
- When several features handle the same event, they run one at a time, in install order. A feature isn't told of changes it made itself, or caused.

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
| `graft.notes.list` | List the user's notes. | — | `notes:read` |
| `graft.notes.get` | Get one note by id. | `{ id: string }` | `notes:read` |
| `graft.notes.update` | Change a note's title and/or body. Returns the updated note. | `{ id: string, title?: string, body?: string }` | `notes:write` |
| `graft.notes.delete` | Delete a note for good. **Needs the user's approval each time.** | `{ id: string }` | `notes:write` |
| `graft.ai.summarize` | Summarize text in one line using Notes' own model. | `{ text: string }` | `ai` |

Input types: `string`, `number`, `boolean`, `object`, `array`, `any`. A `?` marks an optional field. Unknown fields are rejected.

**Approval:** `graft.notes.delete` needs the user's yes for each call. A call doesn't wait for it: the first one throws an error containing "waiting for approval", and nothing happens. The user is shown the call and its input. Let that error end your command; if you catch it to undo an earlier step, throw it again. Once they approve, running the same command with the same input makes the same call go through, once. A call from an event handler asks too, but the handler isn't run again, so its yes is used only when a command makes the same call. If they say no, the call throws an error containing "said no": don't make that call again.

## Built-ins

Available to every feature, with no `needs` entry.

| Call | What it does | Input |
| --- | --- | --- |
| `graft.time.now` | The current time: { at, day: "YYYY-MM-DD", month: "YYYY-MM", hour: "HH", timeZone }. day, month and hour are in the user's time zone; at is UTC (ISO 8601). Use this instead of new Date(), which may be UTC. | — |
| `graft.storage.get` | Read a value this feature saved, or null. | `{ key: string }` |
| `graft.storage.set` | Save a JSON value under a key, replacing any old value. Private to this feature and user; 256 KB in total (a set that would exceed it fails and changes nothing). Calls run one at a time, so each one is atomic. Kept across updates of the feature, deleted when it is uninstalled. | `{ key: string, value: any }` |
| `graft.storage.delete` | Delete a saved key. | `{ key: string }` |
| `graft.storage.keys` | List the keys this feature saved. | — |

## Events

| Event | What it means |
| --- | --- |
| `note.saved` | The user saved a note. Payload: `{ id, title, body }`. |

## Trying a feature

Notes has a developer mode: `graft try` installs your feature on a fresh copy of Notes with sample data, runs the steps you give it, and shows what happened. Nothing there touches anyone's real data. Try every change before you hand the feature over.

- `graft new my-feature.js` writes the template above to a new file, ready to try.
- `graft try` lists Notes's own steps (such as a sync) and an overview of its sample data.
- `graft try my-feature.js` installs it and lists its commands and events.
- `graft try my-feature.js "Do the thing" '{"note":"hi"}'` runs a command with JSON input. A command named this way must come right after the file; anywhere else, use `--run`.
- `--run "Command" ['{...}']` runs another command. Steps run in the order given, all on the same sample data, so one run can set up, act and check.
- `--call notes.list ['{...}']` calls one of Notes's capabilities as the sample user would in Notes itself, with no grant or approval. Use it to look at the sample data, or set it up.
- `--emit <event> ['{...}']` sends one of Notes's events.
- `--approve` says yes, as the user would, to calls waiting for approval, then runs the command again with the same input; `--deny` says no.

The output shows each step's result, the sample data after the run, your feature's log and every call it made, and ends with `OK` or `FAILED`. The exit code is 1 if anything failed, even a step whose error you meant to test: read the error to check it. Every run starts fresh, so ids differ between runs: in a step's JSON, write `"$step1.id"` for the `id` in what step 1 returned, or `"$step1.0.id"` if that's a list. The sample user grants every scope (`"*"`), which never includes network domains or secrets: add them, as in `--grant "*,net:<domain>,secret:<name>"`. `--json` prints the same report as JSON, and `--give-back "why"` prints your feature as a proposal for Notes's maintainers. Run `graft` as `npx graft` in a Node app and `python -m graft` in a Python one, in the folder with Notes's `graft.dev.js` or `graft.dev.py`.

## Installing

The person installing your feature grants the scopes it needs, for example: `["notes:read"]`.
Ask only for what you use.
