export const name = "Clear out";

export const needs = ["notes.list", "notes.delete"];

export const commands = {
  "List my notes": {
    does: "Shows each note's id, title and length.",
    run: async () => (await graft.notes.list()).map(({ id, title, body }) => ({ id, title, characters: body.length })),
  },
  "Delete a note": {
    does: "Deletes one note, once you say yes.",
    input: { id: "string" },
    run: async ({ id }) => {
      await graft.notes.delete({ id });
      return `Deleted ${id}.`;
    },
  },
};
