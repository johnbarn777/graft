import { renderShape } from "./shape.js";
import { isSchema, renderBelow, renderCell, SCHEMA_NOTE, summaryOf } from "./schema-text.js";

/** The first one a new feature should use: one that isn't deprecated, if there is any. */
export const current = (list) => list.find((x) => !x.deprecated) ?? list[0];

const note = (x) => (x.deprecated ? ` **Deprecated:** ${cell(x.deprecated)}` : "");

/** Text for one cell of a table: on one line, with its `|` escaped. */
const cell = (text) => text.trim().replace(/\s*\n\s*/g, " ").replace(/\\?\|/g, "\\|");

/** Render a surface's contract as GRAFT.md: the whole API, for people and coding agents. */
export function renderGuide(contract, extend = null) {
  const extending = extend?.name ?? null;
  const appCapabilities = extend?.capabilities ?? [];
  const appNetwork = extend?.network ?? [];
  const appSecrets = extend?.secrets ?? [];
  const { name, about, version, spec, capabilities, events, builtins, network, secrets = [], before = [], limits = null } = contract;
  const example = current(capabilities);
  const exampleEvent = current(events.filter((e) => !e.name.startsWith("every.")));
  const anyDeprecated = [...capabilities, ...events, ...before].some((x) => x.deprecated);
  const exampleCall = example ? `await graft.${example.name}(${Object.keys(summaryOf(example.input)).length ? "{ /* … */ }" : ""})` : "null";
  const exampleScopes = example ? [example.scope] : [];
  const hostEvents = events.filter((e) => !e.name.startsWith("every."));
  const timeEvents = events.filter((e) => e.name.startsWith("every."));
  const hasNet = builtins.some((b) => b.name === "net.fetch");
  const row = (b) => `| \`graft.${b.name}\` | ${cell(b.does)} | ${renderShape(b.input)} |`;
  const approved = capabilities.filter((c) => c.approval);
  const tryCmd = extending ? "graft try --extensions" : "graft try";
  const home = extending ?? name;

  return `# Building features for ${name}

${about ? about + "\n\n" : ""}This file is the complete contract for writing features on ${name} (surface version ${version}, ${spec}).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

\`\`\`js
export const name = "My feature";

// Every ${name} capability you call must be listed here. Built-ins (time, storage${hasNet ? ", net" : ""}) need no listing.
export const needs = [${example ? `"${example.name}"` : ""}];
${hasNet ? `\n// Domains you call with graft.net.fetch. The user must grant each one as "net:<domain>".\nexport const network = ["${network[0]}"];\n` : ""}${secrets.length ? `\n// Keys the user stored with ${name}, which it adds to your requests. You never see them.\n// The user must grant each one as "secret:<name>". Remove this line if you use none.\nexport const secrets = ["${secrets[0].name}"];\n` : ""}
// Commands appear in ${name}'s UI. Declare each one's input with the capability input types:
// ${name} shows a form for it, and refuses input that doesn't fit before run is called.
export const commands = {
  "Do the thing": {
    does: "One sentence the user sees next to the command.",
    input: { note: "string?" },
    run: async (input) => {
      const result = ${exampleCall};
      return result;
    },
  },
};

// Event handlers run when something happens in ${name}.
export const on = {${exampleEvent ? `\n  "${exampleEvent.name}": async (payload) => {\n    console.log("got", payload);\n  },\n` : ""}};
\`\`\`

## Rules

- Call ${name} only through the global \`graft\` object: \`graft.<capability>(input)\`, or \`graft.call("<capability>", input)\`.
- Every ${name} capability you call must be in \`needs\`, and its scope must be granted at install.
- Capabilities are async: always \`await\` them. Inputs and results are plain JSON.
- A command is \`{ does, input, run }\`, or just an async function, which takes any input. Declare \`input\` whenever the command takes one: unknown, missing or mistyped fields are refused, and the error names the field.
- When a command has nothing to do (it already ran, or there's nothing to undo), return a message saying so. Throw only when the user has to change something, and say what.
- What a command returns is shown to the user. Return a short text, or a list of flat objects, which reads as a table.
- There is no \`fetch\`, \`require\`, \`import\`, file system, or timers. ${hasNet ? "For the network, use `graft.net.fetch` with domains you declare in `network`." : "There is no network access on this surface."}
- For the current date and hour, use \`graft.time.now()\`: the sandbox's own clock may not be in the user's time zone.
- There is no \`Intl\`, and \`toLocaleString\` doesn't localize: format numbers and dates yourself.
- To remember things between runs (settings, learned data), use \`graft.storage\`, not ${name}'s own data. Keys are 1–200 characters: letters, digits, \`.\`, \`_\`, \`:\` and \`-\`.
- \`console.log\` writes to the feature's log.
- ${limits ? `Each command or event handler may run ${limits.ms / 1000} s, use ${limits.memoryMB} MB and make ${limits.calls} calls (${name} may set other limits for a feature).` : "Each command or event handler has a time and memory limit."}
- Your feature acts as the user who installed it, and sees only what they can see.
- When several features handle the same event, they run one at a time, in install order. A feature isn't told of changes it made itself, or caused.${anyDeprecated ? `\n- Don't use anything marked **Deprecated** below: it still works, but goes away in a later version. Use what its note says.` : ""}

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
${capabilities.map((c) => `| \`graft.${c.name}\` | ${cell(c.does)}${note(c)}${c.approval ? " **Needs the user's approval each time.**" : ""} | ${renderCell(c.input)} | \`${c.scope}\` |`).join("\n") || "| — | This surface has no capabilities yet. | | |"}

Input types: \`string\`, \`number\`, \`boolean\`, \`object\`, \`array\`, \`any\`. A \`?\` marks an optional field. Unknown fields are rejected.${capabilities.some((c) => isSchema(c.input)) ? SCHEMA_NOTE : ""}
${renderBelow(capabilities, "graft.")}${approved.length ? `
**Approval:** ${approved.map((c) => `\`graft.${c.name}\``).join(", ")} ${approved.length > 1 ? "need" : "needs"} the user's yes for each call. A call doesn't wait for it: the first one throws an error containing "waiting for approval", and nothing happens. The user is shown the call and its input. Let that error end your command; if you catch it to undo an earlier step, throw it again. Once they approve, running the same command with the same input makes the same call go through, once. A call from an event handler asks too, but the handler isn't run again, so its yes is used only when a command makes the same call. If they say no, the call throws an error containing "said no": don't make that call again.
` : ""}
## Built-ins

Available to every feature, with no \`needs\` entry.

| Call | What it does | Input |
| --- | --- | --- |
${builtins.map(row).join("\n")}
${hasNet ? `\n**Network:** ${name} allows ${network.map((d) => `\`${d}\``).join(", ")}. Only HTTPS on the default port. Cookies are never sent, responses are capped at 1 MB, and redirects are returned rather than followed. Network access is never granted by "*": the user grants each domain.\n` : ""}${secrets.length ? `\n**Secrets:** keys the user stores with ${name}. List the ones you use in \`secrets\`, and pass \`secret: "<name>"\` to \`graft.net.fetch\`: ${name} adds the key to that request, in the header below, and only for the secret's own domain. Don't set that header yourself. Your feature never sees the key: if a response repeats it, it reads \`[secret]\`. If the user hasn't stored it yet, \`graft.net.fetch\` throws an error that says so, and nothing is sent. The user grants each secret as \`"secret:<name>"\`, never by "*".\n\n| Secret | What it is | Sent only to | Header |\n| --- | --- | --- | --- |\n${secrets.map((s) => `| \`${s.name}\` | ${cell(s.does)} | \`${s.domain}\` | \`${s.header}\` |`).join("\n")}\n` : ""}
## Events

${hostEvents.length ? `| Event | What it means |\n| --- | --- |\n${hostEvents.map((e) => `| \`${e.name}\` | ${cell(e.means)}${note(e)} |`).join("\n")}` : "This surface has no app events yet."}
${timeEvents.length ? `\n**Scheduled events** run without anyone using the app. A period missed while the app was down fires once, not once per missed period: compare \`previous\` with the current period to catch up. Delivery is at most once: a handler that fails is not retried, so keep track of finished work in \`graft.storage\`.\n\n| Event | When |\n| --- | --- |\n${timeEvents.map((e) => `| \`${e.name}\` | ${cell(e.means)} |`).join("\n")}\n` : ""}${before.length ? `
## Before hooks

