import { Sandbox } from "./sandbox.js";
import { checkShape, renderShape, FORBIDDEN } from "./shape.js";
import { renderGuide } from "./describe.js";

const DEFAULT_LIMITS = { ms: 5000, memoryMB: 32, calls: 1000 };
const AUDIT_KEEP = 1000;
const LOGS_KEEP = 100;
const POLICY_MS = 2000;
export const SPEC = "graft/0.1";
const NAME = /^[a-zA-Z]\w*(\.[a-zA-Z]\w*)*$/;

/**
 * Open a surface on your app: the capabilities features may call and the
 * events they may react to.
 *
 * @param {object} spec
 * @param {string} spec.name                 Your app's name.
 * @param {string} [spec.about]              One or two sentences about the app, for feature authors.
 * @param {string} [spec.version]            Surface version, e.g. "1.0.0".
 * @param {Record<string, Capability>} [spec.capabilities]
 * @param {Record<string, string>} [spec.events]   Event name -> what it means and its payload.
 * @param {(user: string, scope: string) => boolean | Promise<boolean>} [spec.canGrant]
 *   Company policy: may this user grant this scope? Checked at install and on every call. Only `true` allows.
 * @param {(entry: AuditEntry) => void} [spec.audit]  Called for every capability call.
 * @param {{ ms?: number, memoryMB?: number, calls?: number }} [spec.limits]  Per run of a command or event handler.
 *
 * @typedef {object} Capability
 * @property {string} does                   What it does, in a sentence.
 * @property {string} [scope]                Permission scope; defaults to the capability's name.
 * @property {Record<string, string>} [input] Field -> "string" | "number" | "boolean" | "object" | "array" | "any", "?" suffix for optional.
 * @property {(input: object, who: { user: string, feature: string, featureId: string }) => any} run
 *   Return JSON-safe data. Throw a plain `new Error(message)` to send that message to the feature;
 *   any other error is reported to the feature as an internal error and kept in the audit log.
 *
 * @typedef {{ at: string, user: string, feature: string, featureId: string, capability: string, ok: boolean, ms: number, error?: string }} AuditEntry
 */
export function surface(spec) {
  return new Surface(spec);
}

class Refusal extends Error {}

class Surface {
  #features = new Set();
  #nextId = 1;
  auditLog = [];

