import { createHash } from "node:crypto";
import { Sandbox } from "./sandbox.js";
import {
  BUILTIN_CAPABILITIES, TIME_EVENTS, RESERVED_CAPABILITY_PREFIXES, RESERVED_EVENT_PREFIX,
  clockOf, timeNow, createStorage, isHostPattern, hostMatches, isCovered, prepareFetch, runFetch,
  limiter, NET_PER_FEATURE, NET_PER_SURFACE, secretSpec, secretValueProblem, redact,
} from "./builtins.js";
import { checkShape, renderShape, commandProblem, commandInputProblem, FORBIDDEN } from "./shape.js";
import { renderGuide } from "./describe.js";

const DEFAULT_LIMITS = { ms: 5000, memoryMB: 32, calls: 1000 };
const AUDIT_KEEP = 1000;
const LOGS_KEEP = 100;
const POLICY_MS = 2000;
export const SPEC = "graft/0.3";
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
 * @param {string[]} [spec.network]  Domains features may be granted, e.g. ["api.anthropic.com", "*.github.com"]. Default: none.
 * @param {boolean} [spec.schedule]  Run scheduled events (every.hour, every.day, every.month). Default: false.
 * @param {{ get(key: string): any, set(key: string, value: string): any }} [spec.store]
 *   Where feature storage lives. Default: in memory (lost on restart). A Map works; so does any async key-value store.
 * @param {Record<string, { domain: string, does: string, header?: string, prefix?: string }>} [spec.secrets]
 *   Keys users store with you, which you add to features' requests for one domain, e.g.
 *   { github: { domain: "api.github.com", does: "A GitHub token." } }. Sent as `Authorization: Bearer <key>`
 *   unless you set `header` (and `prefix`, "" by default for other headers). Features never see the key.
 * @param {{ get(key: string): any, set(key: string, value: string): any, delete?(key: string): any }} [spec.secretStore]
 *   Where users' secret values live, apart from feature storage. Default: in memory (lost on restart).
 * @param {typeof fetch} [spec.fetch]  The fetch used for net.fetch, e.g. to route through a proxy. Default: global fetch.
 * @param {() => Date} [spec.now]  The clock for time.now and scheduled events. Default: the system clock. Replace it to simulate time.
 *
 * @typedef {object} Capability
 * @property {string} does                   What it does, in a sentence.
 * @property {string} [scope]                Permission scope; defaults to the capability's name.
 * @property {Record<string, string>} [input] Field -> "string" | "number" | "boolean" | "object" | "array" | "any", "?" suffix for optional.
 * @property {(input: object, who: { user: string, feature: string, featureId: string }) => any} run
 *   Return JSON-safe data. Throw a plain `new Error(message)` to send that message to the feature;
 *   any other error is reported to the feature as an internal error and kept in the audit log.
 *
 * @typedef {{ at: string, user: string, feature: string, featureId: string, capability: string, ok: boolean, ms: number, error?: string, detail?: string }} AuditEntry
 */
export function surface(spec) {
  return new Surface(spec);
}

class Refusal extends Error {}

class Surface {
  #features = new Set();
  #nextId = 1;
  #storage;
  #store;
  #secretStore;
  #netSlots = limiter(NET_PER_SURFACE);
  #clock = null;
  #lastFired = new Map();
  auditLog = [];

  constructor({
    name, about = "", version = "0.1.0", capabilities = {}, events = {}, canGrant = () => true, audit, limits = {},
    network = [], schedule = false, store = new Map(), fetch = globalThis.fetch, now = () => new Date(),
    secrets = {}, secretStore = new Map(),
  }) {
    if (!name) throw new Error("A surface needs a name");
    for (const [key, cap] of Object.entries(capabilities)) {
      if (!NAME.test(key)) throw new Error(`Capability name "${key}" should look like "notes.list"`);
      if (key === "call" || key.startsWith("call.")) throw new Error(`"call" is reserved; rename capability "${key}"`);
      const reserved = RESERVED_CAPABILITY_PREFIXES.find((p) => key.startsWith(p));
      if (reserved) throw new Error(`"${reserved}" names are built in; rename capability "${key}"`);
      if (typeof cap.run !== "function") throw new Error(`Capability "${key}" needs a run(input, who) function`);
      if (!cap.does) throw new Error(`Capability "${key}" needs a one-sentence "does" description`);
    }
    for (const event of Object.keys(events)) {
      if (event.startsWith(RESERVED_EVENT_PREFIX)) throw new Error(`"${RESERVED_EVENT_PREFIX}" events are built in; rename event "${event}"`);
    }
    for (const pattern of network) {
      if (!isHostPattern(pattern)) throw new Error(`network entry "${pattern}" should be a domain like "api.example.com" or "*.example.com"`);
    }
    this.secretSpecs = Object.create(null);
    for (const [key, spec] of Object.entries(secrets)) this.secretSpecs[key] = secretSpec(key, spec, network);
    this.name = name;
    this.about = about;
    this.version = version;
    this.capabilities = Object.assign(Object.create(null), capabilities);
    this.events = Object.assign(Object.create(null), events);
    this.canGrant = canGrant;
    this.onAudit = audit;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.network = [...network];
    this.schedule = schedule;
    this.fetchImpl = fetch;
    this.now = now;
    this.#store = store;
    this.#secretStore = secretStore;
    this.#storage = createStorage(store);
    if (schedule) {
      this.#clock = setInterval(() => this.tick().catch(() => {}), 60_000);
      this.#clock.unref?.();
    }
  }

