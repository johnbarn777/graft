// Surface versions: what a feature uses of a contract, whether it still fits a newer one, and the brief
// `graft migrate` writes for an agent when it doesn't. Works on contracts as JSON, so a saved one will do.
import { isCovered } from "./builtins.js";
import { Sandbox } from "./sandbox.js";
import { sha256 } from "./sha256.js";
import { renderShape } from "./shape.js";
import { renderInput, summaryOf } from "./schema-text.js";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** A sentence saying what's wrong with a surface version, or null. */
export function versionProblem(version) {
  return typeof version === "string" && SEMVER.test(version) ? null : `version should be three numbers, like "1.4.0" (semver), not ${JSON.stringify(version) ?? "nothing"}`;
}

/** The part of a version that changes when something breaks: "2" for 2.1.0, and "0.3" for 0.3.2, as in semver. */
export function breakingPart(version) {
  const [, major, minor] = SEMVER.exec(version);
  return major === "0" ? `0.${minor}` : major;
}

function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => SEMVER.exec(v).slice(1, 4).map(Number));
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return Number(!a.includes("-")) - Number(!b.includes("-"));
}

const byName = (list = []) => new Map(list.map((x) => [x.name, x]));
const hooksOf = (on) => on.filter((e) => e.startsWith("before.")).map((e) => e.slice(7));

/** What a feature uses of a contract, as its install keeps it: each need's scope and input fields, each hook's scope and changes. */
export function usesOf(contract, shape) {
  const caps = byName(contract.capabilities);
  const hooks = byName(contract.before);
  const pick = (names, from, fields) => Object.fromEntries(names.filter((n) => from.has(n)).map((n) => [n, Object.fromEntries(fields.map((f) => [f, from.get(n)[f]]))]));
  const capabilities = pick(shape.needs, caps, ["scope", "input"]);
  for (const used of Object.values(capabilities)) used.input = summaryOf(used.input);
  return { capabilities, before: pick(hooksOf(shape.on), hooks, ["scope", "changes"]) };
}

const typesOf = (spec) => spec.replace(/\?$/, "").split("|");
const inWords = (types) => types.map((t) => (t === "null" ? t : t === "" ? "nothing" : `${/^[aio]/.test(t) ? "an" : "a"} ${t}`)).join(" or ");
const takes = (types, t) => types.includes("any") || types.includes(t) || (t === "integer" && types.includes("number"));

/** What an object that fit the shape `was` may break in the shape `now`, in words. `answers` fields are all optional. */
function narrowed(was, now, answers = false) {
  const found = [];
  const open = Object.hasOwn(now ?? {}, "*");
  for (const [key, spec] of Object.entries(was ?? {})) {
    const next = Object.hasOwn(now ?? {}, key) ? now[key] : null;
    if (next === null) {
      if (key === "*") found.push("it takes no other fields now");
      else if (!open) found.push(`"${key}" is gone`);
    } else if (!typesOf(spec).every((t) => takes(typesOf(next), t))) found.push(`"${key}" was ${inWords(typesOf(spec))} and is now ${inWords(typesOf(next))}`);
    else if (!answers && spec.endsWith("?") && !next.endsWith("?")) found.push(`"${key}" is now required`);
  }
  if (!answers) for (const [key, spec] of Object.entries(now ?? {})) if (!Object.hasOwn(was ?? {}, key) && !spec.endsWith("?")) found.push(`"${key}" is new and required`);
  return found;
}

/**
 * What a feature uses that `contract` no longer offers the way it did, in words; empty when it still fits.
 * `uses` is what its install recorded; `granted` the scopes it has, or null to report every scope change.
 */
