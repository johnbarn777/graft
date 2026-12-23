# Building features for Karakeep

Saves links, notes and files to read later. A bookmark is a link, a text or an asset (image or PDF). It has tags, can be in lists, and its text can be highlighted. Links are fetched and AI-tagged in the background after they're saved.

This file is the complete contract for writing features on Karakeep (surface version 1.0.0, graft/0.3).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

```js
export const name = "My feature";

// Every Karakeep capability you call must be listed here. Built-ins (time, storage) need no listing.
export const needs = ["bookmarks.list"];

// Commands appear in Karakeep's UI. Declare each one's input with the capability input types:
// Karakeep shows a form for it, and refuses input that doesn't fit before run is called.
export const commands = {
  "Do the thing": {
    does: "One sentence the user sees next to the command.",
    input: { note: "string?" },
    run: async (input) => {
      const result = await graft.bookmarks.list({ /* … */ });
      return result;
    },
  },
};

// Event handlers run when something happens in Karakeep.
export const on = {
  "bookmark.created": async (payload) => {
    console.log("got", payload);
  },
};
```

## Rules

- Call Karakeep only through the global `graft` object: `graft.<capability>(input)`, or `graft.call("<capability>", input)`.
- Every Karakeep capability you call must be in `needs`, and its scope must be granted at install.
- Capabilities are async: always `await` them. Inputs and results are plain JSON.
- A command is `{ does, input, run }`, or just an async function, which takes any input. Declare `input` whenever the command takes one: unknown, missing or mistyped fields are refused, and the error names the field.
- When a command has nothing to do (it already ran, or there's nothing to undo), return a message saying so. Throw only when the user has to change something, and say what.
- There is no `fetch`, `require`, `import`, file system, or timers. There is no network access on this surface.
- For the current date and hour, use `graft.time.now()`: the sandbox's own clock may not be in the user's time zone.
- The sandbox is standard JavaScript without `Intl`: `toLocaleString` doesn't localize, so format numbers and dates yourself.
- To remember things between runs (settings, learned data), use `graft.storage`, not Karakeep's own data.
- `console.log` works; output goes to the feature's log.
- Each command or event handler may run 5 s, use 32 MB and make 1000 calls (Karakeep may set other limits for a feature). Keep work small.
- Your feature acts as the user who installed it, and sees only what they can see.
- When several features handle the same event, they run one at a time, in install order.

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
| `graft.bookmarks.list` | List the user's bookmarks, newest first. Returns { bookmarks: [{ id, type: 'link' | 'text' | 'asset', title, url, description, note, summary, archived, favourited, createdAt, tags: [{ id, name, attachedBy }] }], nextCursor }. Pass nextCursor as cursor for the next page; it's null on the last one. | `{ archived?: boolean, favourited?: boolean, tagId?: string, listId?: string, limit?: integer, cursor?: { createdAt: string, id: string } \| null }`; `limit`: 1 to 100; `cursor.createdAt`: format date-time | `bookmarks:read` |
| `graft.bookmarks.get` | Read one bookmark. Returns { id, type: 'link' | 'text' | 'asset', title, url, description, note, summary, archived, favourited, createdAt, tags: [{ id, name, attachedBy }] }, and with includeText also text: the readable text of the page, note or file, cut at 200000 characters. | `{ bookmarkId: string, includeText?: boolean }`; `includeText`: default `false` | `bookmarks:read` |
| `graft.bookmarks.create` | Save a link (pass url) or a text (pass text). Saving a link the user already has updates that bookmark. Returns { id, type: 'link' | 'text' | 'asset', title, url, description, note, summary, archived, favourited, createdAt, tags: [{ id, name, attachedBy }] }. | `{ url?: string, title?: string \| null, note?: string, archived?: boolean, favourited?: boolean, text?: string }`; `url`: format uri; `title`: at most 1000 characters; `note`: at most 50000 characters; `text`: at most 100000 characters | `bookmarks:readwrite` |
| `graft.bookmarks.update` | Change a bookmark's title, note, summary, archived or favourited. Only the fields you pass change. Returns { id, type: 'link' | 'text' | 'asset', title, url, description, note, summary, archived, favourited, createdAt, tags: [{ id, name, attachedBy }] }. | `{ bookmarkId: string, title?: string \| null, note?: string, summary?: string \| null, archived?: boolean, favourited?: boolean }`; `title`: at most 1000 characters; `note`: at most 50000 characters | `bookmarks:readwrite` |
| `graft.bookmarks.updateTags` | Attach and detach tags, by name. Tags that don't exist are created. Returns { id, type: 'link' | 'text' | 'asset', title, url, description, note, summary, archived, favourited, createdAt, tags: [{ id, name, attachedBy }] }. | `{ bookmarkId: string, attach?: string[], detach?: string[] }`; `attach`: at most 50 items, default `[]`; `attach[]`: 1 to 100 characters; `detach`: at most 50 items, default `[]`; `detach[]`: 1 to 100 characters | `bookmarks:readwrite` |
| `graft.bookmarks.delete` | Delete a bookmark, its highlights and its files for good. Returns nothing. **Needs the user's approval each time.** | `{ bookmarkId: string }` | `bookmarks:readwrite` |
| `graft.tags.list` | List the user's tags. Returns { tags: [{ id, name, numBookmarks }], nextPage }. Pass nextPage as page for more; it's null on the last one. | `{ nameContains?: string, page?: integer, limit?: integer }`; `page`: at least 0, default `0`; `limit`: 1 to 200, default `100` | `tags:read` |
| `graft.lists.list` | List the user's lists. Returns [{ id, name, description, icon, parentId, type: 'manual' | 'smart', shared }]. A smart list fills itself from a query. Shared lists are seen by other people, and features can't change what's in them. | — | `lists:read` |
| `graft.lists.addBookmark` | Add a bookmark to one of the user's private manual lists. Returns nothing. | `{ listId: string, bookmarkId: string }` | `lists:readwrite` |
| `graft.lists.removeBookmark` | Take a bookmark out of one of the user's private manual lists. The bookmark itself stays. Returns nothing. | `{ listId: string, bookmarkId: string }` | `lists:readwrite` |
| `graft.highlights.list` | List the user's highlights, newest first, or all those in one bookmark. Returns { highlights: [{ id, bookmarkId, text, note, color, createdAt }], nextCursor }. Pass nextCursor as cursor for the next page; it's null on the last one. | `{ bookmarkId?: string, limit?: integer, cursor?: { createdAt: string, id: string } \| null }`; `limit`: 1 to 100, default `50`; `cursor.createdAt`: format date-time | `highlights:read` |
| `graft.highlights.create` | Highlight text in one of the user's bookmarks. The offsets count characters in its readable text. Returns { id }. | `{ bookmarkId: string, startOffset: number, endOffset: number, color?: "yellow" \| "red" \| "green" \| "blue", text: string \| null, note: string \| null }`; `color`: default `"yellow"` | `highlights:readwrite` |

Input types: `string`, `number`, `boolean`, `object`, `array`, `any`. A `?` marks an optional field. Unknown fields are rejected. An input that says more is written like a TypeScript type: `{ name: string }[]` is a list of such objects, `"a" | "b"` one of those values, and `integer` a whole number. What follows it is about its fields: limits are checked too.

**Approval:** `graft.bookmarks.delete` needs the user's yes for each call. A call doesn't wait for it: the first one throws an error containing "waiting for approval", and nothing happens. The user is shown the call and its input. Let that error end your command, so the user sees it; if you catch it to undo an earlier step, throw it again. Once they approve, the same call with exactly the same input goes through, once: run the same command with the same input again. A call from an event handler asks too, but the handler isn't run again, so its yes is used only when a command makes the same call. If they say no, the call throws an error containing "said no": don't make that call again.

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
| `bookmark.created` | The user saved a new bookmark, from anywhere: the apps, the API, an import or an RSS feed. A link's page isn't fetched yet: use bookmark.crawled for its title and content. Payload: { bookmarkId }. |
| `bookmark.updated` | A bookmark's title, note, summary, tags, archived or favourited state changed. Payload: { bookmarkId }. |
| `bookmark.crawled` | A link's page was fetched, so its title, description and text are ready. Payload: { bookmarkId }. |
| `bookmark.aiTagged` | AI tagging of a bookmark finished. Payload: { bookmarkId }. |
| `bookmark.deleted` | The user deleted a bookmark. It can't be read any more. Payload: { bookmarkId }. |
| `list.bookmarksAdded` | Bookmarks of the user were added to a manual list. Payload: { listId, bookmarkIds }. |
| `list.bookmarksRemoved` | Bookmarks of the user were taken out of a manual list. Not sent when the list itself is deleted. Payload: { listId, bookmarkIds }. |
| `tags.deleted` | Tags were deleted, or merged into another one. Not sent for each bookmark that had them. Payload: { tagIds, mergedInto }, where mergedInto is a tag id or null. |
| `highlight.created` | The user highlighted text in a bookmark. Payload: { highlightId, bookmarkId }. |
| `highlight.updated` | A highlight's note or color changed. Payload: { highlightId, bookmarkId }. |
| `highlight.deleted` | The user deleted a highlight. Payload: { highlightId, bookmarkId }. |

**Scheduled events** run without anyone using the app. A period missed while the app was down fires once, not once per missed period: compare `previous` with the current period to catch up. Delivery is at most once: a handler that fails is not retried, so keep track of finished work in `graft.storage`.

| Event | When |
| --- | --- |
| `every.hour` | Fires once per hour, soon after it starts (the app checks about every minute). Payload: `{ at, day, month, hour, timeZone, previous }`, in the user's time zone except `at` (UTC): `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |
| `every.day` | Fires once per day, soon after it starts. Payload: `{ at, day, month, hour, timeZone, previous }`, in the user's time zone except `at` (UTC): `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |
| `every.month` | Fires once per month, soon after it starts. Payload: `{ at, day, month, hour, timeZone, previous }`, in the user's time zone except `at` (UTC): `day`/`month` are the period that just started, `hour` is a two-digit string, `previous` is the last period this event fired for this feature (or null). |

## Before hooks

These run before Karakeep does something, and can stop it or change it. Add a handler to `on` under the name below; the user must grant its scope (no `needs` entry). Return nothing to let it go ahead, `{ veto: "why" }` to stop it (features after yours don't run; only the first 500 characters of "why" are kept, so put the fix first), or `{ change: { ... } }` with new values for the fields under "Can change". A value you give replaces the old one whole: to change one item in a list, return the full list. Karakeep checks a change like any input: other fields, unknown fields or wrong types make it ignore your answer, and so does a handler that fails. Handlers run one at a time, in install order, and each sees the changes made before it. Keep them quick: Karakeep is waiting.

| Handler | What is about to happen | Can change | Scope |
| --- | --- | --- | --- |
| `before.bookmark.create` | A new bookmark is about to be saved, from anywhere. Payload: { type: 'link' | 'text' | 'asset', url, title, note, archived, favourited, source }, without the fields that aren't set. Stop it, or change its title, note, archived or favourited. | `{ title?: string, note?: string, archived?: boolean, favourited?: boolean }` | `bookmarks:readwrite` |

## Trying a feature

Karakeep has a developer mode: `graft try` installs your feature on a fresh copy of Karakeep with sample data, runs the steps you give it, and shows what happened. Nothing there touches anyone's real data. Try every change before you hand the feature over.

- `graft new my-feature.js` writes the template above to a new file, ready to try.
- `graft try` lists Karakeep's own steps (such as a sync) and an overview of its sample data.
- `graft try my-feature.js` installs it and lists its commands and events.
- `graft try my-feature.js "Do the thing" '{"note":"hi"}'` runs a command with JSON input. A command named this way must come right after the file; anywhere else, use `--run`.
- `--run "Command" ['{...}']` runs another command. Steps run in the order given, all on the same sample data, so one run can set up, act and check.
- `--call bookmarks.list ['{...}']` calls one of Karakeep's capabilities as the sample user would in Karakeep itself, with no grant or approval. Use it to look at the sample data, or set it up, before and after your feature's steps. Your feature still lists every capability it calls in `needs`.
- `--emit <event> ['{...}']` sends one of Karakeep's events.
- `--before <hook> ['{...}']` asks your before hook, as in `--before bookmark.create`.
- `--tick 2027-01-01,2027-01-02T21` moves the clock to 09:00 (or the hour given) of each day, in the sample user's time zone, and fires the scheduled events that are due.
- `--approve` says yes, as the user would, to calls waiting for approval, then runs the command again with the same input; `--deny` says no.

The output shows each step's result, the sample data after the run, your feature's log and every call it made, and ends with `OK` or `FAILED`. The exit code is 1 if anything failed, even a step whose error you meant to test: read the error to check it. Every run starts fresh, so ids differ between runs: pass names, not ids, from one run to the next. The sample user grants every scope (`"*"`), which never includes network domains or secrets: add them, as in `--grant "*,net:<domain>,secret:<name>"`. `--json` prints the same report as JSON, and `--give-back "why"` prints your feature as a proposal for Karakeep's maintainers. Run `graft` as `npx graft` in a Node app and `python -m graft` in a Python one, in the folder with Karakeep's `graft.dev.js` or `graft.dev.py`.

## Installing

The person installing your feature grants the scopes it needs, for example: `["bookmarks:read"]`.
Ask only for what you use.
