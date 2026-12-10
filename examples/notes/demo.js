import { readFile, writeFile } from "node:fs/promises";
import { notes } from "./app.js";

const here = new URL(".", import.meta.url);
const read = (file) => readFile(new URL(file, here), "utf8");

await writeFile(new URL("GRAFT.md", here), notes.describe());
await writeFile(new URL("graft.json", here), JSON.stringify(notes.contract, null, 2) + "\n");
console.log("Wrote examples/notes/GRAFT.md (for agents) and graft.json (for tools).\n");

console.log("— Ana installs TODO tagger, granting notes:read, notes:write and ai");
const tagger = await notes.install(await read("features/todo-tagger.js"), {
  user: "ana",
  grant: ["notes:read", "notes:write", "ai"],
});
console.log("  commands in Ana's palette:", notes.commands("ana").map((c) => c.command));
console.log("  Show my TODOs →", await tagger.run("Show my TODOs"));

const launch = { id: "n1", title: "Launch plan", body: "TODO book venue. Ship the beta on Friday. TODO email press." };
const [delivery] = await notes.emit("note.saved", launch, { user: "ana" });
console.log("  note.saved →", delivery.result.title);
console.log("  feature log:", tagger.logs.map((l) => l.text));

console.log("\n— Ana installs Nosy, granting only notes:read");
const nosy = await notes.install(await read("features/nosy.js"), { user: "ana", grant: ["notes:read"] });
for (const command of nosy.commands) {
  try {
    const result = await nosy.run(command);
    console.log(`  ✗ ${command}: succeeded?!`, result);
  } catch (error) {
    console.log(`  ✓ ${command}: blocked — ${error.message}`);
  }
}

console.log("\n— Installs that should be refused");
for (const [label, source, options] of [
  ["Tagger without notes:write", await read("features/todo-tagger.js"), { user: "ana", grant: ["notes:read", "ai"] }],
  ["Bo granting everything (ai is Pro-only)", await read("features/todo-tagger.js"), { user: "bo", grant: ["*"] }],
]) {
  try {
    await notes.install(source, options);
    console.log(`  ✗ ${label}: installed?!`);
  } catch (error) {
    console.log(`  ✓ ${label}: refused — ${error.message}`);
  }
}

console.log("\n— Audit log");
for (const e of notes.auditLog.slice(-6)) {
  console.log(`  ${e.ok ? "ok  " : "FAIL"} ${e.user} · ${e.feature} · ${e.capability}${e.error ? " — " + e.error : ""}`);
}

tagger.uninstall();
nosy.uninstall();