  /** Built-in capabilities this surface offers, by name. */
  get builtins() {
    return Object.fromEntries(Object.entries(BUILTIN_CAPABILITIES).filter(([name]) => name !== "net.fetch" || this.network.length));
  }

  /** Every event features may listen for, including scheduled ones. */
  get allEvents() {
    return { ...this.events, ...(this.schedule ? TIME_EVENTS : {}) };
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
      events: Object.entries(this.allEvents).map(([name, means]) => ({ name, means })),
      builtins: Object.entries(this.builtins).map(([name, b]) => ({ name, does: b.does, input: b.input })),
      network: this.network,
      secrets: Object.entries(this.secretSpecs).map(([name, s]) => ({ name, does: s.does, domain: s.domain, header: s.header })),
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
   * Store, replace or (with null) remove a user's value for one of this
   * surface's secrets. Features that user installs, granted "secret:<name>",
   * can then have it added to their requests to the secret's domain. They
   * never see it.
   */
  async setSecret(user, name, value) {
    if (!user) throw new Error("setSecret() needs the user whose secret it is: setSecret(user, name, value)");
    if (!own(this.secretSpecs, name)) throw new Error(`${this.name} has no secret "${clip(name, 100)}". Declare it in surface({ secrets }). Declared: ${Object.keys(this.secretSpecs).join(", ") || "none"}`);
    const key = JSON.stringify([user, name]);
    if (value == null) {
      if (typeof this.#secretStore.delete === "function") await this.#secretStore.delete(key);
      else await this.#secretStore.set(key, "");
      return;
    }
    const problem = secretValueProblem(value);
    if (problem) throw new Error(`The "${name}" secret wasn't stored: ${problem}`);
    await this.#secretStore.set(key, value);
  }

  /** This surface's secrets and whether a user has stored each one, for your settings screen. Never the values. */
  async secrets(user) {
    const list = [];
    for (const [name, s] of Object.entries(this.secretSpecs)) list.push({ name, does: s.does, domain: s.domain, stored: Boolean(await this.#secretValue(user, name)) });
    return list;
  }

  async #secretValue(user, name) {
    const value = await this.#secretStore.get(JSON.stringify([user, name]));
    return typeof value === "string" && value ? value : null;
  }

  /**
   * Install a feature for one user. `grant: ["*"]` means every scope this
   * surface has, each still subject to `canGrant`; other entries next to it are
   * kept, so `["*", "net:api.example.com"]` adds that domain. Network access and secrets
   * are never included in "*": grant each domain as "net:<domain>" and each
   * secret as "secret:<name>".
   *
   * Pass a stable `name` so the feature's storage survives updates. Without
   * one, storage is tied to this exact source code.
   *
   * @param {string} source  The feature's JavaScript (an ES module).
   * @param {{ user: string, grant?: string[], name?: string, limits?: { ms?: number, memoryMB?: number, calls?: number } }} options
   */
  async install(source, { user, grant = [], name, limits = {} } = {}) {
    if (!user) throw new Error("install() needs the user the feature acts for: install(source, { user })");

    const granted = new Set(grant.includes("*") ? [...this.scopes, ...grant.filter((g) => g !== "*")] : grant);
    for (const scope of granted) {
      if (!(await this.#allowed(user, scope))) throw new Error(`${user} isn't allowed to grant "${scope}" on ${this.name}`);
    }

    let feature;
    const sandbox = await Sandbox.create({
      source,
      filename: `${name ?? "feature"}.js`,
      capabilityNames: [...Object.keys(this.capabilities), ...Object.keys(this.builtins)],
      limits: { ...this.limits, ...limits },
      onCall: (capability, input, refusal) =>
        feature
          ? this.#call(feature, capability, input, refusal)
          : Promise.reject(new Error("Call capabilities from commands or event handlers, not while the feature loads")),
      onLog: (level, text) => {
        if (!feature) return;
        feature.logs.push({ at: new Date().toISOString(), level: String(level).slice(0, 20), text: clip(text, 1000) });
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
        if (!own(this.allEvents, event)) {
          const hint = event.startsWith(RESERVED_EVENT_PREFIX) && !this.schedule ? ` ${this.name} doesn't run scheduled events.` : "";
          throw new Error(`listens for "${clip(event, 100)}", but ${this.name} has no such event.${hint} Available: ${Object.keys(this.allEvents).join(", ") || "none"}`);
        }
      }
      for (const pattern of shape.network) {
        if (!isHostPattern(pattern)) throw new Error(`network entry "${clip(pattern, 100)}" should be a domain like "api.example.com"`);
        if (!isCovered(pattern, this.network)) throw new Error(`wants network access to "${pattern}", which ${this.name} doesn't allow. Allowed: ${this.network.join(", ") || "none"}`);
        if (!granted.has(`net:${pattern}`)) throw new Error(`wants network access to "${pattern}". Grant "net:${pattern}", or remove it from network.`);
      }
      for (const secret of shape.secrets) {
        const spec = own(this.secretSpecs, secret);
        if (!spec) throw new Error(`uses the secret "${clip(secret, 100)}", but ${this.name} has no such secret. Available: ${Object.keys(this.secretSpecs).join(", ") || "none"}`);
        if (!granted.has(`secret:${secret}`)) throw new Error(`uses the "${secret}" secret. Grant "secret:${secret}", or remove it from secrets.`);
        if (!shape.network.some((p) => hostMatches(spec.domain, p))) throw new Error(`uses the "${secret}" secret, which only goes to ${spec.domain}. Add "${spec.domain}" to network.`);
      }
      for (const command of shape.commands) {
        const problem = commandProblem(command);
        if (problem) throw new Error(problem);
      }
    } catch (error) {
      sandbox.dispose();
      throw new Error(`${name ?? shape?.name ?? "Feature"} ${error.message}`);
    }

    const storageKey = JSON.stringify(name ? [user, "name", name] : [user, "source", createHash("sha256").update(source).digest("hex")]);
    feature = new Feature({ surface: this, sandbox, user, grant: granted, shape, name, source, storageKey, id: `f${this.#nextId++}` });
    this.#features.add(feature);
    const { periods } = clockOf(this.now());
    for (const event of feature.on) {
      if (!(event in TIME_EVENTS)) continue;
      const key = scheduleKey(storageKey, event);
      const last = await this.#store.get(key);
      if (!last) await this.#store.set(key, periods[event]);
      this.#lastFired.set(`${feature.id}|${event}`, last || periods[event]);
    }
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

  /**
   * Every command available to a user, for your command palette or menu. Each
   * has `does` (a sentence, or null) and `input` (a shape like a capability's,
   * or null if the command didn't declare one), so you can render a form.
   */
  commands(user) {
    return [...this.#features]
      .filter((f) => f.user === user)
      .flatMap((f) =>
        f.commands.map((command) => {
          const { does, input } = f._commandSpecs.get(command);
          return { feature: f.name, id: f.id, command, does, input: input && { ...input }, run: (value) => f.run(command, value) };
        }),
      );
  }

  /** Features installed for a user. */
  features(user) {
    return [...this.#features].filter((f) => f.user === user);
  }

  /**
   * Fire any scheduled events that are due. Runs every minute on its own when
   * `schedule: true`; call it yourself to drive time from your own scheduler or tests.
   * Missed periods fire once, not once per missed period, including periods
   * missed while the host was down (the last period fired is kept in the store).
   */
  async tick(now = this.now()) {
    const { payload, periods } = clockOf(now);
    const deliveries = [];
    for (const f of [...this.#features]) {
      for (const event of f.on) {
        if (!(event in TIME_EVENTS)) continue;
        const key = `${f.id}|${event}`;
        const last = this.#lastFired.get(key);
        if (!this.#features.has(f) || last === undefined || periods[event] <= last) continue;
        this.#lastFired.set(key, periods[event]);
        await this.#store.set(scheduleKey(f.storageKey, event), periods[event]);
        try {
          deliveries.push({ feature: f.name, id: f.id, event, ok: true, result: await f._invoke("event", event, { ...payload, previous: last }) });
        } catch (error) {
          deliveries.push({ feature: f.name, id: f.id, event, ok: false, error: error.message });
        }
      }
    }
    return deliveries;
  }

  /** Stop the scheduler. */
  close() {
    if (this.#clock) clearInterval(this.#clock);
    this.#clock = null;
  }

  _forget(feature) {
    this.#features.delete(feature);
    for (const event of Object.keys(TIME_EVENTS)) this.#lastFired.delete(`${feature.id}|${event}`);
    if (JSON.parse(feature.storageKey)[1] === "source" && typeof this.#store.delete === "function") {
      Promise.resolve(this.#store.delete(feature.storageKey)).catch(() => {});
    }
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
      if (NAME.test(capability) && own(this.builtins, capability)) {
        const text = toJson(await this.#builtin(feature, capability, parseInput(capability, rawInput), entry));
        entry.ok = true;
        return text;
      }
      const cap = NAME.test(capability) ? own(this.capabilities, capability) : undefined;
      if (!cap) throw new Refusal(`${this.name} has no capability "${clip(capability, 100)}"`);
      if (!feature.needs.includes(capability)) throw new Refusal(`Add "${capability}" to this feature's needs to use it`);
      const scope = scopeOf(capability, cap);
      if (!feature.grant.has(scope)) throw new Refusal(`"${capability}" requires the "${scope}" scope, which wasn't granted`);
      if (!(await this.#allowed(feature.user, scope))) throw new Refusal(`${feature.user} is no longer allowed to use "${scope}"`);
      const input = parseInput(capability, rawInput);
      const problem = checkShape(input, cap.input ?? {});
      if (problem) throw new Refusal(`${capability}: ${problem}`);
      const text = toJson(await cap.run(input, { user: feature.user, feature: feature.name, featureId: feature.id }));
      entry.ok = true;
      return text;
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

  async #builtin(feature, name, input, entry) {
    const problem = checkShape(input, BUILTIN_CAPABILITIES[name].input);
    if (problem) throw new Refusal(`${name}: ${problem}`);
    const fail = (message) => {
      throw new Refusal(message);
    };
    if (name === "time.now") return timeNow(this.now());
    if (name.startsWith("storage.")) return this.#storage(feature.storageKey, name, input, fail);
    const request = prepareFetch(input, fail);
    entry.detail = `${request.init.method} ${request.host}`;
    const pattern = feature.network.find((p) => hostMatches(request.host, p) && feature.grant.has(`net:${p}`));
    if (!pattern || !this.network.some((p) => hostMatches(request.host, p))) {
      fail(`net.fetch: ${request.host} isn't allowed for this feature. Add it to network and grant "net:${request.host}"${this.network.length ? ` (${this.name} allows: ${this.network.join(", ")})` : ""}`);
    }
    if (!(await this.#allowed(feature.user, `net:${pattern}`))) fail(`${feature.user} is no longer allowed to use "net:${pattern}"`);
    const value = input.secret === undefined ? null : await this.#attachSecret(feature, input.secret, request, entry, fail);
    const response = await feature.netSlots(() => this.#netSlots(() => runFetch(this.fetchImpl, request, this.limits.ms)));
    return value ? redact(response, value) : response;
  }

  /** Add a user's secret to a request, after every check; returns the value so the response can be scrubbed of it. */
  async #attachSecret(feature, name, request, entry, fail) {
    entry.detail += ` with secret ${clip(name, 100)}`;
    const spec = NAME.test(name) ? own(this.secretSpecs, name) : undefined;
    if (!spec || !feature.secrets.includes(name) || !feature.grant.has(`secret:${name}`)) {
      fail(`net.fetch: this feature can't use the secret "${clip(name, 100)}". Add it to secrets and grant "secret:${clip(name, 100)}"`);
    }
    if (request.host !== spec.domain) fail(`net.fetch: the "${name}" secret only goes to ${spec.domain}, not ${request.host}`);
    if (!(await this.#allowed(feature.user, `secret:${name}`))) fail(`${feature.user} is no longer allowed to use "secret:${name}"`);
    const theirs = Object.keys(request.init.headers).find((h) => h.toLowerCase() === spec.header.toLowerCase());
    if (theirs) fail(`net.fetch: don't set the "${theirs}" header yourself; the "${name}" secret sets it`);
    const value = await this.#secretValue(feature.user, name);
    if (!value) fail(`net.fetch: ${feature.user} hasn't stored the "${name}" secret. Ask them to add it in ${this.name}`);
    request.init.headers[spec.header] = spec.prefix + value;
    return value;
  }
}

/** A capability's result as JSON text. A result that isn't JSON (BigInt, cycles) is the host's bug, so it's an internal error. */
function toJson(result) {
  try {
    return JSON.stringify(result === undefined ? null : result) ?? "null";
  } catch (error) {
    throw new TypeError(`result isn't JSON: ${error.message}`);
  }
}

function scheduleKey(storageKey, event) {
  return JSON.stringify(["schedule", ...JSON.parse(storageKey), event]);
}

function parseInput(capability, rawInput) {
  let forbidden = null;
  let input;
  try {
    input = JSON.parse(rawInput, (key, value) => (FORBIDDEN.has(key) ? ((forbidden = key), undefined) : value));
  } catch {
    throw new Refusal(`${capability}: input must be JSON`);
  }
  if (forbidden) throw new Refusal(`${capability}: field name "${forbidden}" is not allowed`);
  return input;
}

class Feature {
  logs = [];
  stats = { installedAt: new Date().toISOString(), runs: 0, failures: 0, lastRunAt: null, byEntry: {} };
  #source;

  constructor({ surface, sandbox, user, grant, shape, name, source, storageKey, id }) {
    this.#source = source;
    this.storageKey = storageKey;
    this.netSlots = limiter(NET_PER_FEATURE);
    this.id = id;
    this.surface = surface;
    this.sandbox = sandbox;
    this.user = user;
    this.grant = grant;
    this.name = clip(name ?? shape.name ?? "Untitled feature", 100);
    this.needs = shape.needs;
    this.commands = shape.commands.map((c) => c.name);
    this._commandSpecs = new Map(shape.commands.map((c) => [c.name, { does: c.does == null ? null : clip(c.does, 500), input: c.input ?? null }]));
    this.on = shape.on;
    this.network = shape.network;
    this.secrets = shape.secrets;
  }

  /**
   * Run one of this feature's commands. If the command declared an input
   * shape, `input` must fit it, or the run is refused before the feature sees it.
   */
  run(command, input = {}) {
    if (!this.commands.includes(command)) {
      return Promise.reject(new Error(`${this.name} has no command "${command}". It has: ${this.commands.join(", ") || "none"}`));
    }
    const shape = this._commandSpecs.get(command).input;
    const problem = shape && commandInputProblem(command, input, shape);
    if (problem) return Promise.reject(new Error(problem));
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
      const secret = e.detail?.match(/ with secret (\S+)$/)?.[1];
      for (const key of [e.capability, secret && `secret ${secret}`]) {
        if (!key) continue;
        const row = calls.get(key) ?? { calls: 0, failures: 0 };
        row.calls++;
        if (!e.ok) row.failures++;
        calls.set(key, row);
      }
    }
    const scopeOf = (name) => s.capabilities[name]?.scope ?? name;
    const touches = [
      ...this.needs.map((n) => `| \`${n}\` | \`${scopeOf(n)}\` | ${calls.get(n)?.calls ?? 0} | ${calls.get(n)?.failures ?? 0} |`),
      ...this.network.map((d) => `| \`net.fetch\` → ${d} | \`net:${d}\` | ${calls.get("net.fetch")?.calls ?? 0} | ${calls.get("net.fetch")?.failures ?? 0} |`),
      ...this.secrets.map((n) => `| \`net.fetch\` with secret \`${n}\` | \`secret:${n}\` | ${calls.get(`secret ${n}`)?.calls ?? 0} | ${calls.get(`secret ${n}`)?.failures ?? 0} |`),
    ].join("\n");
    const takes = (input) => (input ? ` ${renderShape(input)}` : "");
    const entries = Object.entries(this.stats.byEntry).map(([k, n]) => `${k.replace(":", " ")} ×${n}`).join(", ") || "none yet";
    return `# Feature proposal: ${this.name}

> Built on ${s.name} (surface ${s.version}, ${SPEC}) and given back by its author.
> Maintainers: integrate it, take inspiration from it, or close it. It runs sandboxed today and needs nothing from you.
${why ? `\n**Why:** ${why}\n` : ""}${request ? `\n**Original request:** ${request}\n` : ""}
## What it does

- **Commands:** ${this.commands.map((c) => `"${c}"${takes(this._commandSpecs.get(c).input)}`).join(", ") || "none"}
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