export function unfit(shape, uses, contract, granted = null) {
  const caps = byName(contract.capabilities);
  const hooks = byName(contract.before);
  const events = byName(contract.events);
  const secrets = byName(contract.secrets);
  const found = [];
  const scopes = (label, was, now) => {
    if (was && was.scope !== now.scope && !granted?.has(now.scope)) found.push(`${label} now needs the "${now.scope}" scope instead of "${was.scope}"`);
  };
  for (const need of shape.needs) {
    const now = caps.get(need);
    const was = uses.capabilities?.[need];
    if (!now) {
      found.push(`"${need}" is gone`);
      continue;
    }
    if (was) for (const problem of narrowed(was.input, summaryOf(now.input))) found.push(`"${need}" takes different input: ${problem}`);
    scopes(`"${need}"`, was, now);
  }
  for (const event of shape.on.filter((e) => !e.startsWith("before."))) if (!events.has(event)) found.push(`the event "${event}" is gone`);
  for (const name of hooksOf(shape.on)) {
    const now = hooks.get(name);
    const was = uses.before?.[name];
    if (!now) {
      found.push(`the before hook "${name}" is gone`);
      continue;
    }
    if (was) for (const problem of narrowed(was.changes, now.changes, true)) found.push(`the before hook "${name}" lets you change less: ${problem}`);
    scopes(`the before hook "${name}"`, was, now);
  }
  for (const domain of shape.network) if (!isCovered(domain, contract.network)) found.push(`network access to ${domain} isn't allowed any more`);
  for (const secret of shape.secrets) if (!secrets.has(secret)) found.push(`the secret "${secret}" is gone`);
  return found;
}

/** The contracts of this surface a host saved, oldest first. Throws on one that isn't a contract. */
function contractsOf(host, saved) {
  const own = saved.filter((c) => c?.name === host.name);
  for (const c of own) {
    const problem = versionProblem(c.version);
    if (problem) throw new Error(`A saved contract of ${host.name} can't be read: its ${problem}. Save it again with graft contract`);
  }
  return own.sort((a, b) => compareVersions(a.version, b.version));
}

const HOW_TO_SAVE = "Save one for each version you release, before you change the surface: graft contract > contracts/<version>.json";

