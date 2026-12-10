/** Render a surface's contract as GRAFT.md: the whole API, for people and coding agents. */
export function renderGuide(contract, renderShape) {
  const { name, about, version, capabilities, events } = contract;
  const example = capabilities[0];
  const exampleCall = example ? `await graft.${example.name}(${Object.keys(example.input).length ? "{ /* … */ }" : ""})` : "null";
  const exampleScopes = example ? [example.scope] : [];

  return `# Building features for ${name}

${about ? about + "\n\n" : ""}This file is the complete contract for writing features on ${name} (surface version ${version}).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

\`\`\`js
export const name = "My feature";

// Every capability you call must be listed here.
export const needs = [${example ? `"${example.name}"` : ""}];

// Commands appear in ${name}'s UI. Each receives an input object and may return JSON.
export const commands = {
  "Do the thing": async (input) => {
    const result = ${exampleCall};
    return result;
  },
};

// Event handlers run when something happens in ${name}.
export const on = {${events[0] ? `\n  "${events[0].name}": async (payload) => {\n    console.log("got", payload);\n  },\n` : ""}};
\`\`\`

## Rules

- Call ${name} only through the global \`graft\` object: \`graft.<capability>(input)\`, or \`graft.call("<capability>", input)\`.
- Every capability you call must be in \`needs\`, and its scope must be granted at install.
- Capabilities are async: always \`await\` them. Inputs and results are plain JSON.
- There is no \`fetch\`, \`require\`, \`import\`, file system, or timers. Only \`graft\` and standard JavaScript.
- \`console.log\` works; output goes to the feature's log.
- Each command or event handler has a time and memory limit. Keep work small.
- Your feature acts as the user who installed it, and sees only what they can see.

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
${capabilities.map((c) => `| \`graft.${c.name}\` | ${c.does} | ${renderShape(c.input)} | \`${c.scope}\` |`).join("\n") || "| — | This surface has no capabilities yet. | | |"}

Input types: \`string\`, \`number\`, \`boolean\`, \`object\`, \`array\`, \`any\`. A \`?\` marks an optional field. Unknown fields are rejected.

## Events

${events.length ? `| Event | What it means |\n| --- | --- |\n${events.map((e) => `| \`${e.name}\` | ${e.means} |`).join("\n")}` : "This surface has no events yet."}

## Installing

The person installing your feature grants the scopes it needs${exampleScopes.length ? `, for example: \`${JSON.stringify(exampleScopes)}\`` : ""}.
Ask only for what you use.
`;
}