These run before ${name} does something, and can stop it or change it. Add a handler to \`on\` under the name below; the user must grant its scope (no \`needs\` entry). Return nothing to let it go ahead, \`{ veto: "why" }\` to stop it (features after yours don't run; only the first 500 characters of "why" are kept, so put the fix first), or \`{ change: { ... } }\` with new values for the fields under "Can change". A value you give replaces the old one whole: to change one item in a list, return the full list. ${name} checks a change like any input: other fields, unknown fields or wrong types make it ignore your answer, and so does a handler that fails. Handlers run one at a time, in install order, and each sees the changes made before it. Keep them quick: ${name} is waiting.

| Handler | What is about to happen | Can change | Scope |
| --- | --- | --- | --- |
${before.map((h) => `| \`before.${h.name}\` | ${cell(h.means)}${note(h)} | ${h.changes ? renderShape(h.changes) : "nothing (veto only)"} | \`${h.scope}\` |`).join("\n")}
` : ""}${appCapabilities.length ? `
## Capabilities in ${extending}

Features installed in ${extending} call these. \`before.feature.install\` names the ones a feature needs, each with its scope and effect, and each audit entry names the one called. A feature you install with \`--install\` lists the ones it calls in \`needs\`, like any ${extending} feature.

${appNetwork.length ? `Features in ${extending} may use these network domains, granted as \`net:<domain>\`: ${appNetwork.join(", ")}.` : `Features in ${extending} can't use the network.`}${appSecrets.length ? ` Secrets ${extending} adds for them: ${appSecrets.map((s) => `\`${s.name}\` (to ${s.domain})`).join(", ")}.` : ""} ${extending} refuses a feature that asks for others before your check sees it.

| Capability | Does | Scope | Effect | Input |
| --- | --- | --- | --- | --- |
${appCapabilities.map((c) => `| \`${c.name}\` | ${cell(c.does)}${note(c)} | \`${c.scope}\` | ${c.effect} | ${renderCell(c.input)} |`).join("\n")}
${renderBelow(appCapabilities)}` : ""}${contract.devMode ? `
## Trying a feature