/** The contract a feature was written for: the version asked for, or its install request's, or the newest that broke. */
function contractFor(host, saved, { from, request }) {
  const all = contractsOf(host, saved);
  const list = all.map((c) => c.version).join(", ");
  if (!all.length) throw new Error(`There's no saved contract of ${host.name} to compare with. ${HOW_TO_SAVE}`);
  const wanted = from ?? request?.surfaceVersion;
  if (wanted === host.version) throw new Error(`${from === undefined ? "Its install request says it was written for" : "That is"} ${host.name} ${host.version}, the version now, so there's nothing to migrate`);
  if (wanted !== undefined) {
    const found = all.find((c) => c.version === wanted);
    if (!found) throw new Error(`There's no saved contract of ${host.name} ${wanted}${from === undefined ? ", the version its install request names" : ""}. Saved: ${list}. Pass one of those as --from. ${HOW_TO_SAVE}`);
    return { contract: found, why: from === undefined ? "the version its install request names" : "the version you gave" };
  }
  const older = all.filter((c) => compareVersions(c.version, host.version) < 0);
  const broke = older.filter((c) => breakingPart(c.version) !== breakingPart(host.version));
  const found = broke.at(-1) ?? older.at(-1);
  if (!found) throw new Error(`The saved contracts of ${host.name} (${list}) have none older than ${host.version}, so there's nothing to migrate from. ${HOW_TO_SAVE}`);
  return { contract: found, why: `the newest saved version ${broke.length ? "before a breaking change" : "before this one"}; pass --from if it was written for another` };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const quote = (a) => (/^[\w./:*,-]+$/.test(a) ? a : /'/.test(a) ? JSON.stringify(a) : `'${a}'`);

const hashOf = (source) => `sha256:${sha256(source)}`;

/** The graft try line a request was tried with. */
export const triedLine = (file, args) => ["graft try", file, ...args].map((a, i) => (i ? quote(a) : a)).join(" ");

/** One capability, event or hook, described for the brief. */
const describeCap = (c) => `${c.does} Takes ${renderInput(c.input).replace(/^—$/, "nothing")}; scope \`${c.scope}\`, effect ${c.effect}${c.approval ? ", needs the user's approval each time" : ""}.`;
const describeHook = (h) => `${h.means} Can change ${h.changes ? renderShape(h.changes) : "nothing"}; scope \`${h.scope}\`.`;

/** Does a deprecation note name `name`, as a whole: "Use graft.time.now." names time.now, not time.now.utc. */
const names = (note, name) => new RegExp(`(?<!\\w)${name.replace(/[^\w]/g, "\\$&")}(?!\\w|\\.\\w)`).test(note);

/** What changed between two contracts, split into what the feature uses, what's new, and the rest. */
function changes(shape, was, now) {
  const kinds = [
    ["capabilities", (n) => `\`${n}\``, describeCap, ["does", "input", "scope", "effect", "approval"], (n) => shape.needs.includes(n)],
    ["events", (n) => `the event \`${n}\``, (e) => e.means, ["means"], (n) => shape.on.includes(n)],
    ["before", (n) => `the before hook \`${n}\``, describeHook, ["means", "changes", "scope"], (n) => shape.on.includes(`before.${n}`)],
  ];
  const used = [];
  const added = [];
  const rest = [];
  for (const [kind, label, describe, fields, uses] of kinds) {
    const [old, next] = [byName(was[kind]), byName(now[kind])];
    const replacements = (note, name) => [
      ...now[kind].filter((x) => x.name !== name && old.has(x.name) && names(note, x.name)).map((x) => `\`${x.name}\` is: ${describe(x)}`),
      ...(kind === "capabilities" ? now.builtins.filter((x) => names(note, x.name)).map((x) => `\`graft.${x.name}\` is: ${x.does}`) : []),
    ];
    for (const [name, a] of old) {
      const b = next.get(name);
      const into = uses(name) ? used : rest;
      const note = b?.deprecated ?? a.deprecated;
      if (!b) into.push({ label: label(name), what: "is gone", lines: [`It was: ${describe(a)}`, ...(note ? [`${was.version} said: ${note}`, ...replacements(note, name)] : [])] });
      else if (!same(fields.map((f) => a[f] ?? null), fields.map((f) => b[f] ?? null))) {
        into.push({ label: label(name), what: "changed", lines: [`It was: ${describe(a)}`, `It is now: ${describe(b)}`, ...(note ? [`Deprecated: ${note}`, ...replacements(note, name)] : [])] });
      } else if (b.deprecated && !a.deprecated) into.push({ label: label(name), what: "is deprecated: it still works", lines: [`Deprecated: ${b.deprecated}`, ...replacements(b.deprecated, name)] });
    }
    for (const [name, b] of next) if (!old.has(name)) added.push({ label: label(name), what: describe(b) });
  }
  for (const domain of shape.network) if (!isCovered(domain, now.network)) used.push({ label: `\`${domain}\``, what: "isn't allowed any more", lines: [`Network domains allowed now: ${now.network.join(", ") || "none"}`] });
  for (const secret of shape.secrets) if (!byName(now.secrets).has(secret)) used.push({ label: `the secret \`${secret}\``, what: "is gone", lines: [`Secrets now: ${now.secrets.map((s) => s.name).join(", ") || "none"}`] });
  return { used, added, rest };
}

/**
 * The brief an agent needs to move a feature to the host's current surface version: what it uses that changed,
 * what's new, how it was tried, what to do and its code. Installs nothing. Throws naming the fix.
 *
 * @param {object} host  The app's surface, at the version to migrate to.
 * @param {string} source  The feature's code.
 * @param {{ contracts: object[], requests?: object[], from?: string, file?: string }} options
 *   `contracts`: the contracts the host saved, as JSON; `requests`: saved install requests. `withCode: false`
 *   leaves the code out, for an agent that just sent it.
 */
export async function migrationBrief(host, source, { contracts, requests = [], from, file, withCode = true } = {}) {
  if (typeof source !== "string" || !source.trim()) throw new Error("graft migrate needs the feature's code");
  const hash = hashOf(source);
  const hashes = [hash, hashOf(source.trimEnd()), hashOf(source.trimEnd() + "\n")];
  const request = hashes.map((h) => requests.find((r) => r?.hash === h)).find(Boolean);
  const { contract: was, why } = contractFor(host, contracts, { from, request });
  const now = host.contract;
  const names = [...new Set([...was.capabilities, ...now.capabilities, ...was.builtins, ...now.builtins].map((c) => c.name))];
  let shape;
  try {
    const sandbox = await Sandbox.create({ source, filename: "feature.js", capabilityNames: names, limits: now.limits, onCall: () => Promise.reject(new Error("not while the feature loads")), onLog: () => {} });
    try {
      shape = sandbox.describe();
    } finally {
      sandbox.dispose();
    }
  } catch (error) {
    throw new Error(`The feature didn't load, so there's nothing to migrate: ${error.message}`);
  }
  const name = shape.name ?? "Untitled feature";
  const problems = unfit(shape, usesOf(was, shape), now);
  const { used, added, rest } = changes(shape, was, now);
  const as = file ?? request?.file ?? "my-feature.js";
  const tried = request?.tried?.length ? request.tried : null;
  const fence = "`".repeat(Math.max(3, ...(source.match(/`+/g) ?? []).map((run) => run.length + 1)));
  const block = (items) => items.flatMap(({ label, what, lines }) => [`- ${label[0].toUpperCase()}${label.slice(1)} ${what}.`, ...lines.map((l) => `  - ${l}`)]);
  const out = [
    `# Migrate "${name}" to ${host.name} ${now.version}`,
    "",
    `"${name}" was written for ${host.name} ${was.version} (${why}). ${problems.length
      ? `${now.version} changed what it uses, so it can't run as it is: ${problems.join("; ")}.`
      : used.length
        ? `It still fits ${now.version}, but something it uses changed. Check that it still does the right thing.`
        : `Nothing it uses changed in ${now.version}, so its code can stay as it is.`}`,
    "",
    "## What it uses that changed",
    "",
    ...(used.length ? block(used) : ["Nothing."]),
    "",
    `## New in ${now.version}`,
    "",
    ...(added.length ? added.map(({ label, what }) => `- ${label[0].toUpperCase()}${label.slice(1)}: ${what}`) : ["Nothing."]),
    ...(rest.length ? ["", `Also changed, but not used by this feature: ${rest.map(({ label, what }) => `${label} ${what}`).join("; ")}.`] : []),
    "",
    "## What to do",
    "",
    `1. Read ${host.name}'s GRAFT.md for ${now.version} (\`graft guide\`, or the \`guide\` tool): it is the whole API now.`,
    `2. Change only what ${now.version} needs; if its calls already fit, the code can stay the same, and installing it again is enough. Keep \`export const name\`, the commands' names and input, and the keys and values it keeps in \`graft.storage\`, so the person's saved data and habits carry over.`,
    "3. Watch for units, defaults and meaning: a field can keep its name and type and still mean something else, or do something else when you leave it out. Compare the descriptions above, sentence by sentence.",
    `4. Try it with \`graft try\`${tried ? ", first with the steps it was tried with before" : ""}. Run every command and event it has, and check the sample data after each.`,
    "5. Ask a person to install it: `request_install`, or hand them the file. They install it under the same name as before, so its saved data carries over. This brief installs nothing.",
    "",
    "## How it was tried before",
    "",
    ...(tried ? ["It passed with these steps, on the old version. Change their input only where the new version needs it:", "", "```bash", triedLine(as, tried), "```"]
      : ["No steps were saved with it."]),
    "",
    `It has these commands: ${shape.commands.map((c) => `${JSON.stringify(c.name)}${c.input ? ` (takes ${renderShape(c.input)})` : ""}`).join(", ") || "none"}. It listens for: ${shape.on.join(", ") || "nothing"}.`,
    "",
    "## Its code",
    "",
    ...(withCode ? [hash, "", `${fence}js`, source.trimEnd(), fence] : [`The code you sent, ${hash}.`]),
  ];
  return { name, hash, from: was.version, to: now.version, fits: problems.length === 0, problems, changed: used.map(({ label, what }) => `${label} ${what}`), tried, markdown: out.join("\n") + "\n" };
}
