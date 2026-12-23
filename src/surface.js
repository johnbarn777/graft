import { Sandbox } from "./sandbox.js";
import { both, causeNow, causedBy, onItsOwn, watchNow, NOTHING } from "./cause.js";
import { sha256 } from "./sha256.js";
import { hostError, oneAtATime, savedIn } from "./saved.js";
import {
  BUILTIN_CAPABILITIES, TIME_EVENTS, TIME_LABELS, RESERVED_CAPABILITY_PREFIXES, RESERVED_EVENT_PREFIX, BEFORE_PREFIX,
  clockOf, timeNow, zoneProblem, createStorage, isHostPattern, hostMatches, isCovered, prepareFetch, runFetch,
  limiter, NET_PER_FEATURE, NET_PER_SURFACE, secretSpec, secretValueProblem, redact,
} from "./builtins.js";
import { canonical, checkShape, renderShape, commandProblem, commandInputProblem, shapeProblem, forbiddenKey, FORBIDDEN } from "./shape.js";
import { openInput } from "./schema.js";
import { renderGuide } from "./describe.js";
import { breakingPart, unfit, usesOf, versionProblem } from "./versions.js";
import { plain, renderLiveRequest } from "./request.js";
import { EXTENSION_OPTIONS, AUDIT_BATCH, graftDefinition, installPayload } from "./extensions.js";

const DEFAULT_LIMITS = { ms: 5000, memoryMB: 32, calls: 1000 };
const AUDIT_KEEP = 1000;
const LOGS_KEEP = 100;
const POLICY_MS = 2000;
const EFFECTS = ["read", "write", "destructive"];
const APPROVAL_MS = 24 * 60 * 60 * 1000;
const APPROVALS_WAITING = 20;
/** The longest command and input kept with an approval, to offer running it again. */
const RUN_KEEP = 10_000;
/** The most characters of a capability's explain that an approval shows. */
const EXPLAINED = 300;
const REQUESTS_KEEP = 20;
let surfaces = 0;
const REQUESTS_SIZE = 2 * 1024 * 1024;
export const SPEC = "graft/0.3";
const NAME = /^[a-zA-Z]\w*(\.[a-zA-Z]\w*)*$/;

/**
 * Open a surface on your app: the capabilities features may call and the
 * events they may react to.
 *
 * @param {object} spec
 * @param {string} spec.name                 Your app's name.
 * @param {string} [spec.about]              One or two sentences about the app, for feature authors.
 * @param {string} [spec.version]            Surface version, e.g. "1.0.0" (semver). Change the first number when you
 *   remove or narrow something: `restore()` then runs only the installed features that still fit, and keeps the rest.
 * @param {Record<string, Capability>} [spec.capabilities]  A capability's `input` is a flat shape like
 *   { title: "string", limit: "number?" }, a JSON Schema of an object, or a schema such as zod's z.object({ ... }).
 *   `label` is a short sentence for people, shown where they grant or approve it instead of `does`, and
 *   `explain(input, who)` says what an approval's input stands for, like the title behind an id.
 * @param {Record<string, string | { means: string, deprecated?: string }>} [spec.events]   Event name -> what it means and its payload.
 * @param {Record<string, { means: string, scope?: string, changes?: Record<string, string>, deprecated?: string }>} [spec.before]
 *   Actions features may stop or change before you do them, e.g. { "transactions.import": { means: "...",
 *   scope: "transactions:write", changes: { transactions: "array" } } }. Call `before(action, payload, { user })`
 *   first, and do the action only if it wasn't vetoed, with the payload it returns. Features can change only
 *   the fields in `changes` (none if absent); you still check what they hand back, as you would any input.
 * @param {(user: string, scope: string) => boolean | Promise<boolean>} [spec.canGrant]
 *   Company policy: may this user grant this scope? Checked at install and on every call. Only `true` allows.
 * @param {(entry: AuditEntry) => any} [spec.audit]  Called for every capability call, install and uninstall. One that fails is ignored.
 * @param {{ ms?: number, memoryMB?: number, calls?: number }} [spec.limits]  Per run of a command or event handler.
 * @param {string[]} [spec.network]  Domains features may be granted, e.g. ["api.anthropic.com", "*.github.com"]. Default: none.
 * @param {boolean} [spec.schedule]  Run scheduled events (every.hour, every.day, every.month). Default: false.
 * @param {{ get(key: string): any, set(key: string, value: string): any, delete?(key: string): any, swap?(key: string, from: string | null, to: string): any }} [spec.store]
 *   Where feature storage, installs and approvals live. Default: in memory (lost on restart). A Map works; so does
 *   any async key-value store. Call `restore()` at startup to run saved installs again. If several processes use
 *   one store (web and worker), give it `swap`: save `to` only if the saved text is still `from` (null: nothing is
 *   saved), in one atomic step, and return whether it did.
 * @param {("read" | "write" | "destructive")[]} [spec.approve]
 *   Effects that need the user's approval for each call. Default: ["destructive"]. A call that needs one doesn't
 *   wait: it fails with "waiting for approval", and `await` `approvals(user)`, `approve(id)` and `deny(id)` let a person answer.
 *   Once approved, the same feature calling the same capability with the same input goes through, once.
 * @param {Record<string, { domain: string, does: string, header?: string, prefix?: string }>} [spec.secrets]
 *   Keys users store with you, which you add to features' requests for one domain, e.g.
 *   { github: { domain: "api.github.com", does: "A GitHub token." } }. Sent as `Authorization: Bearer <key>`
 *   unless you set `header` (and `prefix`, "" by default for other headers). Features never see the key.
 * @param {{ get(key: string): any, set(key: string, value: string): any, delete?(key: string): any }} [spec.secretStore]
 *   Where users' secret values live, apart from feature storage. Default: in memory (lost on restart).
 * @param {typeof fetch} [spec.fetch]  The fetch used for net.fetch, e.g. to route through a proxy. Default: global fetch.
 * @param {() => Date} [spec.now]  The clock for time.now and scheduled events. Default: the system clock. Replace it to simulate time.
 * @param {string | ((user: string) => string | undefined | Promise<string | undefined>)} [spec.timeZone]
 *   Each user's IANA time zone, for time.now and scheduled events: one zone for everyone ("Europe/Paris"),
 *   or a function that looks up the user's. Default, and whenever the function fails, takes over 2 s or
 *   returns nothing or an unknown zone: the zone the app runs in.
 * @param {() => Promise<{ surface: object, user: string, actions?: Record<string, { does: string, run: (input: object) => any }>, show?: () => any, close?: () => any }>} [spec.devMode]
 *   Developer mode, for `graft try`: open a fresh copy of your app on sample data and return a new surface over it,
 *   the sample user, and optionally steps of your own (`--sync`), `show()` for the sample data after a run, and
 *   `close()`. Steps and `show` return titled sections; `ok: false` among them marks a problem. Default: none.
 * @param {{ user: string } & Record<string, any>} [spec.extensions]
 *   Open Graft's own surface on your app, as `app.extensions`, and say who installs extensions there: features that
 *   check every install (before.feature.install) and receive the audit log (audit.written). It takes the options of
 *   surface() that aren't Graft's own: canGrant, audit, limits, network, secrets, secretStore, store, fetch, now,
 *   timeZone, approve and schedule; fetch and now default to this surface's. Default: none.
 * @param {(headers: Record<string, string>) => any} [spec.authenticate]
 *   Who is calling, for `serve`: given a request's headers (names in lowercase), return the signed-in user's id, or
 *   nothing to refuse, now or as a promise. Return { user, scopes: ["notes:read"] } if their key is limited: whatever
 *   the agent runs may then use only those scopes, however much a feature was granted. Asked on every request. Default: none, and the surface can't be served.
 * The types of the public API are in index.d.ts, which test/types.test.js checks against this code.
 *
 * @typedef {import("./index.d.ts").Capability} Capability
 * @typedef {import("./index.d.ts").AuditEntry} AuditEntry
 * @typedef {import("./index.d.ts").Approval} Approval
 * @typedef {import("./index.d.ts").InstallRequest} InstallRequest
 */
export function surface(spec) {
  return new Surface(spec);
}

class Refusal extends Error {}

class Surface {
  #features = new Set();
  /** Each capability's input as openInput read it: its JSON for the contract, and its check. */
  #inputs = new Map();
  #storage;
  #saved;
  /** Which surface of this process it is: features of two may have the same id. */
  #number = ++surfaces;
  /** One look at a user's saved installs at a time. */
  #inOrder = oneAtATime();
  /** user -> the text of their saved installs, as last read here. */
  #seen = new Map();
  /** Users a feature was added for since the last look at them began: what that look read may be older. */
  #added = new Set();
  /** Ids being installed or already uninstalled here: never started from the store. */
  #mine = new Set();
  /** Features whose uninstall failed, which uninstall() on them finishes. */
  #unfinished = new Set();
  /** Whether restore() was called, so installs from other processes run here too. */
  #joined = false;
  #secretStore;
  #netSlots = limiter(NET_PER_SURFACE);
  #clock = null;
  #lastFired = new Map();
  #kept = new Map();
  #auditQueue = [];
  #auditDropped = 0;
  #exporting = null;
  auditLog = [];

