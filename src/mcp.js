// graft mcp: the host's developer mode as an MCP server, so an agent reaches a
// surface without being handed a file. Four tools: guide (GRAFT.md), try
// (graft try on sample data), migrate (the brief for moving a feature to the
// surface's version now) and request_install, which saves a request for a
// person to approve and never installs anything. JSON-RPC 2.0, one message per
// line, over stdio (bin/graft.js); conformance runners call handle() directly.

import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { current } from "./describe.js";
import { openDevMode, renderReport, tryFeature } from "./devmode.js";
import { SPEC } from "./surface.js";
import { migrationBrief, triedLine } from "./versions.js";

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const TOOLS = ["guide", "try", "migrate", "request_install"];
const TRIED_KEEP = 20;

const clip = (text, max) => (text.length > max ? text.slice(0, max) + "…" : text);
const object = (properties, required = []) => ({ type: "object", properties, ...(required.length && { required }), additionalProperties: false });
const strings = (description) => ({ type: "array", items: { type: "string" }, description });

/** The most of any one value try shows an agent, as JSON characters: an MCP client may refuse a bigger result. */
export const SHOWN = 4000;

/** The most of a whole report, in the same characters: a longer one has each value cut to less, down to the last of these. */
const REPORT = 10000;
const LESS = [SHOWN, 1000, 250];

/** A value cut to `shown` characters of JSON, saying what was left out: a list keeps its first items whole. */
export function clipValue(value, shown = SHOWN) {
  const text = JSON.stringify(value);
  if (text === undefined || text.length <= shown) return value;
  const whole = shown === SHOWN ? "" : " in a report this long";
  const why = `${text.length.toLocaleString("en-US")} characters as JSON, over the ${shown.toLocaleString("en-US")} try shows${whole}. Ask for less (a shorter date range, one account${whole && ", fewer steps"}), or pick out what you need in a command.`;
  if (Array.isArray(value)) {
    const kept = [];
    let size = 2;
    for (const item of value) {
      const length = (JSON.stringify(item) ?? "null").length + 1;
      if (size + length > shown) break;
      kept.push(item);
      size += length;
    }
    return [...kept, `… ${value.length - kept.length} more of ${value.length} items not shown: the list is ${why}`];
  }
  return `${text.slice(0, shown)}… The rest isn't shown: this is ${why}`;
}

/** Calls with each run of the same one, all ok, as one entry: { …, times, ms: their total }. */
function foldCalls(calls) {
  const folded = [];
  for (const call of calls) {
    const last = folded.at(-1);
    if (last?.ok && call.ok && last.capability === call.capability) Object.assign(last, { ms: last.ms + call.ms, times: (last.times ?? 1) + 1 });
    else folded.push({ ...call });
  }
  return folded;
}

/** The report cut to what an agent's MCP client takes: every result, section and delivery clipped, repeated calls folded. */
export function clipReport(report) {
  const folded = { ...report, ...(report.calls && { calls: foldCalls(report.calls) }) };
  let clipped;
  for (const shown of LESS) {
    const sections = (all) => all && Object.fromEntries(Object.entries(all).map(([k, v]) => [k, clipValue(v, shown)]));
    clipped = {
      ...folded,
      steps: report.steps.map((step) => ({
        ...step,
        ..."result" in step && { result: clipValue(step.result, shown) },
        ...step.sections && { sections: sections(step.sections) },
        ...step.deliveries && { deliveries: step.deliveries.map((d) => ("result" in d ? { ...d, result: clipValue(d.result, shown) } : d)) },
      })),
      ...report.sample && { sample: sections(report.sample) },
    };
    if (JSON.stringify(clipped).length <= REPORT) break;
  }
  return clipped;
}

const hashOf = (source) => `sha256:${createHash("sha256").update(source).digest("hex")}`;

/** The file name a request is saved under: the feature's name in lowercase words joined by dashes. */
export function slugOf(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || "feature";
}

