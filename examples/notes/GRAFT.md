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
- There is no `fetch`, `require`, `import`, file system, or timers. There is no network access on this surface.
- For the current date and hour, use `graft.time.now()`: the sandbox's own clock may not be in the user's time zone.
- The sandbox is standard JavaScript without `Intl`: `toLocaleString` doesn't localize, so format numbers and dates yourself.
- To remember things between runs (settings, learned data), use `graft.storage`, not Notes's own data.
- `console.log` works; output goes to the feature's log.
- Each command or event handler may run 5 s, use 32 MB and make 1000 calls (Notes may set other limits for a feature). Keep work small.
- Your feature acts as the user who installed it, and sees only what they can see.
- When several features handle the same event, they run one at a time, in install order.

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
| `graft.notes.list` | List the user's notes. | — | `notes:read` |
| `graft.notes.get` | Get one note by id. | `{ id: string }` | `notes:read` |
| `graft.notes.update` | Change a note's title and/or body. Returns the updated note. | `{ id: string, title?: string, body?: string }` | `notes:write` |
| `graft.ai.summarize` | Summarize text in one line using Notes' own model. | `{ text: string }` | `ai` |

Input types: `string`, `number`, `boolean`, `object`, `array`, `any`. A `?` marks an optional field. Unknown fields are rejected.

## Built-ins

Available to every feature, with no `needs` entry.

| Call | What it does | Input |
| --- | --- | --- |
| `graft.time.now` | The current time: { at, day: "YYYY-MM-DD", month: "YYYY-MM", hour: "HH", timeZone }. day, month and hour are in the user's time zone; at is UTC (ISO 8601). Use this instead of new Date(), which may be UTC. | — |
| `graft.storage.get` | Read a value this feature saved, or null. | `{ key: string }` |
| `graft.storage.set` | Save a JSON value under a key, replacing any old value. Private to this feature and user; 256 KB in total (a set that would exceed it fails and changes nothing). Calls run one at a time, so each one is atomic. Kept across updates of the feature. | `{ key: string, value: any }` |
| `graft.storage.delete` | Delete a saved key. | `{ key: string }` |
| `graft.storage.keys` | List the keys this feature saved. | — |

## Events

| Event | What it means |
| --- | --- |
| `note.saved` | The user saved a note. Payload: `{ id, title, body }`. |

## Installing

The person installing your feature grants the scopes it needs, for example: `["notes:read"]`.
Ask only for what you use.