${extending ? `${extending} has a developer mode, and \`graft try --extensions\` tries extensions in it: it installs yours on Graft's surface over a fresh copy of ${extending} with sample data, as ${extending}'s owner, runs the steps you give it, and shows what happened. Nothing there touches anyone's real data. Try every change before you hand the extension over.` : `${name} has a developer mode: \`graft try\` installs your feature on a fresh copy of ${name} with sample data, runs the steps you give it, and shows what happened. Nothing there touches anyone's real data. Try every change before you hand the feature over.`}

- \`${extending ? "graft new --extensions" : "graft new"} my-feature.js\` writes the template above to a new file, ready to try.
- \`${tryCmd}\` lists ${extending ? `the steps you can use (${extending}'s own, such as a sync, and two for extensions) and an overview of ${extending}'s sample data` : `${name}'s own steps (such as a sync) and an overview of its sample data`}.
- \`${tryCmd} my-feature.js\` installs it and lists its commands and events.
- \`${tryCmd} my-feature.js "Do the thing" '{"note":"hi"}'\` runs a command with JSON input. A command named this way must come right after the file; anywhere else, use \`--run\`.
- \`--run "Command" ['{...}']\` runs another command. Steps run in the order given, all on the same sample data, so one run can set up, act and check.
${extending ? `- \`--install '{"file":"other.js"}'\` installs a feature in ${extending} for its sample user (the user its audit entries name), so your \`before.feature.install\` handler runs: the step shows whether it was installed or refused, and each check's answer. Pass the code as \`"source"\` instead of a file, and \`"grant"\` (default \`["*"]\`) or \`"origin"\` as the person installing it would.
- \`--app-run '{"command":"Do the thing","input":{}}'\` runs a command of a feature \`--install\` installed, as the sample user. Its calls go to \`audit.written\`, and each step shows what reached your extension.
` : ""}${example ? `- \`--call ${example.name} ['{...}']\` calls one of ${name}'s capabilities as the sample user would in ${name} itself, with no grant or approval. Use it to look at the sample data, or set it up.\n` : ""}${hostEvents.length ? `- \`--emit <event> ['{...}']\` sends one of ${name}'s events.\n` : ""}${before.length ? `- \`--before <hook> ['{...}']\` asks your before hook, as in \`--before ${before[0].name}\`.\n` : ""}${extending ? `- \`--tick 2027-01-02T21\` moves the clock, ${extending}'s and Graft's, to 09:00 (or the hour given) of that day, and the steps after it run then: use it to check what your extension does a day later. \`time.now\` gives it in UTC and in the sample user's time zone.\n` : timeEvents.length ? `- \`--tick 2027-01-01,2027-01-02T21\` moves the clock to 09:00 (or the hour given) of each day, in the sample user's time zone, and fires the scheduled events that are due. \`--zone Europe/London\` gives them another zone, to try days its clocks change.\n` : ""}${approved.length ? `- \`--approve\` says yes, as the user would, to calls waiting for approval, then runs the command again with the same input; \`--deny\` says no.\n` : ""}
The output shows each step's result, the sample data after the run, your feature's log and every call it made, and ends with \`OK\` or \`FAILED\`. The exit code is 1 if anything failed, even a step whose error you meant to test: read the error to check it. Every run starts fresh, so ids differ between runs: in a step's JSON, write \`"$step1.id"\` for the \`id\` in what step 1 returned, or \`"$step1.0.id"\` if that's a list. The sample user grants every scope (\`"*"\`), which never includes network domains or secrets: add them, as in \`--grant "*,net:<domain>,secret:<name>"\`. \`--json\` prints the same report as JSON, and \`--give-back "why"\` prints your feature as a proposal for ${name}'s maintainers. Run \`graft\` as \`npx graft\` in a Node app and \`python -m graft\` in a Python one, in the folder with ${home}'s \`graft.dev.js\` or \`graft.dev.py\`.
` : ""}
## Installing

The person installing your feature grants the scopes it needs${exampleScopes.length ? `, for example: \`${JSON.stringify(exampleScopes)}\`` : ""}${hasNet ? `, plus \`"net:<domain>"\` for each network domain` : ""}${secrets.length ? ` and \`"secret:<name>"\` for each secret` : ""}.
Ask only for what you use.
`;
}