/** Check a tool's arguments: an object with only these keys, each of the right type. Throws naming the fix. */
function argumentsOf(tool, args, types) {
  if (args === undefined || args === null) return {};
  if (typeof args !== "object" || Array.isArray(args)) throw new Error(`${tool}'s arguments should be an object, like {}`);
  for (const [key, value] of Object.entries(args)) {
    const type = Object.hasOwn(types, key) ? types[key] : null;
    if (!type) throw new Error(`${tool} has no argument "${clip(key, 100)}". It takes: ${Object.keys(types).join(", ") || "nothing"}`);
    const ok = type === "strings" ? Array.isArray(value) && value.every((v) => typeof v === "string") : typeof value === type;
    if (!ok) throw new Error(`${tool}'s ${key} should be ${type === "strings" ? "a list of strings" : `a ${type}`}`);
  }
  return args;
}

/** The scopes a feature uses: its needs', its before hooks', and net: and secret: for what it declares. */
function scopesUsed(contract, feature) {
  const caps = new Map(contract.capabilities.map((c) => [c.name, c]));
  const hooks = new Map(contract.before.map((h) => [h.name, h]));
  return [...new Set([
    ...feature.needs.map((n) => caps.get(n).scope),
    ...feature.on.filter((e) => e.startsWith("before.")).map((e) => hooks.get(e.slice(7)).scope),
    ...feature.network.map((d) => `net:${d}`),
    ...feature.secrets.map((s) => `secret:${s}`),
  ])];
}

/** The request as Markdown, for the person who decides. */
export function renderRequest(contract, request, slug, where = contract.name) {
  const caps = new Map(contract.capabilities.map((c) => [c.name, c]));
  const hooks = new Map(contract.before.map((h) => [h.name, h]));
  const secrets = new Map(contract.secrets.map((s) => [s.name, s]));
  const lines = (scope) => {
    if (scope.startsWith("net:")) return [`- \`${scope}\`: sends requests to ${scope.slice(4)}`];
    if (scope.startsWith("secret:")) return [`- \`${scope}\`: has ${contract.name} add your ${scope.slice(7)} key to its requests to ${secrets.get(scope.slice(7)).domain}; it never sees the key`];
    const calls = request.needs.filter((n) => caps.get(n).scope === scope).map((n) => {
      const c = caps.get(n);
      return `  - calls ${n} (${c.effect}${c.approval ? ", asks you first each time" : ""}): ${c.does}`;
    });
    const asks = request.events.filter((e) => e.startsWith("before.") && hooks.get(e.slice(7)).scope === scope)
      .map((e) => `  - is asked before ${e.slice(7)}: ${hooks.get(e.slice(7)).means}`);
    return [`- \`${scope}\`, so that it:`, ...calls, ...asks];
  };
  const out = [
    `# Install request: ${request.name}`,
    "",
    `An agent asks you to install this feature in ${where}. Nothing is installed until you do it.`,
    "",
    `Why: ${request.why ?? "(the agent gave no reason)"}`,
    "",
    "## Scopes to grant",
    "",
    ...(request.grant.length ? request.grant.flatMap(lines) : ["It asks for no scopes."]),
    "",
    "## What it adds",
    "",
    `- Commands: ${request.commands.map((c) => JSON.stringify(c)).join(", ") || "none"}`,
    `- Listens for: ${request.events.join(", ") || "nothing"}`,
    `- Code: ${request.file} (${request.hash})`,
    `- Written for: ${contract.name} ${request.surfaceVersion}`,
    `- Tried with: ${request.tried ? `\`${triedLine(request.file, request.tried)}\`` : "no run in which every step worked, only that it installs"}`,
    "",
    `To approve, install ${request.file} in ${where} for yourself, named ${JSON.stringify(request.name)} so its saved data carries over to later versions, granting exactly these scopes. If an older version of it is installed, uninstall that one. To refuse, delete ${slug}.js, ${slug}.json and ${slug}.md.`,
  ];
  return out.join("\n") + "\n";
}

/**
 * Check a feature on the host's sample data and build the request to install it. Never installs it anywhere
 * else. Throws an error naming the fix.
 */
export async function requestOf(host, source, { grant = ["*"], why, tried = null } = {}) {
  if (!source.trim()) throw new Error("request_install needs the feature's code in code");
  const session = await openDevMode(host);
  try {
    const { surface: s, user } = session;
    let feature;
    try {
      feature = await s.install(source, { user, grant });
    } catch (error) {
      throw new Error(`The feature didn't install on ${host.name}'s sample data, so nothing was requested. ${error.message.replace(/\.$/, "")}. Fix it, and try it first.`);
    }
    const contract = s.contract;
    const slug = slugOf(feature.name);
    const request = {
      name: feature.name,
      file: `${slug}.js`,
      hash: feature.hash,
      grant: scopesUsed(contract, feature),
      needs: [...feature.needs],
      commands: [...feature.commands],
      events: [...feature.on],
      network: [...feature.network],
      secrets: [...feature.secrets],
      why: why === undefined || why === "" ? null : clip(why, 2000),
      surfaceVersion: host.version,
      tried,
    };
    return { slug, source, request, markdown: renderRequest(contract, request, slug, host._extending ? `Graft's own surface on ${host._extending.name}, as an extension` : contract.name) };
  } finally {
    await session.close?.();
    session.surface.close?.();
  }
}

