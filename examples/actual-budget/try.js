// Developer mode: try a feature against a fresh copy of the sample budget.
// Built for agents: every run starts from the same data, and the output says
// what happened, what the feature called, and what went wrong.
//
//   node try.js                                    write GRAFT.md, list sample accounts
//   node try.js features/x.js                      install it, list its commands and events
//   node try.js features/x.js "Command" '{"a":1}'  run a command with JSON input
//   node try.js features/x.js --sync               run a bank sync, deliver transactions.imported
//   node try.js features/x.js --tick 2027-01-01,2027-02-01   then let time pass: move the clock to each day
//                                                            and fire the scheduled events that are due
//   node try.js features/x.js "Setup" '{...}' --tick 2027-01-01 --after "Status"   run "Status" once time has passed
//   order within one run: --sync, then the command, then --tick, then --after
//   flags, anywhere: --grant scope,scope (default: every scope)   --give-back ["why"] --request <issue url> (print a proposal for maintainers)
import { readFile, writeFile } from "node:fs/promises";
import { openActual, USER } from "./host.js";

const args = process.argv.slice(2);
const flag = (name, takesValue) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = takesValue && args[i + 1] && !args[i + 1].startsWith("--") ? args.splice(i + 1, 1)[0] : true;
  args.splice(i, 1);
  return value;
};
const grantFlag = flag("--grant", true);
const sync = flag("--sync", false);
const giveBack = flag("--give-back", true);
const request = flag("--request", true);
const tick = flag("--tick", true);
const after = flag("--after", true);
const [file, command, json] = args;
const show = (label, value) => console.log(`\n## ${label}\n` + (typeof value === "string" ? value : JSON.stringify(value, null, 2)));

const app = await openActual();
let exitCode = 0;
try {
  const { graft } = app;
  if (!file) {
    await writeFile(new URL("GRAFT.md", import.meta.url), graft.describe());
    console.log("Wrote GRAFT.md.");
    show("Sample accounts", (await graft.capabilities["accounts.list"].run({}, { user: USER })).map(({ id, name, offBudget, balance }) => ({ id, name, offBudget, balance })));
  } else {
    const grant = typeof grantFlag === "string" ? grantFlag.split(",") : ["*"];
    const feature = await graft.install(await readFile(file, "utf8"), { user: USER, grant });
    console.log(`Installed "${feature.name}" (needs: ${feature.needs.join(", ") || "nothing"})`);
    const commands = graft.commands(USER).filter((c) => c.id === feature.id);
    console.log(`Commands: ${commands.map((c) => JSON.stringify(c.command) + (c.input ? ` takes ${JSON.stringify(c.input)}` : "")).join(", ") || "none"}`);
    console.log(`Events: ${feature.on.join(", ") || "none"}`);

    const before = graft.auditLog.length;
    if (sync) {
      const { before, vetoed, ignoredChange, imported, deliveries } = await app.bankSync();
      if (before.length) show("Before import", before);
      if (vetoed) show("Import vetoed", vetoed);
      if (ignoredChange) show("Changes to the import were ignored", ignoredChange);
      show("Bank sync imported", imported);
      show("Event deliveries", deliveries);
      if (deliveries.some((d) => !d.ok) || before.some((d) => !d.ok) || ignoredChange) exitCode = 1;
    }
    if (command) {
      try {
        show(`Result of "${command}"`, await feature.run(command, json ? JSON.parse(json) : {}));
      } catch (error) {
        show(`"${command}" failed`, error.message);
        exitCode = 1;
      }
    }
    if (typeof tick === "string") {
      for (const day of tick.split(",")) {
        const [y, m, d] = day.split("-").map(Number);
        const at = new Date(y, m - 1, d, 9);
        graft.now = () => at;
        show(`Scheduled events on ${day}`, await graft.tick());
      }
    }
    if (typeof after === "string") {
      try {
        show(`Result of "${after}" (after time passed)`, await feature.run(after, {}));
      } catch (error) {
        show(`"${after}" failed`, error.message);
        exitCode = 1;
      }
    }
    if (feature.logs.length) show("Feature log", feature.logs.map((l) => `${l.level}: ${l.text}`).join("\n"));
    const calls = graft.auditLog.slice(before);
    if (calls.length) show("Capability calls", calls.map((e) => `${e.ok ? "ok  " : "FAIL"} ${e.capability} (${e.ms}ms)${e.error ? " — " + e.error : ""}`).join("\n"));
    if (giveBack) show("Give back", feature.giveBack({ why: typeof giveBack === "string" ? giveBack : undefined, request: typeof request === "string" ? request : undefined }));
  }
} catch (error) {
  console.error(`\n## Error\n${error.message}`);
  exitCode = 1;
} finally {
  await app.close();
}
process.exit(exitCode);
