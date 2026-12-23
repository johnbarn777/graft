// A stand-in for a company's product: a notes app with private data and a
// "proprietary" summarizer. Everything above the surface stays private.
import { surface } from "../../src/index.js";

export const sampleNotes = () => new Map([
  ["ana", [
    { id: "n1", title: "Launch plan", body: "TODO book venue. Ship the beta on Friday. TODO email press." },
    { id: "n2", title: "Groceries", body: "Eggs, rice, coffee." },
  ]],
  ["bo", [{ id: "n3", title: "Bo's secret", body: "Only Bo should ever see this." }]],
]);

const proUsers = new Set(["ana"]);

function proprietarySummarize(text) {
  const first = text.split(/(?<=\.)\s/)[0];
  return first.length > 80 ? first.slice(0, 77) + "..." : first;
}

export const notesSurface = (db, options = {}) => surface({
  name: "Notes",
  about: "A simple notes app. Each user has their own notes, each with an id, a title and a body.",
  version: "1.0.0",
  capabilities: {
    "notes.list": {
      does: "List the user's notes.",
      scope: "notes:read",
      effect: "read",
      run: (_, { user }) => db.get(user) ?? [],
    },
    "notes.get": {
      does: "Get one note by id.",
      scope: "notes:read",
      effect: "read",
      input: { id: "string" },
      run: ({ id }, { user }) => {
        const note = (db.get(user) ?? []).find((n) => n.id === id);
        if (!note) throw new Error(`No note "${id}"`);
        return note;
      },
    },
    "notes.update": {
      does: "Change a note's title and/or body. Returns the updated note.",
      scope: "notes:write",
      input: { id: "string", title: "string?", body: "string?" },
      run: ({ id, ...change }, { user }) => {
        const note = (db.get(user) ?? []).find((n) => n.id === id);
        if (!note) throw new Error(`No note "${id}"`);
        return Object.assign(note, change);
      },
    },
    "notes.delete": {
      does: "Delete a note for good.",
      scope: "notes:write",
      effect: "destructive",
      input: { id: "string" },
      run: ({ id }, { user }) => {
        const mine = db.get(user) ?? [];
        const at = mine.findIndex((n) => n.id === id);
        if (at < 0) throw new Error(`No note "${id}"`);
        mine.splice(at, 1);
      },
    },
    "ai.summarize": {
      does: "Summarize text in one line using Notes' own model.",
      scope: "ai",
      effect: "read",
      input: { text: "string" },
      run: ({ text }) => proprietarySummarize(text),
    },
  },
  events: {
    "note.saved": "The user saved a note. Payload: `{ id, title, body }`.",
  },
  // Company policy: the proprietary AI model is a Pro feature.
  canGrant: (user, scope) => scope !== "ai" || proUsers.has(user),
  // Graft's own surface, for whoever runs Notes: extensions such as extensions/reviewed-writes.js.
  extensions: { user: "admin" },
  // Developer mode (graft try): a fresh copy of the app on its own sample notes, as Ana.
  devMode: () => {
    const sample = sampleNotes();
    return { surface: notesSurface(sample), user: "ana", show: () => ({ "Ana's notes": sample.get("ana") }) };
  },
  ...options,
});

export const notes = notesSurface(sampleNotes());
