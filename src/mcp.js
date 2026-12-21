// A surface as an MCP server, so an agent reaches it without being handed a
// file. Four tools: guide (GRAFT.md), try (graft try on sample data), migrate
// (the brief for moving a feature to the surface's version now) and
// request_install, which saves a request for a person to approve and never
// installs anything. graft mcp serves these over stdio, one JSON-RPC 2.0
// message per line. graft serve (serve.js) serves them over HTTP for a
// signed-in user, with three more on the real app: features, run and
// approvals. Conformance runners call handle() directly.
//
// Both kinds of MCP client are answered: those that start with initialize, and
// since 2026-07-28 those that send their version with every request.

import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { current } from "./describe.js";
import { openDevMode, renderReport, tryFeature } from "./devmode.js";
import { SPEC } from "./surface.js";
import { renderRequest } from "./request.js";
import { migrationBrief } from "./versions.js";

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const STATELESS_VERSIONS = ["2026-07-28"];
const META = "io.modelcontextprotocol/";
const TOOLS = ["guide", "try", "migrate", "request_install"];
const LIVE_TOOLS = ["features", "run", "approvals"];
const TRIED_KEEP = 20;
const TRIED_SIZE = 1024 * 1024;

const clip = (text, max) => (text.length > max ? text.slice(0, max) + "…" : text);
const object = (properties, required = []) => ({ type: "object", properties, ...(required.length && { required }), additionalProperties: false });
const anything = (value) => value && typeof value === "object" && !Array.isArray(value);
const strings = (description) => ({ type: "array", items: { type: "string" }, description });

/** The most of any one value try shows an agent, as JSON characters: an MCP client may refuse a bigger result. */
export const SHOWN = 4000;

/** The most of a whole report, in the same characters: a longer one has each value cut to less, down to the last of these. */
const REPORT = 10000;
const LESS = [SHOWN, 1000, 250];

