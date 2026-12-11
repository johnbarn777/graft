// Developer mode: try a feature against a fresh copy of the sample budget.
// Built for agents: every run starts from the same data, and the output says
// what happened, what the feature called, and what went wrong.
//
//   node try.js                                    write GRAFT.md, list sample accounts
//   node try.js features/x.js                      install it, list its commands and events
//   node try.js features/x.js "Command" '{"a":1}'  run a command with JSON input
//   node try.js features/x.js --sync               run a bank sync: before.transactions.import, then transactions.imported
//   node try.js features/x.js "Setup" '{...}' --sync-after   run a command, then a bank sync (to see what the command set up)
//   node try.js features/x.js --tick 2027-01-01,2027-02-01   then let time pass: move the clock to each day
//                                                            and fire the scheduled events that are due
//   node try.js features/x.js "Setup" '{...}' --tick 2027-01-01 --after "Status" '{...}'   run "Status" (input optional) once time has passed
//   order within one run: --sync, then the command, then --sync-after, then --tick, then --after
//   --tick days run at 09:00 in the sample user's time zone (Pacific/Pago_Pago); add an hour for another time: 2027-01-01T21
//   ntfy.sh is simulated: notifications are printed with ntfy's answer, not sent. A sample ntfy token is stored.
//   Every run starts from a fresh copy of the sample budget, so ids differ between runs: pass names, not ids, from one run to the next.
//   node try.js with no feature also rewrites GRAFT.md from the surface.
//   Calls marked "Needs the user's approval each time" in GRAFT.md wait for a yes: the output lists them.
//   --approve says yes as the user would, then runs the same command again with the same input (up to 5 times).
//   --deny says no as the user would, then runs the same command again once, so you see what the feature does with a no.
//   An event handler isn't run again: a yes is only used by a command that makes the same call again.
//   Exit code 1 if anything failed: install, a command, a before hook, an event handler or a notification.
//   flags, anywhere: --grant scope,scope (default "*": every scope, never network or secrets; add them: --grant "*,net:ntfy.sh,secret:ntfy")   --give-back ["why"] --request <issue url> (print a proposal for maintainers)
import { readFile, writeFile } from "node:fs/promises";
import { openActual, USER, atUserTime } from "./host.js";

const args = process.argv.slice(2);
const flag = (name, takesValue) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = takesValue && args[i + 1] && !args[i + 1].startsWith("--") ? args.splice(i + 1, 1)[0] : true;
  args.splice(i, 1);
  return value;
};
const afterAt = args.indexOf("--after");
const afterInput = afterAt !== -1 && args[afterAt + 2]?.startsWith("{") ? args.splice(afterAt + 2, 1)[0] : undefined;
const grantFlag = flag("--grant", true);
const syncAfter = flag("--sync-after", false);
const sync = flag("--sync", false);
const giveBack = flag("--give-back", true);
const request = flag("--request", true);
const tick = flag("--tick", true);
const after = flag("--after", true);
const approve = flag("--approve", false);
const deny = flag("--deny", false);
if (approve && deny) throw new Error("Pass --approve or --deny, not both.");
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
    const bankSync = async () => {
      const { before, changes, vetoed, ignoredChange, imported, deliveries } = await app.bankSync();
      if (before.length) show("Before import", before);
      if (changes?.length) show("Changed before import (by imported_id)", changes);
      if (vetoed) show("Import vetoed", vetoed);
      if (ignoredChange) show("Changes to the import were ignored", ignoredChange);
      show("Bank sync imported", imported);
      show("Event deliveries", deliveries);
      if (deliveries.some((d) => !d.ok) || before.some((d) => !d.ok) || ignoredChange) exitCode = 1;
    };
    const waiting = () => graft.approvals(USER).filter((a) => a.status === "waiting");
    const runCommand = async (name, input, label) => {
      for (let round = 0; ; round++) {
        try {
          show(`Result of "${name}"${label}`, await feature.run(name, input));
          return;
        } catch (error) {
          show(`"${name}" failed${label}`, error.message);
          if (!(approve || (deny && round === 0)) || !waiting().length || round === 5) {
            exitCode = 1;
            return;
          }
          if (deny) show("Refused, as the user would (--deny); running it again", waiting().map((a) => graft.deny(a.id)).map(({ capability, input }) => ({ capability, input })));
          else show("Approved, as the user would (--approve); running it again", waiting().map((a) => graft.approve(a.id)).map(({ capability, input }) => ({ capability, input })));
        }
      }
    };
    if (sync) await bankSync();
    if (command) await runCommand(command, json ? JSON.parse(json) : {}, "");
    if (syncAfter) await bankSync();
    if (typeof tick === "string") {
      for (const when of tick.split(",")) {
        const [day, hour = "09"] = when.split("T");
        const at = atUserTime(day, Number(hour));
        graft.now = () => at;
        const fired = await graft.tick();
        show(`Scheduled events on ${day} at ${hour.padStart(2, "0")}:00 (user's time)`, fired);
        if (fired.some((d) => !d.ok)) exitCode = 1;
      }
    }
    if (typeof after === "string") await runCommand(after, afterInput ? JSON.parse(afterInput) : {}, typeof tick === "string" ? " (after time passed)" : " (--after)");
    if (waiting().length) {
      show("Waiting for the user's approval", waiting().map(({ capability, input }) => ({ capability, input })));
      console.log(command || typeof after === "string"
        ? (approve || deny ? "Only a command that makes the same call again uses an answer." : "Add --approve (or --deny) to answer as the user and run the command again.")
        : "An event handler isn't run again: add a command that makes the same call, with --approve or --deny, to see the answer used.");
    }
    if (app.sent.length) {
      show("Notifications to ntfy.sh (simulated)", app.sent.map(({ url, headers, body, authorized, status }) => ({
        url, status: status < 400 ? `${status}, delivered` : `${status}, refused`,
        headers: { ...headers, ...(headers.authorization && { authorization: authorized ? "Bearer <your ntfy token, added by Actual>" : "(not your token)" }) }, body,
      })));
      if (app.sent.some((n) => n.status >= 400)) exitCode = 1;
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
