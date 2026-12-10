// What a user (or their coding agent) writes, using only GRAFT.md.
export const name = "TODO tagger";

export const needs = ["notes.list", "notes.update", "ai.summarize"];

export const commands = {
  "Show my TODOs": async () => {
    const notes = await graft.notes.list();
    return notes.flatMap((note) =>
      (note.body.match(/TODO [^.]+/g) ?? []).map((todo) => ({ note: note.title, todo: todo.slice(5) })),
    );
  },
};

export const on = {
  "note.saved": async (note) => {
    if (!note.body.includes("TODO") || note.title.startsWith("☐")) return;
    const summary = await graft.ai.summarize({ text: note.body });
    console.log("tagged", note.title, "-", summary);
    return graft.notes.update({ id: note.id, title: "☐ " + note.title });
  },
};