  constructor({ name, about = "", version = "0.1.0", capabilities = {}, events = {}, canGrant = () => true, audit, limits = {} }) {
    if (!name) throw new Error("A surface needs a name");
    for (const [key, cap] of Object.entries(capabilities)) {
      if (!NAME.test(key)) throw new Error(`Capability name "${key}" should look like "notes.list"`);
      if (key === "call" || key.startsWith("call.")) throw new Error(`"call" is reserved; rename capability "${key}"`);
      if (typeof cap.run !== "function") throw new Error(`Capability "${key}" needs a run(input, who) function`);
      if (!cap.does) throw new Error(`Capability "${key}" needs a one-sentence "does" description`);
    }
    this.name = name;
    this.about = about;
    this.version = version;
    this.capabilities = Object.assign(Object.create(null), capabilities);
    this.events = Object.assign(Object.create(null), events);
    this.canGrant = canGrant;
    this.onAudit = audit;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /** The contract as JSON, for tools. */
  get contract() {
    return {
      spec: SPEC,
      name: this.name,
      about: this.about,
      version: this.version,
      capabilities: Object.entries(this.capabilities).map(([name, cap]) => ({
        name,
        does: cap.does,
        scope: scopeOf(name, cap),
        input: cap.input ?? {},
      })),
      events: Object.entries(this.events).map(([name, means]) => ({ name, means })),
    };
  }

  /** Every scope this surface uses. */
  get scopes() {
    return [...new Set(Object.entries(this.capabilities).map(([name, cap]) => scopeOf(name, cap)))];
  }

  /** The contract as Markdown (GRAFT.md), for people and coding agents. */
  describe() {
    return renderGuide(this.contract, renderShape);
  }

  /**
   * Install a feature for one user. `grant: ["*"]` means every scope this
   * surface has, each still subject to `canGrant`.
   *
   * @param {string} source  The feature's JavaScript (an ES module).
   * @param {{ user: string, grant?: string[], name?: string, limits?: { ms?: number, memoryMB?: number, calls?: number } }} options
   */
  async install(source, { user, grant = [], name, limits = {} } = {}) {
    if (!user) throw new Error("install() needs the user the feature acts for: install(source, { user })");

    const granted = new Set(grant.includes("*") ? this.scopes : grant);
    for (const scope of granted) {
      if (!(await this.#allowed(user, scope))) throw new Error(`${user} isn't allowed to grant "${scope}" on ${this.name}`);
    }

    let feature;
    const sandbox = await Sandbox.create({
      source,
      filename: `${name ?? "feature"}.js`,
      capabilityNames: Object.keys(this.capabilities),
      limits: { ...this.limits, ...limits },
      onCall: (capability, input, refusal) =>
        feature
          ? this.#call(feature, capability, input, refusal)
          : Promise.reject(new Error("Call capabilities from commands or event handlers, not while the feature loads")),
      onLog: (level, text) => {
        if (!feature) return;
        feature.logs.push({ at: new Date().toISOString(), level, text: clip(text, 1000) });
        if (feature.logs.length > LOGS_KEEP) feature.logs.shift();
      },
    });

    let shape;
    try {
      shape = sandbox.describe();
      for (const need of shape.needs) {
        const cap = own(this.capabilities, need);
        if (!cap) throw new Error(`needs "${clip(need, 100)}", but ${this.name} has no such capability. Available: ${Object.keys(this.capabilities).join(", ")}`);
        const scope = scopeOf(need, cap);
        if (!granted.has(scope)) throw new Error(`needs "${need}", which requires the "${scope}" scope. Grant it, or remove "${need}" from needs.`);
      }
      for (const event of shape.on) {
        if (!own(this.events, event)) throw new Error(`listens for "${clip(event, 100)}", but ${this.name} has no such event. Available: ${Object.keys(this.events).join(", ") || "none"}`);
      }
    } catch (error) {
      sandbox.dispose();
      throw new Error(`${name ?? shape?.name ?? "Feature"} ${error.message}`);
    }

    feature = new Feature({ surface: this, sandbox, user, grant: granted, shape, name, source, id: `f${this.#nextId++}` });
    this.#features.add(feature);
    return feature;
  }

  /**
   * Tell one user's features that something happened. Delivered only to
   * features that user installed, so no one sees another user's data.
   * Handlers run one at a time, in install order, so features that react to
   * the same event never race each other.
   */
  async emit(event, payload, { user } = {}) {
    if (!own(this.events, event)) throw new Error(`${this.name} has no event "${event}"`);
    if (!user) throw new Error(`emit("${event}") needs the user it concerns: emit(event, payload, { user })`);
    const deliveries = [];
    for (const f of [...this.#features].filter((f) => f.user === user && f.on.includes(event))) {
      try {
        deliveries.push({ feature: f.name, id: f.id, ok: true, result: await f._invoke("event", event, payload) });
      } catch (error) {
        deliveries.push({ feature: f.name, id: f.id, ok: false, error: error.message });
      }
    }
    return deliveries;
  }

  /** Every command available to a user, for your command palette or menu. */
  commands(user) {
    return [...this.#features]
      .filter((f) => f.user === user)
      .flatMap((f) => f.commands.map((command) => ({ feature: f.name, id: f.id, command, run: (input) => f.run(command, input) })));
  }

  /** Features installed for a user. */
  features(user) {
    return [...this.#features].filter((f) => f.user === user);
  }

  _forget(feature) {
    this.#features.delete(feature);
  }

  async #allowed(user, scope) {
    let timer;
    const tooSlow = new Promise((resolve) => (timer = setTimeout(resolve, POLICY_MS, false)));
    try {
      return (await Promise.race([Promise.resolve().then(() => this.canGrant(user, scope)), tooSlow])) === true;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async #call(feature, capability, rawInput, refusal) {
    const started = performance.now();
    const entry = { at: new Date().toISOString(), user: feature.user, feature: feature.name, featureId: feature.id, capability: clip(capability, 100), ok: false, ms: 0 };
    try {
      if (refusal) throw new Refusal(refusal);
      const cap = NAME.test(capability) ? own(this.capabilities, capability) : undefined;
      if (!cap) throw new Refusal(`${this.name} has no capability "${clip(capability, 100)}"`);
      if (!feature.needs.includes(capability)) throw new Refusal(`Add "${capability}" to this feature's needs to use it`);
      const scope = scopeOf(capability, cap);
      if (!feature.grant.has(scope)) throw new Refusal(`"${capability}" requires the "${scope}" scope, which wasn't granted`);
      if (!(await this.#allowed(feature.user, scope))) throw new Refusal(`${feature.user} is no longer allowed to use "${scope}"`);
      let input;
      let forbidden = null;
      try {
        input = JSON.parse(rawInput, (key, value) => (FORBIDDEN.has(key) ? ((forbidden = key), undefined) : value));
      } catch {
        throw new Refusal(`${capability}: input must be JSON`);
      }
      if (forbidden) throw new Refusal(`${capability}: field name "${forbidden}" is not allowed`);
      const problem = checkShape(input, cap.input ?? {});
      if (problem) throw new Refusal(`${capability}: ${problem}`);
      const result = await cap.run(input, { user: feature.user, feature: feature.name, featureId: feature.id });
      entry.ok = true;
      return result;
    } catch (error) {
      const shareable = error instanceof Refusal || error?.constructor === Error;
      entry.error = clip(shareable ? error.message : (error?.stack ?? String(error)), 2000);
      throw new Error(shareable ? clip(error.message, 500) : `${this.name} had an internal error in "${clip(capability, 100)}"`);
    } finally {
      entry.ms = Math.round(performance.now() - started);
      this.auditLog.push(entry);
      if (this.auditLog.length > AUDIT_KEEP) this.auditLog.shift();
      try {
        this.onAudit?.(entry);
      } catch {}
    }
  }
}

class Feature {
  logs = [];
  stats = { installedAt: new Date().toISOString(), runs: 0, failures: 0, lastRunAt: null, byEntry: {} };
  #source;

  constructor({ surface, sandbox, user, grant, shape, name, source, id }) {
    this.#source = source;
    this.id = id;
    this.surface = surface;
    this.sandbox = sandbox;
    this.user = user;
    this.grant = grant;
    this.name = clip(name ?? shape.name ?? "Untitled feature", 100);
    this.needs = shape.needs;
    this.commands = shape.commands;
    this.on = shape.on;
  }

  /** Run one of this feature's commands. */
  run(command, input = {}) {
    if (!this.commands.includes(command)) {
      return Promise.reject(new Error(`${this.name} has no command "${command}". It has: ${this.commands.join(", ") || "none"}`));
    }
    return this._invoke("command", command, input);
  }

  async _invoke(kind, name, payload) {
    const key = `${kind}:${name}`;
    this.stats.runs++;
    this.stats.lastRunAt = new Date().toISOString();
    this.stats.byEntry[key] = (this.stats.byEntry[key] ?? 0) + 1;
    try {
      return await this.sandbox.invoke(kind, name, payload);
    } catch (error) {
      this.stats.failures++;
      throw error;
    }
  }

  /**
   * Package this feature as a proposal for the app's maintainers: what it does,
   * what it touches, how it was actually used, and its code. They can integrate
   * it, take inspiration from it, or throw it away.
   *
   * @param {{ why?: string, request?: string }} [context]  Why it was built; a link to the original request.
   */
  giveBack({ why, request } = {}) {
    const s = this.surface;
    const calls = new Map();
    for (const e of s.auditLog) {
      if (e.featureId !== this.id) continue;
      const row = calls.get(e.capability) ?? { calls: 0, failures: 0 };
      row.calls++;
      if (!e.ok) row.failures++;
      calls.set(e.capability, row);
    }
    const scopeOf = (name) => s.capabilities[name]?.scope ?? name;
    const touches = this.needs
      .map((n) => `| \`${n}\` | \`${scopeOf(n)}\` | ${calls.get(n)?.calls ?? 0} | ${calls.get(n)?.failures ?? 0} |`)
      .join("\n");
    const entries = Object.entries(this.stats.byEntry).map(([k, n]) => `${k.replace(":", " ")} ×${n}`).join(", ") || "none yet";
    return `# Feature proposal: ${this.name}

> Built on ${s.name} (surface ${s.version}, ${SPEC}) and given back by its author.
> Maintainers: integrate it, take inspiration from it, or close it. It runs sandboxed today and needs nothing from you.
${why ? `\n**Why:** ${why}\n` : ""}${request ? `\n**Original request:** ${request}\n` : ""}
## What it does

- **Commands:** ${this.commands.map((c) => `"${c}"`).join(", ") || "none"}
- **Reacts to:** ${this.on.map((e) => `\`${e}\``).join(", ") || "nothing"}

## What it touches

| Capability | Scope | Calls | Failures |
| --- | --- | --- | --- |
${touches || "| — | — | — | — |"}

## Real use

- Installed ${this.stats.installedAt}, last run ${this.stats.lastRunAt ?? "never"}
- ${this.stats.runs} run${this.stats.runs === 1 ? "" : "s"}, ${this.stats.failures} failed: ${entries}

## Code

\`\`\`js
${this.#source.trim()}
\`\`\`
`;
  }

  uninstall() {
    this.sandbox.dispose();
    this.surface._forget(this);
  }
}

function own(table, key) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function scopeOf(name, cap) {
  return cap.scope ?? name;
}

function clip(text, max) {
  text = String(text);
  return text.length > max ? text.slice(0, max) + "…" : text;
}