function toolList(host) {
  const app = host.name;
  const first = current(host.contract.capabilities)?.name;
  const extending = host._extending?.name;
  const forExtensions = extending ? ` This server is Graft's own surface on ${extending}, for extensions: it already does what --extensions does, so leave that out of args.` : "";
  return [
    {
      name: "guide",
      title: `${app}'s GRAFT.md`,
      description: `${app}'s GRAFT.md: the whole API for writing a feature for ${app}, with its capabilities, events, rules and a template. Read it first.${forExtensions}`,
      inputSchema: object({}),
      annotations: { readOnlyHint: true },
    },
    {
      name: "try",
      title: `Try a feature on ${app}'s sample data`,
      description: `Try a feature on a fresh copy of ${app} with sample data, never the real app, and report what happened: graft try, as GRAFT.md describes it. code is the feature's source, what you would save in my-feature.js. args is what follows the file on graft try's command line, one item per word, like ["Do the thing"${first ? `, "--call", "${first}"` : ""}]. Leave code and args out to list ${app}'s own steps and sample data. The report comes as text and as JSON, and some clients show the JSON when the run works and the text when it fails: they are the same report.${forExtensions}`,
      inputSchema: object({
        code: { type: "string", description: "The feature's source code." },
        args: strings("What follows the file on graft try's command line: steps and options, one per item."),
      }),
      annotations: { readOnlyHint: true },
    },
    {
      name: "migrate",
      title: `Move a feature to ${app} ${host.version}`,
      description: `What an agent needs to move a feature to ${app} ${host.version}, when it was written for an older version: what it uses that changed, what's new, the steps it was tried with, and what to do. code is the feature's source as it is now. Changes and installs nothing: edit the code, try it, then call request_install.`,
      inputSchema: object({
        code: { type: "string", description: "The feature's source code, unchanged." },
        from: { type: "string", description: `The version of ${app}'s surface it was written for, like "1.0.0". Default: the one its install request names, or the newest before a breaking change.` },
      }, ["code"]),
      annotations: { readOnlyHint: true },
    },
    {
      name: "request_install",
      title: `Ask a person to install a feature in ${app}`,
      description: `Ask a person to install a feature in ${app}. This never installs it: it checks the feature installs on the sample data with grant (default ["*"], as in try), then saves the code and a request listing exactly the scopes the feature uses, for a person to approve or refuse. Try it first, and end with one whole run in which every step works: the request shows the fullest such run of exactly this code, and whoever updates the feature later repeats it.`,
      inputSchema: object({
        code: { type: "string", description: "The feature's source code." },
        grant: strings('The scopes it was tried with, as in try\'s --grant: default ["*"]. Add net:<domain> and secret:<name> if it uses them.'),
        why: { type: "string", description: "What it does for the person, in a sentence or two." },
      }, ["code"]),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
  ];
}

/**
 * An MCP server over the host's developer mode. `handle(line)` takes one JSON-RPC message, as text, and resolves
 * to the response object, or null when there's nothing to answer (a notification).
 *
 * @param {object} host  A surface with devMode.
 * @param {{ save(saved: { slug: string, source: string, request: object, markdown: string }): Promise<string> | string,
 *   contracts?: () => Promise<object[]> | object[], requests?: () => Promise<object[]> | object[] }} options
 *   `save` keeps a request for a person, and returns where it went. For migrate, `contracts` gives the contracts
 *   the host saved, and `requests` the requests saved before.
 */
export function mcpServer(host, { save, contracts = () => [], requests = () => [] }) {
  const app = host.name;
  const passed = new Map();
  const tools = {
    async guide(args) {
      argumentsOf("guide", args, {});
      return { content: [{ type: "text", text: host.describe() }] };
    },
    async try(args) {
      const { code, args: rest = [] } = argumentsOf("try", args, { code: "string", args: "strings" });
      const report = clipReport(await tryFeature(host, code ?? null, rest));
      if (code !== undefined && report.ok && report.steps.length) {
        const hash = hashOf(code);
        const before = passed.get(hash);
        passed.delete(hash);
        passed.set(hash, before?.steps > report.steps.length ? before : { args: rest, steps: report.steps.length });
        if (passed.size > TRIED_KEEP) passed.delete(passed.keys().next().value);
      }
      return { content: [{ type: "text", text: renderReport(report) }], structuredContent: report, isError: !report.ok };
    },
    async migrate(args) {
      const { code, from } = argumentsOf("migrate", args, { code: "string", from: "string" });
      if (code === undefined) throw new Error("migrate needs the feature's code in code");
      const { markdown, ...brief } = await migrationBrief(host, code, { from, contracts: await contracts(), requests: await requests(), withCode: false });
      return { content: [{ type: "text", text: markdown }], structuredContent: { ...brief, markdown } };
    },
    async request_install(args) {
      const { code, grant, why } = argumentsOf("request_install", args, { code: "string", grant: "strings", why: "string" });
      if (code === undefined) throw new Error("request_install needs the feature's code in code");
      const made = await requestOf(host, code, { grant, why, tried: passed.get(hashOf(code))?.args ?? null });
      const where = await save(made);
      const { name, grant: scopes } = made.request;
      return {
        content: [{ type: "text", text: `Saved the request to install "${name}" in ${app}: ${where}. Nothing is installed: a person reviews the scopes it asks for (${scopes.join(", ") || "none"}) and installs it themselves, or refuses. You can't install it.` }],
        structuredContent: { request: made.request, saved: where },
      };
    },
  };

  const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  async function handle(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return fail(null, -32700, "Parse error: send one JSON-RPC message per line");
    }
    const isObject = message && typeof message === "object" && !Array.isArray(message);
    if (isObject && message.method === undefined && ("result" in message || "error" in message)) return null;
    const id = isObject && (typeof message.id === "string" || typeof message.id === "number") ? message.id : null;
    if (!isObject || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return fail(id, -32600, 'Invalid request: send {"jsonrpc":"2.0","id":1,"method":"...","params":{...}}');
    }
    if (!("id" in message)) return null;
    const params = message.params && typeof message.params === "object" ? message.params : {};
    switch (message.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "graft", title: `${app} (Graft developer mode)`, version: SPEC.split("/")[1] },
          instructions: `${app}'s Graft surface, in developer mode. Read guide first: it is the whole API. Write a feature, run it with try on sample data (never the real app), fix what fails, then call request_install so a person can approve the scopes it uses.`,
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: toolList(host) });
      case "tools/call": {
        const name = params.name;
        if (typeof name !== "string") return fail(id, -32602, `tools/call needs the tool's name in params.name: ${TOOLS.join(", ")}`);
        if (!TOOLS.includes(name)) return fail(id, -32602, `Unknown tool "${clip(name, 100)}". Tools: ${TOOLS.join(", ")}`);
        try {
          return reply(id, await tools[name](params.arguments));
        } catch (error) {
          return reply(id, { content: [{ type: "text", text: error.message }], isError: true });
        }
      }
      default:
        return fail(id, -32601, `Method not found: ${clip(message.method, 100)}. This server answers initialize, ping, tools/list and tools/call`);
    }
  }

  return { handle };
}

/** Serve over stdio: one JSON-RPC message per line in, one per line out, answered in order. */
export function serveStdio(host, { save, contracts, requests, input = process.stdin, output = process.stdout }) {
  const server = mcpServer(host, { save, contracts, requests });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let queue = Promise.resolve();
  lines.on("line", (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      const response = await server.handle(line);
      if (response) output.write(JSON.stringify(response) + "\n");
    });
  });
  return new Promise((resolve) => lines.on("close", () => queue.then(resolve)));
}