  constructor({
    name, about = "", version = "0.1.0", capabilities = {}, events = {}, canGrant = () => true, audit, limits = {},
    network = [], schedule = false, store = new Map(), fetch = globalThis.fetch, now = () => new Date(),
    secrets = {}, secretStore = new Map(), before = {}, timeZone, approve = ["destructive"], devMode, extensions, authenticate,
  }) {
    if (devMode !== undefined && typeof devMode !== "function") {
      throw new Error("devMode should be a function that returns { surface, user }: a new surface over sample data, and the sample user");
    }
    this.devMode = devMode;
    watchNow()?.made.add(this);
    if (authenticate !== undefined && typeof authenticate !== "function") {
      throw new Error("authenticate should be a function that takes a request's headers and returns the signed-in user's id, or nothing to refuse");
    }
    this.authenticate = authenticate;
    if (typeof timeZone === "string") {
      const problem = zoneProblem(timeZone);
      if (problem) throw new Error(`timeZone: ${problem}`);
    } else if (timeZone !== undefined && typeof timeZone !== "function") {
      throw new Error(`timeZone should be a zone name like "America/New_York", or a function (user) => zone`);
    }
    this.timeZone = timeZone;
    if (!name) throw new Error("A surface needs a name");
    const unversioned = versionProblem(version);
    if (unversioned) throw new Error(`${name}'s ${unversioned}`);
    for (const [key, cap] of Object.entries(capabilities)) {
      if (!NAME.test(key)) throw new Error(`Capability name "${key}" should look like "notes.list"`);
      if (key === "call" || key.startsWith("call.")) throw new Error(`"call" is reserved; rename capability "${key}"`);
      const reserved = RESERVED_CAPABILITY_PREFIXES.find((p) => key.startsWith(p));
      if (reserved) throw new Error(`"${reserved}" names are built in; rename capability "${key}"`);
      if (typeof cap.run !== "function") throw new Error(`Capability "${key}" needs a run(input, who) function`);
      if (!cap.does) throw new Error(`Capability "${key}" needs a one-sentence "does" description`);
      checkLabel(`Capability "${key}"`, cap);
      if (cap.explain !== undefined && typeof cap.explain !== "function") throw new Error(`Capability "${key}" explain should be a function from the input to a short text for the person asked to approve a call, like async ({ id }, { user }) => (await titleOf(user, id))`);
      if (cap.effect !== undefined && !EFFECTS.includes(cap.effect)) throw new Error(`Capability "${key}" effect should be "read", "write" or "destructive"`);
      checkDeprecated(`Capability "${key}"`, cap);
      this.#inputs.set(key, openInput(cap.input ?? {}, `Capability "${key}"`));
    }
    if (!Array.isArray(approve) || !approve.every((e) => EFFECTS.includes(e))) {
      throw new Error(`approve should list the effects that need the user's approval, from "read", "write" and "destructive", like ["destructive"]`);
    }
    this.approvalEffects = [...new Set(approve)];
    const eventNotes = Object.create(null);
    const eventLabels = { ...TIME_LABELS };
    for (const [event, means] of Object.entries(events)) {
      if (event.startsWith(RESERVED_EVENT_PREFIX)) throw new Error(`"${RESERVED_EVENT_PREFIX}" events are built in; rename event "${event}"`);
      if (event.startsWith(BEFORE_PREFIX)) throw new Error(`"${BEFORE_PREFIX}" names are for hooks; declare "${event.slice(BEFORE_PREFIX.length)}" in before, not events`);
      if (means !== null && typeof means === "object") {
        if (typeof means.means !== "string" || !means.means) throw new Error(`Event "${event}" needs a "means" sentence: what happened, and its payload`);
        checkDeprecated(`Event "${event}"`, means);
        checkLabel(`Event "${event}"`, means);
        eventNotes[event] = means.deprecated;
        eventLabels[event] = means.label;
      }
    }
    this.hooks = Object.create(null);
    for (const [key, hook] of Object.entries(before)) {
      if (!NAME.test(key)) throw new Error(`Before hook name "${key}" should look like "transactions.import"`);
      if (!hook || typeof hook.means !== "string" || !hook.means) throw new Error(`Before hook "${key}" needs a "means" sentence: what is about to happen, and its payload`);
      if (hook.scope !== undefined && (typeof hook.scope !== "string" || !hook.scope)) throw new Error(`Before hook "${key}" scope should be a string, like "transactions:write"`);
      checkDeprecated(`Before hook "${key}"`, hook);
      checkLabel(`Before hook "${key}"`, hook);
      const problem = hook.changes == null ? null : shapeProblem(hook.changes, `Before hook "${key}" changes`);
      if (problem) throw new Error(problem);
      const changes = hook.changes && Object.keys(hook.changes).length ? { ...hook.changes } : null;
      this.hooks[key] = { means: hook.means, scope: hook.scope ?? `${BEFORE_PREFIX}${key}`, changes, ...labelOf(hook), ...(hook.deprecated && { deprecated: hook.deprecated }) };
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
    this.events = Object.assign(Object.create(null), Object.fromEntries(Object.entries(events).map(([event, means]) => [event, means?.means ?? means])));
    this._eventNotes = eventNotes;
    this._eventLabels = eventLabels;
    this.canGrant = canGrant;
    this.onAudit = audit;
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.network = [...network];
    this.schedule = schedule;
    this.fetchImpl = fetch;
    this.now = now;
    this.#saved = savedIn(store);
    this.#secretStore = secretStore;
    this.#storage = createStorage(this.#saved);
    /** Graft's own surface on this app, where extensions are installed, or null. */
    this.extensions = null;
    if (extensions !== undefined) {
      if (extensions === null || typeof extensions !== "object" || Array.isArray(extensions)) {
        throw new Error('extensions should be an object naming who installs them, like extensions: { user: "admin" }');
      }
      const { user, ...options } = extensions;
      if (typeof user !== "string" || !user) {
        throw new Error('extensions needs the user who installs them, like extensions: { user: "admin" }: that user\'s extensions are asked about every install and sent the audit log');
      }
      const unknown = Object.keys(options).find((k) => !EXTENSION_OPTIONS.includes(k));
      if (unknown !== undefined) {
        throw new Error(`extensions.${unknown} can't be set: Graft's own surface has Graft's name, capabilities, events and before hooks. It takes user, ${EXTENSION_OPTIONS.join(", ")}`);
      }
      this.extensionsUser = user;
      this.extensions = new Surface({ ...graftDefinition(this), fetch: this.fetchImpl, now: this.now, ...options });
      this.extensions._extending = this;
    }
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
        ...labelOf(cap),
        scope: scopeOf(name, cap),
        input: this.#inputs.get(name).json,
        effect: effectOf(cap),
        approval: this.approvalEffects.includes(effectOf(cap)),
        ...(cap.deprecated && { deprecated: cap.deprecated }),
      })),
      events: Object.entries(this.allEvents).map(([name, means]) => ({ name, means, ...labelOf({ label: this._eventLabels[name] }), ...(this._eventNotes[name] && { deprecated: this._eventNotes[name] }) })),
      before: Object.entries(this.hooks).map(([name, h]) => ({ name, means: h.means, ...labelOf(h), scope: h.scope, changes: h.changes, ...(h.deprecated && { deprecated: h.deprecated }) })),
      builtins: Object.entries(this.builtins).map(([name, b]) => ({ name, does: b.does, input: b.input })),
      network: this.network,
      secrets: Object.entries(this.secretSpecs).map(([name, s]) => ({ name, does: s.does, domain: s.domain, header: s.header })),
      limits: { ...this.limits },
      devMode: typeof this.devMode === "function",
    };
  }

  /** Every scope this surface uses. */
  get scopes() {
    return [...new Set([...Object.entries(this.capabilities).map(([name, cap]) => scopeOf(name, cap)), ...Object.values(this.hooks).map((h) => h.scope)])];
  }

  /** The contract as Markdown (GRAFT.md), for people and coding agents. */
  describe() {
    return this._describe(this.contract);
  }

  _describe(contract) {
    return renderGuide(contract, this._extending ? { name: this._extending.name, capabilities: this._extending.contract.capabilities, network: this._extending.contract.network, secrets: this._extending.contract.secrets } : null);
  }

  /**
   * Calls waiting for a person's answer, and answers not yet used, oldest first.
   * Show the user each one: `label` says what it will do, `input` is exactly what with, and `explanation` (from the
   * capability's `explain`, or null) what that stands for. Then call
   * approve(id) or deny(id). An approval lasts 24 hours.
   *
   * @param {string} [user]  Only this user's. Default: everyone's.
   * @returns {Promise<Approval[]>}
   */
  async approvals(user) {
    let live;
    await this.#updateApprovals((all) => void (live = all.approvals));
    return live.filter((a) => user === undefined || a.user === user).map(shown);
  }

  /**
   * Let one waiting call go ahead: the next identical call from that feature runs, once.
   * Pass `{ user }`, the person answering, when the id comes from a request of theirs: only their own calls can be answered.
   */
  approve(id, { user } = {}) {
    return this.#answer(id, "approved", user);
  }

  /** Refuse one waiting call: the feature's identical calls fail with "said no" until it expires. Takes `{ user }` as approve does. */
  deny(id, { user } = {}) {
    return this.#answer(id, "denied", user);
  }

  async #answer(id, status, user) {
    let answered;
    await this.#updateApprovals((all) => {
      const approval = all.approvals.find((a) => a.id === id && (user === undefined || a.user === user));
      if (!approval) throw new Error(`No approval "${clip(id, 100)}" is waiting. It may have expired (approvals last 24 hours) or been used. List them with approvals(user)`);
      answered = { ...approval, status };
      return { ...all, approvals: all.approvals.map((a) => (a === approval ? answered : a)) };
    });
    return shown(answered);
  }

  /** Change the saved approvals; expired ones are left out. */
  #updateApprovals(change) {
    return this.#updateList(APPROVALS_KEY, "approvals", (all) => {
      const now = this.now().getTime();
      return change({ ...all, approvals: all.approvals.filter((a) => Date.parse(a.expiresAt) > now) });
    });
  }

  /** Use an approval for this exact call, or ask for one. Returns once there is a yes, used up; throws while there is none. */
  async #approval(feature, capability, cap, input, checked, entry, command) {
    const key = JSON.stringify([feature.id, capability, canonical(input)]);
    const run = command && JSON.stringify(command).length <= RUN_KEEP ? command : null;
    let found;
    let made;
    let explanation;
    const useOrAsk = (all) => {
      made = false;
      found = all.approvals.find((a) => a.key === key);
      if (found?.status === "approved") return { ...all, approvals: all.approvals.filter((a) => a !== found) };
      if (found) {
        if (found.status !== "waiting" || !command || JSON.stringify(run) === JSON.stringify(found.run)) return undefined;
        // Another run asks the same: after a yes, the one tried last is the one to offer again.
        const asked = { ...found, run };
        const approvals = all.approvals.map((a) => (a === found ? asked : a));
        found = asked;
        return { ...all, approvals };
      }
      if (all.approvals.filter((a) => a.user === feature.user && a.status === "waiting").length >= APPROVALS_WAITING) {
        throw new Refusal(`"${capability}" needs the user's approval, and ${APPROVALS_WAITING} calls are already waiting for it. Ask them to approve or deny those first`);
      }
      if (explanation === undefined) return undefined;
      const now = this.now();
      found = {
        id: `a${all.next}`, user: feature.user, feature: feature.name, featureId: feature.id, featureHash: feature.hash, capability, does: cap.does, label: cap.label ?? cap.does,
        input, explanation, run, status: "waiting", at: now.toISOString(), expiresAt: new Date(now.getTime() + APPROVAL_MS).toISOString(), key,
      };
      made = true;
      return { next: all.next + 1, approvals: [...all.approvals, found] };
    };
    await this.#updateApprovals(useOrAsk);
    if (!found) {
      explanation = await explained(cap, checked, callerOf(feature));
      await this.#updateApprovals(useOrAsk);
    }
    if (made && (await this.#tooLate(feature))) throw new Refusal(`${feature.name} was uninstalled, so "${capability}" didn't run`);
    entry.approval = found.id;
    if (found.status === "approved") return;
    if (found.status === "denied") {
      throw new Refusal(`The user said no to "${capability}" with this input (approval ${found.id}), so it didn't run. Don't try it again; tell the user, and ask what they want instead`);
    }
    entry.waiting = true;
    throw new Refusal(`"${capability}" is waiting for approval (${found.id}): it needs the user's yes each time, so it didn't run. ${this.name} has asked them. Stop here; once they approve, run the same command with the same input again`);
  }

  /**
   * Installs that agents asked for through `serve`, oldest first, waiting or denied. Show the user each one's
   * `markdown`: why, every scope and what it allows, and what it `replaces`. Then call approveInstall(id) or denyInstall(id).
   *
   * @param {string} [user]  Only this user's. Default: everyone's.
   * @returns {Promise<InstallRequest[]>}
   */
  async installRequests(user) {
    let saved;
    await this.#updateRequests((all) => void (saved = all.requests));
    const asked = saved.filter((r) => user === undefined || r.user === user);
    const records = await this.#installsOf(new Set(asked.map((r) => r.user)));
    return asked.map((r) => {
      const replaces = records.filter((i) => i.user === r.user && i.name === r.name).map(({ id, hash, grant }) => ({ id, hash, grant }));
      return { ...r, replaces, markdown: renderLiveRequest(this.contract, r, replaces) };
    });
  }

  /**
   * Say yes to one install request: install exactly the code and scopes it showed, for the user it's for. As with any
   * install, it replaces their feature of the same name and keeps its data. If it can't install, it stays waiting.
   * Pass `{ user }`, the person answering, when the id comes from a request of theirs: only their own can be answered.
   *
   * @returns {Promise<Feature>}
   */
  async approveInstall(id, { user } = {}) {
    const request = await this.#takeRequest(id, user);
    try {
      return await this.#install(request.source, { user: request.user, grant: request.grant, name: request.name, origin: `install request ${id}` }, null, request.tried);
    } catch (error) {
      await this.#updateRequests((all) => ({ ...all, requests: [...all.requests, request] }));
      error.message = plain(error.message);
      throw error;
    }
  }

  /** Say no to one install request. The agent that asked can see that. Takes `{ user }` as approveInstall does. */
  async denyInstall(id, { user } = {}) {
    await this.#updateRequests((all) => {
      const request = waitingRequest(all.requests, id, user);
      return { ...all, requests: all.requests.map((r) => (r === request ? { ...r, status: "denied" } : r)) };
    });
  }

  /** Take one waiting request out of the store, so that it's answered once. */
  async #takeRequest(id, user) {
    let request;
    await this.#updateRequests((all) => {
      request = waitingRequest(all.requests, id, user);
      return { ...all, requests: all.requests.filter((r) => r !== request) };
    });
    return request;
  }

  /** For serve: keep a request for the user to answer. An id is never used for anything but what it first showed. */
  async _requestInstall(user, { request, source }) {
    for (const scope of request.grant) {
      if (!(await this.#allowed(user, scope))) throw new Error(`This user isn't allowed to grant "${scope}" on ${this.name}, so nothing was requested. Write it without what needs "${scope}"`);
    }
    let saved;
    await this.#updateRequests(({ next, requests }) => {
      const theirs = requests.filter((r) => r.user === user);
      saved = theirs.find((r) => r.status === "waiting" && r.name === request.name && r.hash === request.hash && r.why === request.why && JSON.stringify([r.grant, r.tried]) === JSON.stringify([request.grant, request.tried]));
      if (saved) return undefined;
      const others = theirs.filter((r) => r.name !== request.name);
      if (others.filter((r) => r.status === "waiting").length >= REQUESTS_KEEP) throw new Error(`The user already has ${REQUESTS_KEEP} install requests waiting. Ask them to answer those first`);
      const dropped = new Set(theirs.filter((r) => r.name === request.name));
      saved = { id: `r${next}`, user, status: "waiting", at: this.now().toISOString(), ...request, source };
      const size = (r) => JSON.stringify(r).length;
      const denied = others.filter((r) => r.status === "denied");
      let total = size(saved) + others.reduce((sum, r) => sum + size(r), 0);
      while (denied.length && (denied.length >= REQUESTS_KEEP || total > REQUESTS_SIZE)) {
        const oldest = denied.shift();
        dropped.add(oldest);
        total -= size(oldest);
      }
      if (total > REQUESTS_SIZE) throw new Error(`The user's waiting install requests would hold too much code. Send a smaller feature, or ask them to answer those waiting first`);
      return { next: next + 1, requests: [...requests.filter((r) => !dropped.has(r)), saved] };
    });
    return (await this.installRequests(user)).find((r) => r.id === saved.id);
  }

  /** For serve: what graft migrate reads about a user's features: each one's hash, version and the steps it was tried with. */
  async _history(user) {
    const records = await this.#installsOf([user]);
    const asked = await this.installRequests(user);
    return [...records, ...asked].map(({ hash, surfaceVersion, tried = null }) => ({ hash, surfaceVersion, tried }));
  }

  /**
   * A user's installed features that aren't running, and why: ones restore() couldn't start. Show them next to
   * features(user), which has the running ones; uninstall(id) removes one.
   */
  async kept(user) {
    if (!user) throw new Error("kept() needs the user whose features to look up: kept(user)");
    await this.#look(user);
    return [...this.#kept.values()].filter((k) => k.user === user).map(({ id, name, error }) => ({ id, name, error }));
  }

  /** Read the saved install requests, let `change` return the new ones (or nothing to keep them), and save them. */
  #updateRequests(change) {
    return this.#updateList(REQUESTS_KEY, "requests", change);
  }

  /** Change a saved `{ next, [name]: [...] }`, where `next` numbers the next entry. */
  #updateList(key, name, change) {
    return this.#saved.update(key, (raw) => {
      const all = read(raw, { next: 1, [name]: [] }, (v) => Array.isArray(v[name]) && Number.isInteger(v.next), `${name === "requests" ? "install requests" : name}`, key);
      const next = change(all);
      return next && JSON.stringify(next);
    });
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
      if (typeof this.#secretStore.delete === "function") await this.#inSecretStore("delete", key);
      else await this.#inSecretStore("set", key, "");
      return;
    }
    const problem = secretValueProblem(value);
    if (problem) throw new Error(`The "${name}" secret wasn't stored: ${problem}`);
    await this.#inSecretStore("set", key, value);
  }

  /** This surface's secrets and whether a user has stored each one, for your settings screen. Never the values. */
  async secrets(user) {
    const list = [];
    for (const [name, s] of Object.entries(this.secretSpecs)) list.push({ name, does: s.does, domain: s.domain, stored: Boolean(await this.#secretValue(user, name)) });
    return list;
  }

  async #secretValue(user, name) {
    const value = await this.#inSecretStore("get", JSON.stringify([user, name]));
    return typeof value === "string" && value ? value : null;
  }

  /** What goes wrong in the secret store is for the host to read, not for a feature or a user. */
  async #inSecretStore(op, ...args) {
    try {
      return await this.#secretStore[op](...args);
    } catch (error) {
      throw hostError(`the secret store failed: ${error?.message ?? error}`, error);
    }
  }

  /**
   * Install a feature for one user. `grant: ["*"]` means every scope this
   * surface has, each still subject to `canGrant`; other entries next to it are
   * kept, so `["*", "net:api.example.com"]` adds that domain. Network access and secrets
   * are never included in "*": grant each domain as "net:<domain>" and each
   * secret as "secret:<name>".
   *
   * Pass a stable `name` so the feature can be updated: installing under a name
   * the user already has replaces that feature, and keeps its storage. Without
   * a name, storage is tied to this exact source code. Pass `origin` to record
   * where the code came from (a URL, a Git commit); the feature's `hash`
   * ("sha256:<hex>" of the source) is recorded either way, and in every audit entry.
   *
   * @param {string} source  The feature's JavaScript (an ES module).
   * @param {{ user: string, grant?: string[], name?: string, origin?: string, limits?: { ms?: number, memoryMB?: number, calls?: number } }} options
   */
  install(source, options = {}) {
    return this.#install(source, options, null);
  }

  /**
   * Run again every feature installed before the host restarted, with the same
   * id, code and grants. Call it once at startup, after creating the surface.
   * Each one goes through install's checks again, the policy included: one that
   * fails is kept and tried again at the next restore, until you uninstall(id) it.
   * After a breaking surface version, so is one that no longer fits: its error says what
   * changed and to run `graft migrate`. One that still fits moves to the new version.
   *
   * @returns {Promise<{ id: string, name: string | null, user: string, ok: boolean, error?: string }[]>}
   */
  async restore() {
    this.#joined = true;
    watchNow()?.used.add(this);
    const results = [];
    for (const user of (await this.#index()).users) {
      results.push(...(await this.#look(user, true)));
      await this.#finishAll(user).catch(() => {}); // Uninstalls cut short, by a crash say. Until then they're only listed as gone
    }
    return results.sort((a, b) => idNumber(a.id) - idNumber(b.id));
  }

  /**
   * Bring one user's features up to date with the store: stop those uninstalled in another process and, once
   * restore() was called, run those installed there. Events, before hooks, the schedule and runs do it themselves.
   * If several processes share the store, call it before commands(user) and features(user), which only list.
   */
  async sync(user) {
    if (!user) throw new Error("sync() needs the user whose features to look up: sync(user)");
    await this.#look(user);
  }

  /** What sync does. With `again`, also try the ones kept earlier. Returns what became of each it started. */
  #look(user, again = false) {
    return this.#inOrder(user, async () => {
      // Listed before reading: each of these was saved before it was listed, so one that isn't saved now is gone.
      const running = this.features(user);
      this.#added.delete(user);
      const raw = await this.#saved.get(installsKey(user));
      if (raw === this.#seen.get(user) && !again) return [];
      const records = readInstalls(raw, user).filter((r) => !r.gone);
      const saved = new Set(records.map((r) => r.id));
      for (const f of running) if (!saved.has(f.id)) this.#unload(f);
      for (const k of [...this.#kept.values()]) if (k.user === user && !saved.has(k.id)) this.#kept.delete(k.id);
      const results = [];
      for (const record of this.#joined ? records : []) {
        if (this.#mine.has(record.id) || (this.#kept.has(record.id) && !again) || this.features(user).some((f) => f.id === record.id)) continue;
        results.push(await this.#start(record));
      }
      if (!this.#added.has(user)) this.#seen.set(user, raw);
      return results;
    });
  }

  /** Run one saved install, or keep it with the reason it can't run. */
  async #start(record) {
    try {
      const digest = typeof record.source === "string" ? sha256(record.source) : null;
      if (`sha256:${digest}` !== record.hash) throw new Error("Its saved code doesn't match its hash, so it wasn't run. Install it again from its origin");
      const f = await this.#install(record.source, { user: record.user, grant: record.grant, name: record.name ?? undefined, origin: record.origin ?? undefined, limits: record.limits ?? {} }, record);
      this.#kept.delete(record.id);
      return { id: record.id, name: f.name, user: record.user, ok: true };
    } catch (error) {
      this.#kept.set(record.id, { id: record.id, name: record.name ?? null, user: record.user, error: error.hostOnly ? `${this.name} couldn't save it, so it isn't running. It's tried again when ${this.name} restarts` : error.message });
      return { id: record.id, name: record.name ?? null, user: record.user, ok: false, error: error.message };
    }
  }

  /** For Feature: throw unless it's still installed, here and in the store. No answer from the store is a no. */
  async _stillInstalled(feature) {
    try {
      if (this.#features.has(feature)) await this.#look(feature.user);
    } catch (error) {
      throw hostError(`${this.name} couldn't check that ${feature.name} is still installed, so it didn't run: ${error.message}`, error);
    }
    if (!this.#features.has(feature)) throw new Error(`${feature.name} was uninstalled, so it can't run. Install it again to use it`);
  }

  /**
   * Uninstall a feature by id, whether it's running or was kept by restore().
   * What it saved is deleted with it, unless another install shares it: to update a feature and keep its data, install
   * the new version under the same name instead.
   * Resolves once it's gone from the store, so it won't come back after a restart. If it fails, call it again. Pass `{ user }`, the person
   * asking, when the id comes from a request of theirs: only their own features can be uninstalled.
   */
  async uninstall(id, { user } = {}) {
    const started = performance.now();
    const feature = [...this.#features].find((f) => f.id === id && (user === undefined || f.user === user));
    if (feature) return this.#remove(feature, started);
    const record = (await this.#installsOf(user === undefined ? (await this.#index()).users : [user], true)).find((r) => r.id === id);
    if (!record && user !== undefined) throw new Error(`This user has no feature "${clip(id, 100)}". It may be uninstalled already. List theirs with features(user) and kept(user)`);
    if (!record || !(await this.#drop(record.user, id, storageKeyOf(record)))) return;
    this.#auditGone(record, started);
  }

  /**
   * Delete everything Graft keeps for a user, for when they leave or ask you to: their features, running or not, and
   * what those saved, their install requests and approvals, and their secrets. End their sessions and keys first, so that
   * nothing new is made. Runs still going can't save anything afterwards. Call it again if it fails, or to be sure.
   * It leaves one audit entry, graft.forget. What it can't reach is yours to delete: the audit entries your `audit`
   * callback saved, what extensions kept from the audit log, and secrets this surface no longer declares.
   */
  async forget(user) {
    if (typeof user !== "string" || !user) throw new Error("forget() needs the id of the user to forget: forget(user)");
    const started = performance.now();
    for (const f of this.features(user)) this.#unload(f);
    for (let more = true; more; ) {
      await this.#updateInstalls(user, (records) => (records.length ? records.map((r) => ({ ...r, gone: true })) : undefined));
      await this.#finishAll(user);
      if (!(await this.#installsOf([user], true)).length) await this.#saved.remove(installsKey(user));
      await this.#saved.update(INSTALLS_KEY, (raw) => {
        const index = readIndex(raw);
        return index.users.includes(user) ? JSON.stringify({ ...index, users: index.users.filter((u) => u !== user) }) : undefined;
      });
      more = (await this.#installsOf([user], true)).length > 0;
    }
    const others = (list) => list.filter((x) => x.user !== user);
    if (await this.#saved.get(APPROVALS_KEY)) await this.#updateApprovals((all) => ({ ...all, approvals: others(all.approvals) }));
    if (await this.#saved.get(REQUESTS_KEY)) await this.#updateRequests((all) => ({ ...all, requests: others(all.requests) }));
    for (const name of Object.keys(this.secretSpecs)) await this.setSecret(user, name, null);
    for (const f of this.features(user)) this.#unload(f);
    for (const k of [...this.#kept.values()]) if (k.user === user) this.#kept.delete(k.id);
    this.#seen.delete(user);
    this.auditLog.splice(0, Infinity, ...others(this.auditLog));
    this.#auditInstall("forget", started, { user, name: null, id: null, hash: null, version: this.version, origin: null, grant: [], outcome: "forgotten" });
  }

  /** The audit entry for a saved install that's gone. */
  #auditGone(record, started) {
    this.#auditInstall("uninstall", started, {
      user: record.user, name: record.name ?? null, id: record.id, hash: record.hash ?? null, version: record.surfaceVersion ?? null, origin: record.origin ?? null, grant: [...(record.grant ?? [])].sort(), outcome: "uninstalled",
    });
  }

  /** For Feature.uninstall. */
  _uninstall(feature) {
    if (!this.#features.has(feature) && !this.#unfinished.has(feature)) return Promise.resolve();
    const done = this.#remove(feature, performance.now());
    done.catch(() => {});
    return done;
  }

  /** Stop a running feature at once, then take it out of the store. */
  async #remove(feature, started) {
    this.#unload(feature);
    this.#unfinished.add(feature);
    const there = await this.#drop(feature.user, feature.id, feature.storageKey);
    this.#unfinished.delete(feature);
    if (!there) return;
    this.#auditInstall("uninstall", started, {
      user: feature.user, name: feature.name, id: feature.id, hash: feature.hash, version: feature.surfaceVersion, origin: feature.origin, grant: [...feature.grant].sort(), outcome: "uninstalled",
    });
  }

  /**
   * Take an install and what was kept for it out of the store. Returns whether it was there.
   * It's first marked as gone: from then on no process runs it or lets it save anything, but the list still says where
   * its data is. So whichever step fails, doing this again, forget() or restore() finishes it.
   */
  async #drop(user, id, storageKey) {
    this.#mine.add(id);
    await this.#updateInstalls(user, (records) => (records.some((r) => r.id === id) ? records.map((r) => (r.id === id ? { ...r, gone: true } : r)) : undefined));
    return this.#finish(user, id, storageKey);
  }

  /** Delete what's left of an install marked as gone, and take it off the list last. Returns whether it was on it. */
  async #finish(user, id, storageKey) {
    this.#mine.add(id);
    await this.#dropRest(id);
    if (!(await this.#installsOf([user])).some((r) => storageKeyOf(r) === storageKey)) await this.#dropData(storageKey);
    let there;
    await this.#updateInstalls(user, (records) => {
      there = records.some((r) => r.id === id);
      return there ? records.filter((r) => r.id !== id) : undefined;
    });
    return there;
  }

  /** Finish a user's uninstalls that were cut short: all, or those that saved under a storage key. */
  async #finishAll(user, storageKey) {
    for (const r of (await this.#installsOf([user], true)).filter((r) => r.gone && (!storageKey || storageKeyOf(r) === storageKey))) {
      if (await this.#finish(user, r.id, storageKeyOf(r))) this.#auditGone(r, performance.now());
    }
  }

  /** Delete what was saved under a storage key (none if null), and when its scheduled events last fired. */
  async #dropData(storageKey) {
    if (storageKey === null) return;
    await this.#saved.remove(storageKey);
    for (const event of Object.keys(TIME_EVENTS)) await this.#saved.remove(scheduleKey(storageKey, event));
  }

  /**
   * After saving something for a feature: if it was uninstalled meanwhile, here or in another process, delete that
   * again, and say so. Whoever uninstalled it marked it as gone first and deleted what was there then.
   */
  async #tooLate(feature) {
    const records = await this.#installsOf([feature.user]).catch(() => null);
    if (!records || records.some((r) => r.id === feature.id)) return false;
    await this.#dropRest(feature.id);
    // A newer version of it goes on with the same data.
    if (records.some((r) => storageKeyOf(r) === feature.storageKey)) return false;
    await this.#dropData(feature.storageKey);
    return true;
  }

  /** Take what else was kept for an install that's gone out of the store. */
  async #dropRest(id) {
    this.#kept.delete(id);
    await this.#updateApprovals((all) => (all.approvals.some((a) => a.featureId === id) ? { ...all, approvals: all.approvals.filter((a) => a.featureId !== id) } : undefined));
    for (const event of Object.keys(TIME_EVENTS)) await this.#saved.remove(firedKey(id, event));
  }

  /**
   * What a feature is and asks for, for the screen on which a person decides whether to install it: `asks` has every
   * scope it needs and what each one lets it do. Nothing is installed or saved, and it can't call anything. Throws as
   * install() does if the code doesn't fit this surface. To install it with all it asks for:
   * `install(source, { user, name, grant: asks.map((a) => a.scope) })`.
   */
  async inspect(source) {
    const sandbox = await this.#load(source, "feature", this.limits, () => null, null);
    try {
      const shape = this.#fitting(sandbox, null);
      return {
        name: nameOf(shape),
        hash: `sha256:${sha256(source)}`,
        commands: shape.commands.map((c) => ({ name: clip(c.name, 100), does: c.does == null ? null : clip(c.does, 500), input: c.input ?? null })),
        events: [...new Set(shape.on)].filter((e) => !e.startsWith(BEFORE_PREFIX)),
        asks: this._asks(shape),
      };
    } catch (error) {
      throw new Error(`Feature ${error.message}`);
    } finally {
      sandbox.dispose();
    }
  }

  /** Every scope that what a feature declares needs, and what each lets it do. */
  _asks({ needs, on, network, secrets }) {
    const does = this.contract;
    const of = (list, names) => list.filter((x) => names.includes(x.name));
    return [
      ...of(does.capabilities, needs).map((c) => ({ scope: c.scope, means: c.label ?? c.does, effect: c.effect, approval: c.approval })),
      ...of(does.before, on.filter((e) => e.startsWith(BEFORE_PREFIX)).map((e) => e.slice(BEFORE_PREFIX.length))).map((h) => ({ scope: h.scope, means: h.label ?? h.means })),
      ...[...new Set(network)].map((d) => ({ scope: `net:${d}`, means: `Send anything it can read to ${d}` })),
      ...of(does.secrets, secrets).map((s) => ({ scope: `secret:${s.name}`, means: `Use your ${s.name} key with ${s.domain}. It never sees the key` })),
    ];
  }

  /** Load a feature's code in a sandbox of its own. It can call nothing until `installed()` returns its Feature. */
  #load(source, name, limits, installed, owner) {
    if (typeof source !== "string") throw new Error("Pass the feature's source code as a string");
    return Sandbox.create({
      source,
      filename: `${name}.js`,
      capabilityNames: [...Object.keys(this.capabilities), ...Object.keys(this.builtins)],
      limits,
      owner,
      onCall: (capability, input, refusal, cause, command) => {
        const feature = installed();
        if (!feature) return Promise.reject(new Error("Call capabilities from commands or event handlers, not while the feature loads"));
        // Everything the call does in the host, its audit entry included, is this feature's doing.
        return causedBy(both({ chain: [this.#keyOf(feature.id)], scopes: null }, cause), () => this.#call(feature, capability, input, refusal, command));
      },
      onLog: (level, text, at) => {
        const logs = installed()?.logs;
        if (!logs) return;
        logs.push({ at: new Date(at).toISOString(), level: String(level).slice(0, 20), text: clip(text, 1000) });
        if (logs.length > LOGS_KEEP) logs.shift();
      },
    });
  }

  /** What a loaded feature declares, once it fits this surface and (unless null) the scopes `granted`. `fits(shape)` may check more, first. */
  #fitting(sandbox, granted, fits) {
    const shape = sandbox.describe();
    fits?.(shape);
    for (const need of shape.needs) {
      const cap = own(this.capabilities, need);
      if (!cap) throw new Error(`needs "${clip(need, 100)}", but ${this.name} has no such capability. Available: ${Object.keys(this.capabilities).join(", ")}`);
      const scope = scopeOf(need, cap);
      if (granted && !granted.has(scope)) throw new Error(`needs "${need}", which requires the "${scope}" scope. Grant it, or remove "${need}" from needs.`);
    }
    for (const event of shape.on) {
      if (event.startsWith(BEFORE_PREFIX)) {
        const hook = own(this.hooks, event.slice(BEFORE_PREFIX.length));
        if (!hook) throw new Error(`listens for "${clip(event, 100)}", but ${this.name} has no such before hook. Available: ${Object.keys(this.hooks).map((h) => BEFORE_PREFIX + h).join(", ") || "none"}`);
        if (granted && !granted.has(hook.scope)) throw new Error(`listens for "${event}", which requires the "${hook.scope}" scope. Grant it, or remove the handler.`);
        continue;
      }
      if (!own(this.allEvents, event)) {
        const hint = event.startsWith(RESERVED_EVENT_PREFIX) && !this.schedule ? ` ${this.name} doesn't run scheduled events.` : "";
        throw new Error(`listens for "${clip(event, 100)}", but ${this.name} has no such event.${hint} Available: ${Object.keys(this.allEvents).join(", ") || "none"}`);
      }
    }
    for (const pattern of shape.network) {
      if (!isHostPattern(pattern)) throw new Error(`network entry "${clip(pattern, 100)}" should be a domain like "api.example.com"`);
      if (!isCovered(pattern, this.network)) throw new Error(`wants network access to "${pattern}", which ${this.name} doesn't allow. Allowed: ${this.network.join(", ") || "none"}`);
      if (granted && !granted.has(`net:${pattern}`)) throw new Error(`wants network access to "${pattern}". Grant "net:${pattern}", or remove it from network.`);
    }
    for (const secret of shape.secrets) {
      const spec = own(this.secretSpecs, secret);
      if (!spec) throw new Error(`uses the secret "${clip(secret, 100)}", but ${this.name} has no such secret. Available: ${Object.keys(this.secretSpecs).join(", ") || "none"}`);
      if (granted && !granted.has(`secret:${secret}`)) throw new Error(`uses the "${secret}" secret. Grant "secret:${secret}", or remove it from secrets.`);
      if (!shape.network.some((p) => hostMatches(spec.domain, p))) throw new Error(`uses the "${secret}" secret, which only goes to ${spec.domain}. Add "${spec.domain}" to network.`);
    }
    for (const command of shape.commands) {
      const problem = commandProblem(command);
      if (problem) throw new Error(problem);
    }
    return shape;
  }

  async #install(source, { user, grant = [], name, origin, limits = {} } = {}, record, tried) {
    const started = performance.now();
    if (!user) throw new Error("install() needs the user the feature acts for: install(source, { user })");
    if (origin !== undefined && origin !== null && (typeof origin !== "string" || !origin)) {
      throw new Error('origin should say where the code came from, as a string, like "https://github.com/ana/budget-tools/blob/3f2c1e0/alerts.js"');
    }

    const granted = new Set(grant.includes("*") ? [...this.scopes, ...grant.filter((g) => g !== "*")] : grant);
    for (const scope of granted) {
      if (!(await this.#allowed(user, scope))) throw new Error(`This user isn't allowed to grant "${scope}" on ${this.name}`);
    }

    let feature;
    const sandbox = await this.#load(source, name ?? "feature", { ...this.limits, ...limits }, () => feature, user);
    let shape;
    const moved = Boolean(record) && (!record.surfaceVersion || breakingPart(record.surfaceVersion) !== breakingPart(this.version));
    try {
      shape = this.#fitting(sandbox, granted, (declared) => {
        shape = declared;
        if (!moved || !record.surfaceVersion) return;
        const gone = unfit(shape, record.uses ?? {}, this.contract, granted);
        if (gone.length) {
          throw new Error(`was installed for ${this.name} ${record.surfaceVersion}, and ${this.version} changed what it uses: ${gone.join("; ")}. It's kept, but not running. Run graft migrate on its code for what an agent needs to update it, and install the new version${record.name ? " under the same name: it replaces this one and keeps what it saved" : `, then remove this one with uninstall("${record.id}")`}`);
        }
      });
    } catch (error) {
      sandbox.dispose();
      throw new Error(`${name ?? shape?.name ?? "Feature"} ${error.message}`);
    }

    const digest = sha256(source);
    const storageKey = storageKeyOf({ user, name, source });
    const hash = `sha256:${digest}`;
    const kept = origin ? clip(origin, 500) : null;
    let checks;
    if (!record && this.extensions) {
      const label = nameOf(shape, name);
      const payload = installPayload(this, { user, name: label, hash, origin: kept, shape, granted, everything: grant.includes("*"), source });
      const checked = await onItsOwn(() => this.extensions.before("feature.install", payload, { user: this.extensionsUser }));
      this._onExtensions?.("feature.install", checked);
      const { vetoed } = checked;
      checks = checked.deliveries;
      if (vetoed) {
        sandbox.dispose();
        const error = `${label} wasn't installed: the "${vetoed.feature}" extension refused it: ${vetoed.reason}`;
        this.#auditInstall("install", started, { user, name: label, id: null, hash, version: this.version, origin: kept, grant: payload.grant, outcome: "refused", checks, error });
        throw new Error(error);
      }
    }
    let id = record?.id;
    let replaced = [];
    const installedAt = record?.at ?? new Date().toISOString();
    const made = { surfaceVersion: this.version, uses: usesOf(this.contract, shape) };
    if (!record) {
      try {
        // The newest id of a name stays, whichever process saves it: a later one that's saved first means trying again with a new id.
        for (let late = true; late; ) {
          this.#mine.delete(id);
          id = await this.#newId(user);
          this.#mine.add(id);
          await this.#finishAll(user, storageKey); // Or it would read what an uninstall cut short left
          await this.#updateInstalls(user, (records) => {
            replaced = name ? records.filter((r) => !r.gone && r.name === name) : [];
            late = replaced.some((r) => idNumber(r.id) > idNumber(id)) || records.some((r) => r.gone && storageKeyOf(r) === storageKey);
            if (late) return undefined;
            return [...records.map((r) => (replaced.includes(r) ? { ...r, gone: true } : r)), { id, user, name: name ?? null, origin: kept, hash, grant: [...granted], limits, source, at: installedAt, ...made, ...(tried && { tried }) }];
          });
        }
        await this.#newId(user, false); // forget() may have taken the user off the list since
      } catch (error) {
        sandbox.dispose();
        throw hostError(`${name ?? shape.name ?? "Feature"} couldn't be saved, so it wasn't installed: ${error.message}`, error);
      }
    } else {
      if (moved) {
        try {
          await this.#updateInstalls(user, (records) => records.map((r) => (r.id === id ? { ...r, ...made } : r)));
        } catch (error) {
          sandbox.dispose();
          throw hostError(`${name ?? shape.name ?? "Feature"} fits ${this.name} ${this.version}, but that couldn't be saved, so it isn't running: ${error.message}`, error);
        }
      }
    }
    const surfaceVersion = moved || !record ? this.version : record.surfaceVersion;
    feature = new Feature({ surface: this, sandbox, user, grant: granted, shape, name, source, storageKey, id, hash, origin: kept, installedAt, surfaceVersion });
    this.#features.add(feature);
    for (const r of replaced) {
      this.#mine.add(r.id);
      for (const f of this.features(user)) if (f.id === r.id) this.#unload(f);
    }
    // It may have been uninstalled elsewhere already, so the next look compares it with the store.
    this.#seen.delete(user);
    this.#added.add(user);
    this.#mine.delete(id);
    if (!record) {
      const shown = [...(grant.includes("*") ? ["*"] : []), ...granted].sort();
      this.#auditInstall("install", started, { user, name: feature.name, id, hash, version: surfaceVersion, origin: kept, grant: shown, outcome: "installed", checks: checks ?? [] });
    }
    for (const r of replaced) {
      // It's marked as gone already; if this fails, the next restore, install or uninstall under this name finishes it.
      await this.#finish(user, r.id, storageKey).catch(() => {});
      this.#auditGone(r, started);
    }
    const { periods } = feature.on.some((event) => event in TIME_EVENTS) ? clockOf(this.now(), await this.#zoneOf(user)) : {};
    for (const event of feature.on) {
      if (!(event in TIME_EVENTS)) continue;
      let last;
      await this.#saved.update(scheduleKey(storageKey, event), (saved) => (last = saved || periods[event]));
      // From here on its own: another install that shares its storage fires too.
      await this.#saved.update(firedKey(id, event), (saved) => (last = saved || last));
      this.#lastFired.set(`${feature.id}|${event}`, last);
    }
    if (periods) await this.#tooLate(feature);
    return feature;
  }

  /** A user's features that listen for an event and didn't cause it, oldest first. If the store can't be read, each run then says so. */
  #keyOf(id) {
    return `${this.#number}:${id}`;
  }

  /**
   * What led to the work being done now, as plain JSON, or null if a person or the app itself did. Save it with each
   * job you queue, and do the job in `causedBy(job.cause, fn)`: then features aren't told of what they caused through
   * a queue either, and an agent's limited key stays limited.
   */
  cause() {
    const { chain, scopes } = causeNow();
    const own = this.#keyOf("");
    const features = chain.filter((key) => key.startsWith(own)).map((key) => key.slice(own.length));
    return features.length || scopes ? { features, scopes: scopes && [...scopes] } : null;
  }

  /** Do a queued job as part of what led to it: `cause` is what `cause()` gave when it was queued. Returns what `fn` does. */
  async causedBy(cause, fn) {
    if (cause === null || cause === undefined) return fn();
    const texts = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
    if (!texts(cause.features) || !(cause.scopes === null || texts(cause.scopes))) {
      throw new Error("causedBy(cause, fn) takes what cause() returned when the job was queued, saved with it as JSON, or null");
    }
    return causedBy(both({ chain: cause.features.map((id) => this.#keyOf(id)), scopes: cause.scopes && new Set(cause.scopes) }, causeNow()), fn);
  }

  async #listeners(user, event, cause) {
    const watch = watchNow();
    if (watch && !watch.made.has(this)) watch.used.add(this);
    await this.#look(user).catch(() => {});
    return this.features(user).filter((f) => f.on.includes(event) && !cause.chain.includes(this.#keyOf(f.id)));
  }

  /**
   * Tell one user's features that something happened. Delivered only to
   * features that user installed, so no one sees another user's data.
   * Handlers run one at a time, in install order, so features that react to
   * the same event never race each other. A feature isn't told of what it
   * caused: while a capability it called runs, emit() in that same async work
   * skips it, and every feature whose call led there. `before` does the same.
   */
  async emit(event, payload, { user } = {}) {
    const cause = causeNow();
    if (!own(this.events, event)) {
      const hint = String(event).startsWith(BEFORE_PREFIX) ? `. For a before hook, call before("${event.slice(BEFORE_PREFIX.length)}", payload, { user })` : "";
      throw new Error(`${this.name} has no event "${event}"${hint}`);
    }
    if (!user) throw new Error(`emit("${event}") needs the user it concerns: emit(event, payload, { user })`);
    const deliveries = [];
    for (const f of await this.#listeners(user, event, cause)) {
      try {
        deliveries.push({ feature: f.name, id: f.id, ok: true, result: await f._invoke("event", event, payload, cause) });
      } catch (error) {
        deliveries.push({ feature: f.name, id: f.id, ok: false, error: error.message });
      }
    }
    return deliveries;
  }

  /**
   * Ask one user's features before you do something they may stop or change.
   * Handlers run one at a time, in install order, each seeing earlier changes.
   * A veto stops the rest. A handler that fails, or whose scope was revoked, is
   * skipped. Do the action only if `vetoed` is null, with the returned `payload`.
   *
   * @returns {Promise<{ payload: object, vetoed: null | { feature: string, id: string, reason: string }, deliveries: object[] }>}
   */
  async before(action, payload, { user } = {}) {
    const cause = causeNow();
    const hook = own(this.hooks, action);
    if (!hook) throw new Error(`${this.name} has no before hook "${action}". Declare it in surface({ before }). Declared: ${Object.keys(this.hooks).join(", ") || "none"}`);
    if (!user) throw new Error(`before("${action}") needs the user it concerns: before(action, payload, { user })`);
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw new Error(`before("${action}") needs a payload object`);
    const event = BEFORE_PREFIX + action;
    let current = payload;
    const deliveries = [];
    for (const f of await this.#listeners(user, event, cause)) {
      const delivery = { feature: f.name, id: f.id, ok: false };
      deliveries.push(delivery);
      try {
        if (!(await this.#allowed(f.user, hook.scope))) throw new Error(`The user is no longer allowed to use "${hook.scope}"`);
        const beyond = beyondKey(cause, hook.scope);
        if (beyond) throw new Error(`${event} ${beyond}`);
        const answer = hookAnswer(await f._invoke("event", event, current, cause), hook, event);
        delivery.ok = true;
        if (answer.veto) {
          delivery.veto = answer.veto;
          return { payload: current, vetoed: { feature: f.name, id: f.id, reason: answer.veto }, deliveries };
        }
        if (answer.change) {
          current = { ...current, ...answer.change };
          delivery.changed = true;
        }
      } catch (error) {
        delivery.error = error.message;
      }
    }
    return { payload: current, vetoed: null, deliveries };
  }

  /**
   * Every command available to a user, for your command palette or menu. Each
   * has `does` (a sentence, or null) and `input` (a shape like a capability's,
   * or null if the command didn't declare one), so you can render a form.
   */
  commands(user) {
    return this.features(user)
      .flatMap((f) =>
        f.commands.map((command) => {
          const { does, input } = f._commandSpecs.get(command);
          return { feature: f.name, id: f.id, command, does, input: input && { ...input }, run: (value) => f.run(command, value) };
        }),
      );
  }

  /** Features installed for a user, oldest first. Like commands(user), it lists what this process knows: see sync(user). */
  features(user) {
    return [...this.#features].filter((f) => f.user === user).sort((a, b) => idNumber(a.id) - idNumber(b.id));
  }

  /**
   * Fire any scheduled events that are due. Runs every minute on its own when
   * `schedule: true`; call it yourself to drive time from your own scheduler or tests.
   * Missed periods fire once, not once per missed period, including periods
   * missed while the host was down (the last period fired is kept in the store).
   * If several processes share the store, each may tick: one of them fires it.
   */
  async tick(now = this.now()) {
    const deliveries = [];
    const zones = new Map();
    const known = [...this.#features].map((f) => f.user);
    const users = this.#joined ? await this.#index().then((i) => i.users, () => known) : known;
    for (const user of new Set(users)) await this.#look(user).catch(() => {});
    for (const f of [...this.#features].sort((a, b) => idNumber(a.id) - idNumber(b.id))) {
      if (!f.on.some((event) => event in TIME_EVENTS)) continue;
      if (!zones.has(f.user)) zones.set(f.user, await this.#zoneOf(f.user));
      const { payload, periods } = clockOf(now, zones.get(f.user));
      for (const event of f.on) {
        if (!(event in TIME_EVENTS)) continue;
        const key = `${f.id}|${event}`;
        const last = this.#lastFired.get(key);
        if (!this.#features.has(f) || last === undefined || periods[event] <= last) continue;
        try {
          const previous = await this.#claim(f, event, periods[event], last);
          this.#lastFired.set(key, periods[event]);
          if (previous === null) continue;
          deliveries.push({ feature: f.name, id: f.id, event, ok: true, result: await f._invoke("event", event, { ...payload, previous }, NOTHING) });
        } catch (error) {
          deliveries.push({ feature: f.name, id: f.id, event, ok: false, error: error.message });
        }
      }
    }
    return deliveries;
  }

  /** Take a period for this process to fire, before firing it. Returns the last one fired, or null if another process has this one. */
  async #claim(feature, event, period, last) {
    let previous;
    await this.#saved.update(firedKey(feature.id, event), (saved) => {
      previous = saved && saved >= period ? null : saved || last;
      return previous === null ? undefined : period;
    });
    // For the next version, which carries on from here.
    if (previous !== null) await this.#saved.update(scheduleKey(feature.storageKey, event), (saved) => (saved >= period ? undefined : period));
    if (previous !== null) await this.#tooLate(feature);
    return previous;
  }

  /** Stop the scheduler, and Graft's own surface's. */
  close() {
    if (this.#clock) clearInterval(this.#clock);
    this.#clock = null;
    this.extensions?.close();
  }

  /**
   * Wait until extensions listening for audit.written have been sent every audit entry so far.
   * Entries go to them in the background, so call this before the host stops.
   */
  async flush() {
    while (this.#exporting) await this.#exporting;
  }

  /** Queue an audit entry for extensions, if there may be any; one delivery at a time, never blocking the call. */
  #exportAudit(entry) {
    if (!this.extensions) return;
    this.#auditQueue.push({ ...entry });
    if (this.#auditQueue.length > AUDIT_KEEP) {
      this.#auditQueue.shift();
      this.#auditDropped++;
    }
    this.#exporting ??= onItsOwn(() => Promise.resolve().then(() => this.#sendAudit()));
  }

  async #sendAudit() {
    while (this.#auditQueue.length) {
      const entries = this.#auditQueue.splice(0, AUDIT_BATCH);
      const dropped = this.#auditDropped;
      this.#auditDropped = 0;
      const deliveries = await this.extensions.emit("audit.written", { entries, dropped }, { user: this.extensionsUser }).catch(() => []);
      this._onExtensions?.("audit.written", deliveries.map((d) => ({ ...d, entries: entries.length })));
    }
    this.#exporting = null;
  }

  /** The next install's number, and every user who has had a feature. */
  async #index() {
    return readIndex(await this.#saved.get(INSTALLS_KEY));
  }

  /** An id no install has had, for one of this user's. With `take` false, only see to it that the user is listed. */
  async #newId(user, take = true) {
    let id;
    await this.#saved.update(INSTALLS_KEY, (raw) => {
      const { next, users } = readIndex(raw);
      if (!take && users.includes(user)) return undefined;
      id = `f${next}`;
      return JSON.stringify({ next: next + 1, users: users.includes(user) ? users : [...users, user] });
    });
    return id;
  }

  /** The saved installs of some users. With `gone`, also those whose uninstall isn't finished. */
  async #installsOf(users, gone = false) {
    const records = [];
    for (const user of users) records.push(...readInstalls(await this.#saved.get(installsKey(user)), user));
    return gone ? records : records.filter((r) => !r.gone);
  }

  /** Read a user's saved installs, let `change` return the new list (or nothing to keep it), and save it. */
  #updateInstalls(user, change) {
    return this.#saved.update(installsKey(user), (raw) => {
      const next = change(readInstalls(raw, user));
      return next && JSON.stringify(next);
    });
  }

  /** Stop a feature here, and leave the store alone. */
  #unload(feature) {
    feature.sandbox.dispose();
    this.#features.delete(feature);
    for (const event of Object.keys(TIME_EVENTS)) this.#lastFired.delete(`${feature.id}|${event}`);
  }

  /** The user's checked time zone, or null for the host's own. For developer mode. */
  _zoneOf(user) {
    return this.#zoneOf(user);
  }

  /**
   * For developer mode: call one of the host's capabilities as the user would in the app itself, with no
   * feature, grant or approval. Its input is checked, and errors read as a feature would see them.
   */
  async _callAs(user, capability, input) {
    const cap = NAME.test(capability) ? own(this.capabilities, capability) : undefined;
    if (!cap) throw new Error(`${this.name} has no capability "${clip(capability, 100)}". Its capabilities: ${Object.keys(this.capabilities).join(", ") || "none"}`);
    const value = parseInput(capability, JSON.stringify(input ?? {}));
    try {
      return JSON.parse(toJson(await cap.run(await this.#checked(capability, value), { user, feature: null, featureId: null })));
    } catch (error) {
      if (forFeatures(error)) throw new Error(clip(error.message, 500));
      throw new Error(`${this.name} had an internal error in "${capability}"`);
    }
  }

  /** The user's checked time zone, or null for the host's own. Never throws. */
  async #zoneOf(user) {
    if (typeof this.timeZone !== "function") return this.timeZone ?? null;
    const zone = await answered(() => this.timeZone(user));
    return zone != null && !zoneProblem(zone) ? zone : null;
  }

  async #allowed(user, scope) {
    return (await answered(() => this.canGrant(user, scope))) === true;
  }

  /** The input as `run` gets it, or a refusal that says what's wrong with it. */
  async #checked(capability, input) {
    const { problem, value } = await this.#inputs.get(capability).check(input);
    if (problem) throw new Refusal(`${capability}: ${problem}`);
    return value;
  }

  async #call(feature, capability, rawInput, refusal, command) {
    const started = performance.now();
    const entry = { at: this.now().toISOString(), user: feature.user, feature: feature.name, featureId: feature.id, featureHash: feature.hash, surfaceVersion: feature.surfaceVersion, capability: clip(capability, 100), ok: false, ms: 0 };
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
      if (cap.deprecated) entry.deprecated = true;
      const scope = scopeOf(capability, cap);
      if (!feature.grant.has(scope)) throw new Refusal(`"${capability}" requires the "${scope}" scope, which wasn't granted`);
      const beyond = beyondKey(causeNow(), scope);
      if (beyond) throw new Refusal(`"${capability}" ${beyond}`);
      if (!(await this.#allowed(feature.user, scope))) throw new Refusal(`The user is no longer allowed to use "${scope}"`);
      const input = parseInput(capability, rawInput);
      const checked = await this.#checked(capability, input);
      if (this.approvalEffects.includes(effectOf(cap))) await this.#approval(feature, capability, cap, input, checked, entry, command);
      const text = toJson(await cap.run(checked, callerOf(feature)));
      entry.ok = true;
      return text;
    } catch (error) {
      const shareable = forFeatures(error);
      if (!shareable) entry.internal = true;
      entry.error = clip(shareable ? error.message : stackOf(error), 2000);
      throw new Error(shareable ? clip(error.message, 500) : `${this.name} had an internal error in "${clip(capability, 100)}"`);
    } finally {
      entry.ms = Math.round(performance.now() - started);
      this.#record(entry);
    }
  }

  /** Keep an audit entry, hand it to the host's audit callback, and queue it for extensions. */
  #record(entry) {
    this.auditLog.push(entry);
    if (this.auditLog.length > AUDIT_KEEP) this.auditLog.shift();
    try {
      Promise.resolve(this.onAudit?.(entry)).catch(() => {});
    } catch {}
    this.#exportAudit(entry);
  }

  /** Installs, installs an extension refused, uninstalls and forget() are audit entries too: graft.install, graft.uninstall and graft.forget. */
  #auditInstall(action, started, { user, name, id, hash, version, origin, grant, outcome, checks, error }) {
    const entry = {
      at: this.now().toISOString(), user, feature: name, featureId: id, featureHash: hash, surfaceVersion: version, capability: `graft.${action}`,
      ok: outcome !== "refused", ms: Math.round(performance.now() - started), outcome, origin, grant,
    };
    if (checks) entry.checks = checks.map(({ feature, ok, veto, error }) => ({ feature, ok, ...(veto !== undefined && { veto }), ...(error !== undefined && { error }) }));
    if (error) entry.error = error;
    this.#record(entry);
  }

  async #builtin(feature, name, input, entry) {
    const problem = checkShape(input, BUILTIN_CAPABILITIES[name].input);
    if (problem) throw new Refusal(`${name}: ${problem}`);
    const fail = (message) => {
      throw new Refusal(message);
    };
    if (name === "time.now") return timeNow(this.now(), await this.#zoneOf(feature.user));
    if (name.startsWith("storage.")) {
      const result = await this.#storage(feature.storageKey, name, input, fail);
      if ((name === "storage.set" || name === "storage.delete") && (await this.#tooLate(feature))) fail(`${name}: this feature was uninstalled, and what it saved is deleted`);
      return result;
    }
    const request = prepareFetch(input, fail);
    entry.detail = `${request.init.method} ${request.host}`;
    const pattern = feature.network.find((p) => hostMatches(request.host, p) && feature.grant.has(`net:${p}`));
    if (!pattern || !this.network.some((p) => hostMatches(request.host, p))) {
      fail(`net.fetch: ${request.host} isn't allowed for this feature. Add it to network and grant "net:${request.host}"${this.network.length ? ` (${this.name} allows: ${this.network.join(", ")})` : ""}`);
    }
    const beyond = beyondKey(causeNow(), `net:${pattern}`);
    if (beyond) fail(`net.fetch: ${request.host} ${beyond}`);
    if (!(await this.#allowed(feature.user, `net:${pattern}`))) fail(`The user is no longer allowed to use "net:${pattern}"`);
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
    const beyond = beyondKey(causeNow(), `secret:${name}`);
    if (beyond) fail(`net.fetch: the "${name}" secret ${beyond}`);
    if (!(await this.#allowed(feature.user, `secret:${name}`))) fail(`The user is no longer allowed to use "secret:${name}"`);
    const theirs = Object.keys(request.init.headers).find((h) => h.toLowerCase() === spec.header.toLowerCase());
    if (theirs) fail(`net.fetch: don't set the "${theirs}" header yourself; the "${name}" secret sets it`);
    const value = await this.#secretValue(feature.user, name);
    if (!value) fail(`net.fetch: the user hasn't stored the "${name}" secret. Ask them to add it in ${this.name}`);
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

const ANSWER = 'return nothing to go ahead, { change: { ... } } to change it, or { veto: "why" } to stop it';

/** Read a before handler's answer: {}, { change }, or { veto }. Anything else throws an error naming the fix. */
function hookAnswer(answer, hook, event) {
  if (answer === null || answer === undefined) return {};
  const keys = typeof answer === "object" && !Array.isArray(answer) ? Object.keys(answer) : null;
  if (keys?.length === 1 && keys[0] === "veto") {
    if (typeof answer.veto !== "string" || !answer.veto.trim()) throw new Error(`${event}: a veto needs a reason, as a non-empty string`);
    return { veto: clip(answer.veto, 500) };
  }
  if (keys?.length === 1 && keys[0] === "change") {
    if (!hook.changes) throw new Error(`${event} can't change anything; return nothing, or { veto: "why" }`);
    const bad = forbiddenKey(answer.change);
    if (bad) throw new Error(`${event}: field name "${bad}" is not allowed`);
    const problem = checkShape(answer.change, Object.fromEntries(Object.entries(hook.changes).map(([k, t]) => [k, t.endsWith("?") ? t : `${t}?`])));
    if (problem) throw new Error(`${event}: ${problem.replace("input must be", "change must be")}`);
    return { change: answer.change };
  }
  throw new Error(`${event} answered ${clip(JSON.stringify(answer), 100)}; ${ANSWER}`);
}

/** Where the host's own lists are kept in the store: the index of installs, each user's installs, requests, approvals. Feature storage keys are longer arrays. */
const INSTALLS_KEY = JSON.stringify(["installs"]);
const REQUESTS_KEY = JSON.stringify(["requests"]);
const APPROVALS_KEY = JSON.stringify(["approvals"]);
const installsKey = (user) => JSON.stringify(["installs", user]);
const idNumber = (id) => Number(String(id).slice(1)) || 0;

/** Read one of the host's own lists. */
function read(raw, empty, valid, what, key) {
  try {
    const value = raw ? JSON.parse(raw) : empty;
    if (valid(value)) return value;
  } catch {}
  throw hostError(`the saved ${what} (store key ${key}) can't be read; fix or remove them`);
}

const readIndex = (raw) => read(raw, { next: 1, users: [] }, (v) => Number.isInteger(v.next) && Array.isArray(v.users), "installs' index", INSTALLS_KEY);
const readInstalls = (raw, user) => read(raw, [], Array.isArray, `installs of ${user}`, installsKey(user));

/** The waiting request with this id, if it's this user's (or any user's, if none is given). Throws naming the fix. */
function waitingRequest(requests, id, user) {
  const request = requests.find((r) => r.id === id && r.status === "waiting" && (user === undefined || r.user === user));
  if (!request) throw new Error(`No install request "${clip(id, 100)}" is waiting. It may have been answered, or replaced by a newer one for the same feature. List them with installRequests(user)`);
  return request;
}

/** Where a saved install's own data is, or null if its record doesn't say. */
const storageKeyOf = ({ user, name, source }) => (name ? JSON.stringify([user, "name", name]) : typeof source === "string" ? JSON.stringify([user, "source", sha256(source)]) : null);

/** The last period one install fired an event for; scheduleKey's is the last for any install with that storage. */
const firedKey = (id, event) => JSON.stringify(["fired", id, event]);

function scheduleKey(storageKey, event) {
  return JSON.stringify(["schedule", ...JSON.parse(storageKey), event]);
}

function parseInput(capability, rawInput) {
  let forbidden = null;
  let tooLarge = false;
  let input;
  try {
    input = JSON.parse(rawInput, (key, value) => {
      if (value === Infinity || value === -Infinity) tooLarge = true;
      return FORBIDDEN.has(key) ? ((forbidden = key), undefined) : value;
    });
  } catch {
    throw new Refusal(`${capability}: input must be JSON`);
  }
  // 1e999 parses as Infinity, which JSON can't write: an approval would show null.
  if (tooLarge) throw new Refusal(`${capability}: input must be JSON`);
  if (forbidden) throw new Refusal(`${capability}: field name "${forbidden}" is not allowed`);
  return input;
}

/** Whether an error's message is meant for features: a refusal, or a plain Error the host threw with a message of its own. One from the system (it has a code) or that wraps another isn't. */
function forFeatures(error) {
  if (error instanceof Refusal) return true;
  return error?.constructor === Error && !error.hostOnly && error.code === undefined && error.errno === undefined && error.cause === undefined;
}

const stackOf = (error) => (error?.stack ?? String(error)) + (error?.cause === undefined ? "" : `\nCaused by: ${error.cause?.stack ?? String(error.cause)}`);

/** Why a run may not use `scope`, if the agent that started it signed in with a key limited to other scopes. */
function beyondKey({ scopes }, scope) {
  return scopes && !scopes.has(scope) ? `requires the "${scope}" scope, which the key this agent signed in with doesn't have. The user can run it in the app, or give the agent a key with that scope` : null;
}

const nameOf = (shape, name) => clip(name ?? shape.name ?? "Untitled feature", 100);

class Feature {
  logs = [];
  stats = { installedAt: new Date().toISOString(), runs: 0, failures: 0, lastRunAt: null, byEntry: {} };
  #source;

  constructor({ surface, sandbox, user, grant, shape, name, source, storageKey, id, hash, origin, installedAt, surfaceVersion }) {
    this.#source = source;
    if (installedAt) this.stats.installedAt = installedAt;
    /** "sha256:<hex>" of the source: which code this is. */
    this.hash = hash;
    /** Where the code came from, as the host recorded it at install, or null. */
    this.origin = origin;
    /** The surface version it was installed for, or moved to by restore() because it still fits. */
    this.surfaceVersion = surfaceVersion;
    this.storageKey = storageKey;
    this.netSlots = limiter(NET_PER_FEATURE);
    this.id = id;
    this.surface = surface;
    this.sandbox = sandbox;
    this.user = user;
    this.grant = grant;
    this.name = nameOf(shape, name);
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

  async _invoke(kind, name, payload, cause = causeNow()) {
    const key = `${kind}:${name}`;
    this.stats.runs++;
    this.stats.lastRunAt = new Date().toISOString();
    this.stats.byEntry[key] = (this.stats.byEntry[key] ?? 0) + 1;
    try {
      return await this.sandbox.invoke(kind, name, payload, cause, () => this.surface._stillInstalled(this));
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

- Code \`${this.hash}\`${this.origin ? `, from ${this.origin}` : ""}
- Installed ${this.stats.installedAt}, last run ${this.stats.lastRunAt ?? "never"}
- ${this.stats.runs} run${this.stats.runs === 1 ? "" : "s"}, ${this.stats.failures} failed: ${entries}

## Code

\`\`\`js
${this.#source.trim()}
\`\`\`
`;
  }

  /** Stop this feature and forget it, here and in the store. Resolves once the store is updated. */
  uninstall() {
    return this.surface._uninstall(this);
  }
}

function own(table, key) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function checkDeprecated(label, { deprecated }) {
  if (deprecated !== undefined && (typeof deprecated !== "string" || !deprecated.trim())) {
    throw new Error(`${label} deprecated should say what to use instead and when it goes, like "Use transactions.create; this goes in 2.0"`);
  }
}

function checkLabel(where, { label }) {
  if (label !== undefined && (typeof label !== "string" || !label.trim())) {
    throw new Error(`${where} label should be a short sentence for the people who grant it, like "Add tags to your bookmarks"`);
  }
}

const labelOf = ({ label }) => (label === undefined ? {} : { label });

/** What a function of the host's returns, or null if it throws or takes over 2 seconds. */
async function answered(fn) {
  let timer;
  const tooSlow = new Promise((resolve) => (timer = setTimeout(resolve, POLICY_MS, null)));
  try {
    return await Promise.race([Promise.resolve().then(fn), tooSlow]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** What an approval's input stands for, in the host's words, or null. It may hold names other people chose, so it's one plain line. */
async function explained(cap, input, who) {
  const text = cap.explain && (await answered(() => cap.explain(input, who)));
  return typeof text === "string" ? clip(plain(text.slice(0, 10_000)), EXPLAINED) || null : null;
}

const callerOf = (feature) => ({ user: feature.user, feature: feature.name, featureId: feature.id });

function scopeOf(name, cap) {
  return cap.scope ?? name;
}

/** An approval as the host sees it: a copy, without the internal match key. */
function shown({ key, ...approval }) {
  return structuredClone({ ...approval, label: approval.label ?? approval.does, explanation: approval.explanation ?? null });
}

function effectOf(cap) {
  return cap.effect ?? "write";
}

function clip(text, max) {
  text = String(text);
  return text.length > max ? text.slice(0, max) + "…" : text;
}
