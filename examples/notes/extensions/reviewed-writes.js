// An extension on Graft's own surface for Notes: a feature that changes notes must come from the team's
// reviewed repository. Try it with: graft try --extensions extensions/reviewed-writes.js --install '{"file":"features/todo-tagger.js"}'
export const name = "Reviewed writes";

const REVIEWED = "https://github.com/acme/notes-features/";

export const on = {
  "before.feature.install": (p) => {
    const writes = p.needs.filter((n) => n.effect !== "read").map((n) => n.capability);
    if (!writes.length || (p.origin ?? "").startsWith(REVIEWED)) return;
    return { veto: `It changes notes (${writes.join(", ")}), so it must come from ${REVIEWED}. Get it reviewed there, then install it with that origin.` };
  },
};
