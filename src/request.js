// An install request as Markdown, for the person who decides. The feature's name, the reason and the steps it was
// tried with are the agent's own words, so they are kept to one plain line each, with no links, HTML or code of their
// own: they can't pass for Graft's text, also where a host renders it.

import { triedLine } from "./versions.js";

/** The most commands a request lists by name, so that none push the rest of it out of sight. */
const COMMANDS = 50;

/** Characters that show nothing or reorder text: Unicode's format characters, and marks that join or hide others. */
const HIDDEN = /[\u00ad\u034f\u061c\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/** Characters that look like a space but aren't one, so they could pad a line out to look like several. */
const BLANK = /[\u115f\u1160\u2800\u3164\uffa0]/g;

/** The agent's words on one line, without control characters, the ones that reorder text, or ones that show nothing. */
export const plain = (text) => String(text).toWellFormed().replace(HIDDEN, "").replace(BLANK, " ").replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();

const clip = (text, max) => (text.length > max ? text.slice(0, max) + "…" : text);

/**
 * The same for Markdown, up to `max` characters: shown as written, never as a link, an image, HTML, an entity or
 * code. Bare addresses are escaped too, since GitHub's Markdown makes links of them.
 */
const words = (text, max = 100) => clip(plain(text), max).replace(/[\\`[<&@]/g, "\\$&").replace(/:\/\//g, ":\\/\\/").replace(/\b(www)\./gi, "$1\\.");

/** A line of code for Markdown, in a fence longer than any run of backticks in it. */
function code(text) {
  const line = clip(plain(text), 1000);
  const fence = "`".repeat(1 + Math.max(0, ...(line.match(/`+/g) ?? []).map((run) => run.length)));
  return fence.length === 1 ? `\`${line}\`` : `${fence} ${line} ${fence}`;
}

function render(contract, request, { intro, replaces, ending }) {
  const caps = new Map(contract.capabilities.map((c) => [c.name, c]));
  const hooks = new Map(contract.before.map((h) => [h.name, h]));
  const secrets = new Map(contract.secrets.map((s) => [s.name, s]));
  const lines = (scope) => {
    if (scope.startsWith("net:")) return [`- \`${scope}\`: sends requests to ${scope.slice(4)}`];
    if (scope.startsWith("secret:")) return [`- \`${scope}\`: has ${contract.name} add your ${scope.slice(7)} key to its requests${secrets.has(scope.slice(7)) ? ` to ${secrets.get(scope.slice(7)).domain}` : ""}; it never sees the key`];
    const calls = request.needs.filter((n) => caps.get(n)?.scope === scope).map((n) => {
      const c = caps.get(n);
      return `  - calls ${n} (${c.effect}${c.approval ? ", asks you first each time" : ""}): ${c.label ?? c.does}`;
    });
    const asks = request.events.filter((e) => e.startsWith("before.") && hooks.get(e.slice(7))?.scope === scope)
      .map((e) => `  - is asked before ${e.slice(7)}: ${hooks.get(e.slice(7)).label ?? hooks.get(e.slice(7)).means}`);
    return [`- \`${scope}\`, so that it:`, ...calls, ...asks];
  };
  const commands = request.commands.slice(0, COMMANDS).map((c) => words(JSON.stringify(c)));
  if (request.commands.length > COMMANDS) commands.push(`and ${request.commands.length - COMMANDS} more`);
  const out = [
    `# Install request: ${words(request.name)}`,
    "",
    intro,
    "",
    `Why: ${request.why === null ? "(the agent gave no reason)" : words(request.why, 2000)}`,
    "",
    "## Scopes to grant",
    "",
    ...(request.grant.length ? request.grant.flatMap(lines) : ["It asks for no scopes."]),
    "",
    "## What it adds",
    "",
    `- Commands: ${commands.join(", ") || "none"}`,
    `- Listens for: ${request.events.join(", ") || "nothing"}`,
    `- Code: ${request.file} (${request.hash})`,
    `- Written for: ${contract.name} ${request.surfaceVersion}`,
    `- Tried with: ${request.tried ? code(triedLine(request.file, request.tried)) : "no run in which every step worked, only that it installs"}`,
    ...(replaces ?? []),
    "",
    ending,
  ];
  return out.join("\n") + "\n";
}

/** A request graft mcp saved as files. */
export function renderRequest(contract, request, slug, where = contract.name) {
  return render(contract, request, {
    intro: `An agent asks you to install this feature in ${where}. Nothing is installed until you do it.`,
    ending: `To approve, install ${request.file} in ${where} for yourself, named ${words(JSON.stringify(request.name))} so its saved data carries over to later versions, granting exactly these scopes. That replaces an older version of that name and keeps its data; uninstalling it first would delete that. To refuse, delete ${slug}.js, ${slug}.json and ${slug}.md.`,
  });
}

/** A request kept by a surface that serve() serves, with what approving it replaces. */
export function renderLiveRequest(contract, request, replaces) {
  const old = replaces.flatMap((r) => {
    const added = request.grant.filter((s) => !r.grant.includes(s));
    return [`- Replaces: your installed ${words(request.name)} (${r.id}, ${r.hash}), whose saved data it gets. ${added.length ? `New scopes: ${added.map((s) => `\`${s}\``).join(", ")}` : "No new scopes"}`];
  });
  return render(contract, request, {
    intro: `An agent you signed in asks to install this feature in ${contract.name} for you. Nothing is installed until you approve it.`,
    replaces: old.length ? old : ["- Replaces: nothing that's installed"],
    ending: `This is request ${request.id}. Approving it installs exactly this code with exactly these scopes.`,
  });
}