/** A value cut to `shown` characters of JSON, saying what was left out: a list keeps its first items whole. */
export function clipValue(value, shown = SHOWN, by = "try") {
  const text = JSON.stringify(value);
  if (text === undefined || text.length <= shown) return value;
  const whole = shown === SHOWN || by !== "try" ? "" : " in a report this long";
  const why = `${text.length.toLocaleString("en-US")} characters as JSON, over the ${shown.toLocaleString("en-US")} ${by} shows${whole}. Ask for less (a shorter date range, one account${whole && ", fewer steps"}), or pick out what you need in a command.`;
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

/**
 * GRAFT.md in parts an MCP client takes: as many whole sections (from one "## " heading to the next) as fit in `size`
 * characters, and a longer section split between its lines. Joined, the parts are the text.
 */
export function guideParts(text, size = REPORT) {
  const parts = [""];
  const add = (piece) => (parts.at(-1) && parts.at(-1).length + piece.length > size ? parts.push(piece) : (parts[parts.length - 1] += piece));
  for (const section of text.split(/^(?=## )/m)) {
    if (section.length <= size) add(section);
    else for (const line of section.split(/(?<=\n)/)) add(line);
  }
  return parts;
}

/** Part `n` of a guide, saying which it is and how to get the rest. */
function guidePart(app, parts, n) {
  if (!Number.isInteger(n) || n < 1 || n > parts.length) throw new Error(`guide has no part ${n}: ${app}'s GRAFT.md has ${parts.length === 1 ? "only part 1" : `parts 1 to ${parts.length}`}`);
  if (parts.length === 1) return parts[0];
  const next = n < parts.length ? `Call guide with {"part": ${n + 1}} for the next one, and read them all before you write a feature.` : "This is the last one.";
  return `(Part ${n} of ${parts.length} of ${app}'s GRAFT.md. ${next})\n\n${parts[n - 1].trimEnd()}\n${n < parts.length ? `\n(End of part ${n} of ${parts.length}. ${next})\n` : ""}`;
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

/** The most steps one try takes over MCP: each runs on its own, so more of them only make the report longer. */
export const TRY_STEPS = 50;

const sectionsClipped = (all, shown) => all && Object.fromEntries(Object.entries(all).map(([k, v]) => [k, clipValue(v, shown)]));
const textClipped = (text, shown) => (typeof text === "string" && text.length > shown ? `${text.slice(0, shown)}… (cut: ${text.length.toLocaleString("en-US")} characters in all)` : text);

/** Over this many characters, a step's value is cut as soon as the step is done, not only once the report is. */
const KEPT = 256 * 1024;

/**
 * One step of a report with each result, section, delivery and error over `over` characters cut to `shown`. A
 * smaller `over` than the default is how try keeps long runs from filling memory.
 */
export function clipStep(step, shown = SHOWN, over = shown) {
  const value = (v) => (over === shown || (JSON.stringify(v)?.length ?? 0) > over ? clipValue(v, shown) : v);
  const text = (t) => (typeof t === "string" && t.length > over ? textClipped(t, shown) : t);
  const sections = (all) => all && Object.fromEntries(Object.entries(all).map(([k, v]) => [k, value(v)]));
  return {
    ...step,
    ..."result" in step && { result: value(step.result) },
    ..."error" in step && { error: text(step.error) },
    ...step.sections && { sections: sections(step.sections) },
    ...step.deliveries && { deliveries: step.deliveries.map((d) => ({ ...d, ..."result" in d && { result: value(d.result) }, ..."error" in d && { error: text(d.error) } })) },
  };
}

/** How try runs for an MCP client: the most steps, and each step's big values cut as soon as it's done. */
export const MCP_TRY = { maxSteps: TRY_STEPS, clipStep: (step) => clipStep(step, SHOWN, KEPT) };

/** The report cut to what an agent's MCP client takes: every result, section and delivery clipped, repeated calls folded. */
export function clipReport(report) {
  const folded = { ...report, ...(report.calls && { calls: foldCalls(report.calls) }) };
  let clipped;
  for (const shown of LESS) {
    clipped = {
      ...folded,
      steps: report.steps.map((step) => clipStep(step, shown)),
      ...report.sample && { sample: sectionsClipped(report.sample, shown) },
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

/** The error for an MCP version this server doesn't speak, with the ones it does. */
export const unsupported = (id, requested) => ({
  jsonrpc: "2.0", id, error: {
    code: -32022, message: `Unsupported MCP protocol version. This server speaks ${[...STATELESS_VERSIONS, ...PROTOCOL_VERSIONS].join(", ")}`,
    data: { supported: [...STATELESS_VERSIONS, ...PROTOCOL_VERSIONS], requested: clip(String(requested), 100) },
  },
});

/** Check a tool's arguments: an object with only these keys, each of the right type. Throws naming the fix. */
function argumentsOf(tool, args, types) {
  if (args === undefined || args === null) return {};
  if (typeof args !== "object" || Array.isArray(args)) throw new Error(`${tool}'s arguments should be an object, like {}`);
  for (const [key, value] of Object.entries(args)) {
    const type = Object.hasOwn(types, key) ? types[key] : null;
    if (!type) throw new Error(`${tool} has no argument "${clip(key, 100)}". It takes: ${Object.keys(types).join(", ") || "nothing"}`);
    const ok = type === "strings" ? Array.isArray(value) && value.every((v) => typeof v === "string") : type === "object" ? anything(value) : typeof value === type;
    if (!ok) throw new Error(`${tool}'s ${key} should be ${type === "strings" ? "a list of strings" : type === "object" ? "an object, like {}" : `a ${type}`}`);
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

function toolList(host, user) {
  const app = host.name;
  const first = current(host.contract.capabilities)?.name;
  const extending = host._extending?.name;
  const forExtensions = extending ? ` This server is Graft's own surface on ${extending}, for extensions: it already does what --extensions does, so leave that out of args.` : "";
  const tools = [
    {
      name: "guide",
      title: `${app}'s GRAFT.md`,
      description: `${app}'s GRAFT.md: the whole API for writing a feature for ${app}, with its capabilities, events, rules and a template. Read it first, all of it: a long one comes in parts, each saying how to get the next.${forExtensions}`,
      inputSchema: object({ part: { type: "integer", minimum: 1, description: "Which part of a long GRAFT.md. Default: 1." } }),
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
      description: `Ask ${user === undefined ? "a person" : user} to install a feature in ${app}. This never installs it: it checks the feature installs on the sample data with grant (default ["*"], as in try), then saves the code and a request listing exactly the scopes the feature uses, for ${user === undefined ? "a person" : "them"} to approve or refuse${user === undefined ? "" : `, in ${app}. Call features to see whether they did. To update a feature of theirs, keep its name: the new one replaces it and gets its saved data`}. Try it first, and end with one whole run in which every step works: the request shows the fullest such run of exactly this code, and whoever updates the feature later repeats it.`,
      inputSchema: object({
        code: { type: "string", description: "The feature's source code." },
        grant: strings('The scopes it was tried with, as in try\'s --grant: default ["*"]. Add net:<domain> and secret:<name> if it uses them.'),
        why: { type: "string", description: "What it does for the person, in a sentence or two." },
      }, ["code"]),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
  ];
  if (user === undefined) return tools;
  return [
    ...tools,
    {
      name: "features",
      title: `${user}'s features in ${app}`,
      description: `The features ${user} has installed in ${app}, with the commands you can run and the input each takes, any that aren't running and why, and the install requests waiting for them or denied.`,
      inputSchema: object({}),
      annotations: { readOnlyHint: true },
    },
    {
      name: "run",
      title: `Run a command in ${app}`,
      description: `Run a command of a feature ${user} has installed, on their real data in ${app}, not the sample data. Call features for the commands. A call that needs ${user}'s approval fails and says so: stop there, and run the same command with the same input again once they've approved it in ${app}. You can't approve it.`,
      inputSchema: object({
        feature: { type: "string", description: "The feature's id or name, from features." },
        command: { type: "string", description: "The command's name." },
        input: { type: "object", description: "The command's input. Default: {}." },
      }, ["feature", "command"]),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    {
      name: "approvals",
      title: `Calls waiting for ${user}'s approval`,
      description: `The calls by ${user}'s features that wait for their approval in ${app}, and answers not used yet. Only ${user} can answer, in ${app}.`,
      inputSchema: object({}),
      annotations: { readOnlyHint: true },
    },
  ];
}

/** The developer mode of a surface in this process: what try, migrate and request_install need from it. */
export const localDev = (host, contracts = () => []) => ({
  try: (code, args) => tryFeature(host, code, args, MCP_TRY),
  request: (code, options) => requestOf(host, code, options),
  migrate: async (code, options) => migrationBrief(host, code, { ...options, contracts: await contracts() }),
});

/**
 * An MCP server over the host's developer mode. `handle(line)` takes one JSON-RPC message, as text, and resolves
 * to the response object, or null when there's nothing to answer (a notification).
 *
 * @param {object} host  A surface with devMode.
 * @param {{ save(saved: { slug: string, source: string, request: object, markdown: string }): Promise<string> | string,
 *   contracts?: () => Promise<object[]> | object[], requests?: () => Promise<object[]> | object[] }} options
 *   `save` keeps a request for a person, and returns where it went. For migrate, `contracts` gives the contracts
 *   the host saved, and `requests` the requests saved before. With `user`, `host` is the real app: the server acts
 *   for that signed-in user, has the tools features, run and approvals too, and keeps requests on the surface, where
 *   `save` is only told of them. `dev` runs the developer mode; default: host's own, in this process.
 */
export function mcpServer(host, { save, contracts = () => [], requests = () => [], user, dev = localDev(host, contracts) }) {
  const app = host.name;
  const live = user !== undefined;
  const names = live ? [...TOOLS, ...LIVE_TOOLS] : TOOLS;
  const json = (value, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value, isError });
  const passed = new Map();
  const tools = {
    async guide(args) {
      const { part = 1 } = argumentsOf("guide", args, { part: "number" });
      const text = live ? host._describe({ ...host.contract, devMode: true }) : host.describe();
      return { content: [{ type: "text", text: guidePart(app, guideParts(text), part) }] };
    },
    async try(args) {
      const { code, args: rest = [] } = argumentsOf("try", args, { code: "string", args: "strings" });
      const report = clipReport(await dev.try(code ?? null, rest));
      if (code !== undefined && report.ok && report.steps.length) {
        const hash = hashOf(code);
        const before = passed.get(hash);
        passed.delete(hash);
        passed.set(hash, before?.steps > report.steps.length ? before : { args: rest, steps: report.steps.length });
        while (passed.size > 1 && (passed.size > TRIED_KEEP || JSON.stringify([...passed.values()]).length > TRIED_SIZE)) passed.delete(passed.keys().next().value);
      }
      return { content: [{ type: "text", text: renderReport(report) }], structuredContent: report, isError: !report.ok };
    },
    async migrate(args) {
      const { code, from } = argumentsOf("migrate", args, { code: "string", from: "string" });
      if (code === undefined) throw new Error("migrate needs the feature's code in code");
      const { markdown, ...brief } = await dev.migrate(code, { from, requests: live ? await host._history(user) : await requests(), withCode: false });
      return { content: [{ type: "text", text: markdown }], structuredContent: { ...brief, markdown } };
    },
    async request_install(args) {
      const { code, grant, why } = argumentsOf("request_install", args, { code: "string", grant: "strings", why: "string" });
      if (code === undefined) throw new Error("request_install needs the feature's code in code");
      const made = await dev.request(code, { grant, why, tried: passed.get(hashOf(code))?.args ?? null });
      const { name, grant: scopes } = made.request;
      if (live) {
        if (made.request.surfaceVersion !== host.version) throw new Error(`${app} is at ${host.version}, but its developer mode is at ${made.request.surfaceVersion}, so nothing was requested. Tell ${user} that ${app}'s graft.dev.js needs the same version`);
        const asked = await host._requestInstall(user, made);
        await save?.(asked);
        return {
          content: [{ type: "text", text: `Asked ${user} to install "${name}" in ${app}: request ${asked.id}. Nothing is installed: they review the scopes it asks for (${scopes.join(", ") || "none"}) and approve or deny it in ${app}. You can't approve it. Call features to see what they answered.` }],
          structuredContent: { request: { id: asked.id, status: asked.status, ...made.request } },
        };
      }
      const where = await save(made);
      return {
        content: [{ type: "text", text: `Saved the request to install "${name}" in ${app}: ${where}. Nothing is installed: a person reviews the scopes it asks for (${scopes.join(", ") || "none"}) and installs it themselves, or refuses. You can't install it.` }],
        structuredContent: { request: made.request, saved: where },
      };
    },
  };

  if (live) {
    const mine = () => host.features(user);
    Object.assign(tools, {
      async features(args) {
        argumentsOf("features", args, {});
        const commands = host.commands(user);
        return json({
          features: [
            ...mine().map((f) => ({
              id: f.id, name: f.name, running: true, hash: f.hash, surfaceVersion: f.surfaceVersion, grant: [...f.grant].sort(), events: [...f.on],
              commands: commands.filter((c) => c.id === f.id).map(({ command, does, input }) => ({ command, does, input })),
            })),
            ...host._keptFor(user).map(({ id, name, error }) => ({ id, name, running: false, error })),
          ],
          requests: (await host.installRequests(user)).map(({ id, name, hash, status, at }) => ({ id, name, hash, status, at })),
        });
      },
      async run(args) {
        const { feature: wanted, command, input = {} } = argumentsOf("run", args, { feature: "string", command: "string", input: "object" });
        if (wanted === undefined || command === undefined) throw new Error("run needs feature and command. Call features for what there is");
        const found = mine().filter((f) => f.id === wanted);
        const named = found.length ? found : mine().filter((f) => f.name === wanted);
        if (!named.length) throw new Error(`${user} has no running feature "${clip(wanted, 100)}". They have: ${mine().map((f) => `${f.name} (${f.id})`).join(", ") || "none"}. Call features for more`);
        if (named.length > 1) throw new Error(`${user} has ${named.length} features named "${clip(wanted, 100)}". Pass the id: ${named.map((f) => f.id).join(", ")}`);
        const [feature] = named;
        const done = { feature: feature.name, id: feature.id, command: clip(command, 100) };
        try {
          return json({ ok: true, ...done, result: clipValue((await feature.run(command, input)) ?? null, REPORT, "run") });
        } catch (error) {
          return json({ ok: false, ...done, error: clip(error.message, SHOWN) }, true);
        }
      },
      async approvals(args) {
        argumentsOf("approvals", args, {});
        return json({ approvals: host.approvals(user).map(({ id, feature, featureId, capability, does, input, status, at, expiresAt }) => ({ id, feature, featureId, capability, does, input: clipValue(input, LESS[1], "approvals"), status, at, expiresAt })) });
      },
    });
  }

  const info = { name: "graft", title: live ? `${app} (Graft)` : `${app} (Graft developer mode)`, version: SPEC.split("/")[1] };
  const instructions = live
    ? `${app}'s Graft surface, for ${user}. To build a feature, read guide first: it is the whole API. Run it with try on sample data (never ${user}'s), fix what fails, then call request_install: ${user} approves it in ${app}, not you. Then features lists its commands, and run runs them on ${user}'s real data.`
    : `${app}'s Graft surface, in developer mode. Read guide first: it is the whole API. Write a feature, run it with try on sample data (never the real app), fix what fails, then call request_install so a person can approve the scopes it uses.`;
  const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data && { data }) } });

  async function call(id, params) {
    const name = params.name;
    if (typeof name !== "string") return fail(id, -32602, `tools/call needs the tool's name in params.name: ${names.join(", ")}`);
    if (!names.includes(name)) return fail(id, -32602, `Unknown tool "${clip(name, 100)}". Tools: ${names.join(", ")}`);
    try {
      return reply(id, await tools[name](params.arguments));
    } catch (error) {
      if (live && error.hostOnly) console.error(`Graft: ${name} failed for ${user}: ${error.message}`);
      const text = live && error.hostOnly ? `${app} had a problem of its own, so ${name} didn't go through. Try again later, and tell ${user} if it keeps failing` : error.message;
      return reply(id, { content: [{ type: "text", text }], isError: true });
    }
  }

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
    const version = params._meta?.[`${META}protocolVersion`];
    if (version !== undefined && !PROTOCOL_VERSIONS.includes(version)) {
      if (!STATELESS_VERSIONS.includes(version)) return unsupported(id, version);
      const complete = (result) => ({ resultType: "complete", ...result, _meta: { [`${META}serverInfo`]: info } });
      const fresh = { ttlMs: 0, cacheScope: "private" };
      if (message.method === "server/discover") return reply(id, complete({ supportedVersions: STATELESS_VERSIONS, capabilities: { tools: {} }, instructions, ...fresh }));
      if (message.method === "tools/list") return reply(id, complete({ tools: toolList(host, user), ...fresh }));
      if (message.method !== "tools/call") return fail(id, -32601, `Method not found: ${clip(message.method, 100)}. This server answers server/discover, tools/list and tools/call`);
      const answer = await call(id, params);
      return answer.error ? answer : reply(id, complete(answer.result));
    }
    switch (message.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        return reply(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: info,
          instructions,
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, { tools: toolList(host, user) });
      case "tools/call":
        return call(id, params);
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
