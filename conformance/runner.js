// What the JavaScript conformance runners share: the capabilities, policies and fake network the cases describe, and
// running a case step by step. It uses nothing of Node's, so run.js (Node) and browser/suite.js (a page or a web
// worker) run the same code. The case format is documented in ./README.md.

/** A case file's cases, each with the file's name and its surface's defaults filled in. */
export function casesOf(name, doc) {
  return doc.cases.map((c) => ({ file: name, ...c, surface: { ...doc.surface, ...c.surface } }));
}

// ── declarative pieces every runner implements ───────────────────────────

function capability(def, shared) {
  const b = def.behavior ?? { return: null };
  return {
    does: def.does ?? "A test capability.",
    scope: def.scope,
    input: def.input,
    effect: def.effect,
    deprecated: def.deprecated,
    label: def.label,
    ...(def.explain && { explain: capability({ behavior: def.explain }, shared).run }),
    run: async (input, who) => {
      if ("return" in b) return b.return;
      if ("echo" in b) return b.echo === true ? input : input[b.echo];
      if (b.who) return { user: who.user, feature: who.feature };
      if ("perUser" in b) return b.perUser[who.user] ?? null;
      if ("append" in b) return (shared.log.push(input[b.append]), [...shared.log]);
      if ("throw" in b) throw Object.assign(new Error(b.throw, b.cause && { cause: new Error(b.cause) }), b.code && { code: b.code });
      if ("emit" in b || "before" in b) {
        const tell = async () => {
          if (b.delayMs) await new Promise((r) => setTimeout(r, b.delayMs));
          return shared.tell(b, b.user ?? who.user);
        };
        if (b.wait !== false) return tell();
        return void tell().catch(() => {});
      }
      if ("queue" in b) return void shared.queue({ emit: b.queue, user: b.user ?? who.user });
      if ("throwInternal" in b) throw new TypeError(b.throwInternal);
      if (b.never) return new Promise(() => {});
      if (b.unserializable) return { n: 1n };
      throw new Error(`conformance runner: unknown behavior ${JSON.stringify(b)}`);
    },
  };
}

function policyCheck(policy, user, scope) {
  if (policy.throws) throw new Error("policy service is down");
  if (policy.never) return new Promise(() => {});
  if ("returns" in policy) return policy.returns;
  const denied = (policy.deny ?? []).some((d) => (d.user === "*" || d.user === user) && (d.scope === "*" || d.scope === scope));
  return policy.async ? Promise.resolve(!denied) : !denied;
}

function fakeFetch(rules, log) {
  return async (url, init) => {
    log.calls.push({
      url,
      method: init.method,
      followRedirects: init.redirect !== "manual",
      sendsCookies: init.credentials !== "omit",
      headers: init.headers ?? {},
      body: init.body ?? null,
    });
    log.peak = Math.max(log.peak, ++log.inFlight);
    try {
      const rule = rules.find((r) => url.startsWith(r.urlPrefix ?? ""));
      if (rule?.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
      if (!rule || rule.fail) throw Object.assign(new TypeError("fetch failed"), { cause: { code: rule?.fail ?? "ENOTFOUND" } });
      const body = rule.bodyRepeat ? rule.bodyRepeat.char.repeat(rule.bodyRepeat.count) : (rule.body ?? null);
      return new Response(body, { status: rule.status ?? 200, headers: rule.headers ?? {} });
    } finally {
      log.inFlight--;
    }
  };
}

/** "2026-12-09T09:00" in the host's local time. */
function localTime(text) {
  const utc = text.endsWith("Z");
  const [d, t = "00:00"] = (utc ? text.slice(0, -1) : text).split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [h, min] = t.split(":").map(Number);
  return utc ? new Date(Date.UTC(y, m - 1, day, h, min)) : new Date(y, m - 1, day, h, min);
}

// ── matching ─────────────────────────────────────────────────────────────

/** Every key in `expected` must match `actual`, recursively. Arrays must match in length and order. */
function mismatch(expected, actual, path = "result") {
  if (expected === null || typeof expected !== "object") {
    return Object.is(expected, actual) ? null : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
    for (let i = 0; i < expected.length; i++) {
      const m = mismatch(expected[i], actual[i], `${path}[${i}]`);
      if (m) return m;
    }
    return null;
  }
  if (actual === null || typeof actual !== "object") return `${path}: expected an object, got ${JSON.stringify(actual)}`;
  for (const [k, v] of Object.entries(expected)) {
    const m = mismatch(v, actual[k], `${path}.${k}`);
    if (m) return m;
  }
  return null;
}

function exact(expected, actual, path) {
  return JSON.stringify(expected) === JSON.stringify(actual) ? null : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

/** Check an outcome ({ value } or { error }) against a step's `expect`. */
function checkOutcome(expect = { ok: true }, outcome) {
  if (expect.error) {
    if (!("error" in outcome)) return `expected an error, got ${JSON.stringify(outcome.value)}`;
    const text = outcome.error.toLowerCase();
    const missing = expect.error.find((w) => !text.includes(w.toLowerCase()));
    if (missing) return `error should mention "${missing}": ${outcome.error}`;
    const leaked = (expect.errorExcludes ?? []).find((w) => text.includes(w.toLowerCase()));
    if (leaked) return `error must not mention "${leaked}": ${outcome.error}`;
    return null;
  }
  if ("error" in outcome) return `unexpected error: ${outcome.error}`;
  if ("result" in expect) return exact(expect.result, outcome.value, "result");
  if ("resultMatches" in expect) return mismatch(expect.resultMatches, outcome.value);
  for (const key of expect.resultHasKeys ?? []) if (!(outcome.value && key in outcome.value)) return `result should have "${key}"`;
  return null;
}

const attempt = async (fn) => {
  try {
    return { value: await fn() };
  } catch (error) {
    return { error: error.message };
  }
};

// ── running a case ───────────────────────────────────────────────────────

/**
 * Run one case against a host SDK's modules: `surface`, and what the case needs of `devmode`, `mcp`, `versions`
 * and `serving` (src/devmode.js and so on). Returns { ok, reason? }.
 */
export async function runCase(c, { surface, devmode, mcp, versions, serving, panel }) {
  const shared = { log: [] };
  /** The host's store, which a storeFails step can break. */
  const failing = (key) => {
    if (shared.storeFails && (shared.storeFailsFor === undefined || key.startsWith(shared.storeFailsFor))) throw new Error(shared.storeFails);
  };
  const texts = new (class extends Map {
    get(key) { return failing(key), super.get(key); }
    set(key, text) { return failing(key), super.set(key, text); }
  })();
  /** With sharedStore, a store several processes use: slow enough that they get in each other's way, with an atomic swap. */
  const slowly = async (fn) => {
    await new Promise((r) => setTimeout(r, 5));
    return fn();
  };
  const store = !c.sharedStore ? texts : {
    get: (key) => slowly(() => texts.get(key)),
    set: (key, text) => slowly(() => void texts.set(key, text)),
    delete: (key) => slowly(() => void texts.delete(key)),
    swap: (key, from, to) => slowly(() => ((texts.get(key) ?? null) === from ? Boolean(texts.set(key, to)) : false)),
  };
  const secretStore = new Map();
  const fetchLog = { calls: [], inFlight: 0, peak: 0 };
  let policy = c.surface.policy ?? {};
  let clock = localTime(c.surface.clock ?? "2026-12-09T09:00");
  const marks = {};
  let def = c.surface;
  const zones = typeof def.timeZone === "object" && def.timeZone !== null ? { ...def.timeZone } : null;
  const timeZone = zones
    ? (user) => {
        const zone = zones[user];
        if (zone && typeof zone === "object" && "throws" in zone) throw new Error(zone.throws);
        return zone ?? undefined;
      }
    : def.timeZone;

  /** Developer mode as the case describes it: a new surface with its own empty stores, and the sample user. */
  const devSession = async (dm) => {
    if ("throws" in dm) throw new Error(dm.throws);
    const made = build({ store: new Map(), secretStore: new Map(), dev: false });
    for (const { surface, emit, restore } of dm.uses ?? []) {
      const used = { host: s, other: surface === "other" && build({ dev: false }), itself: made }[surface];
      if (restore) await used.restore();
      if (emit) await used.emit(emit, {}, { user: dm.user });
    }
    return {
      surface: made,
      user: "user" in dm ? dm.user : "u",
      ...(dm.actions && {
        actions: Object.fromEntries(Object.entries(dm.actions).map(([name, a]) => [name, {
          does: a.does ?? "A test step.",
          run: async (input) => {
            if ("throws" in a) throw new Error(a.throws);
            return "returns" in a ? a.returns : { Input: input };
          },
        }])),
      }),
      ...("show" in dm && { show: async () => dm.show }),
    };
  };

  /** Who a request's Authorization header says it is, as the case describes it. */
  const authenticate = (auth) => async (headers) => {
    shared.authenticated = (shared.authenticated ?? 0) + 1;
    if ("throws" in auth) throw new Error(auth.throws);
    if ("returns" in auth) return auth.returns;
    return Object.hasOwn(auth.tokens, (headers.authorization ?? "").slice(7)) ? auth.tokens[headers.authorization.slice(7)] : null;
  };

  const build = (own = { store, secretStore, dev: true }) =>
    surface({
      name: def.name ?? "Test",
      version: own.version ?? def.version,
      ...(def.authenticate != null && { authenticate: typeof def.authenticate === "object" ? authenticate(def.authenticate) : def.authenticate }),
      capabilities: Object.fromEntries(Object.entries(def.capabilities ?? {}).map(([k, v]) => [k, capability(v, shared)])),
      events: def.events ?? {},
      before: def.before ?? {},
      network: def.network ?? [],
      schedule: def.schedule ?? false,
      limits: def.limits ?? {},
      store: own.store,
      secrets: def.secrets ?? {},
      secretStore: own.secretStore,
      fetch: fakeFetch(def.fetch ?? [], fetchLog),
      canGrant: (user, scope) => policyCheck(policy, user, scope),
      now: () => clock,
      timeZone,
      ...(def.approve && { approve: def.approve }),
      ...(def.devMode && own.dev && (own.developer || def.authenticate == null) && { devMode: async () => devSession(def.devMode) }),
      ...("extensions" in def && { extensions: extensionOptions(def.extensions) }),
    });

  /** Graft's own surface's options: the case's, with its policy turned into canGrant. fetch and now are left to the SDK. */
  const extensionOptions = (ext) => {
    if (ext === null || typeof ext !== "object" || Array.isArray(ext)) return ext;
    const { policy: extPolicy = {}, ...rest } = ext;
    return { ...rest, canGrant: (user, scope) => policyCheck(extPolicy, user, scope) };
  };

  if (c.surfaceError) {
    const outcome = await attempt(async () => build().close());
    const problem = checkOutcome({ error: c.surfaceError }, outcome);
    return problem ? { ok: false, reason: `surface: ${problem}` } : { ok: true };
  }

  let s = build();
  let features = {};
  /** What a capability with the behavior emit or before does: tell the features, and answer with who heard it. */
  shared.tell = async (b, user) => {
    const heard = b.emit ? await s.emit(b.emit, b.payload ?? {}, { user }) : (await s.before(b.before, b.payload ?? {}, { user })).deliveries;
    return heard.map((d) => alias(d.id));
  };
  /** The host's job queue: a job keeps what led to it, as JSON, and any process may do it later. */
  const jobs = [];
  shared.queue = (job) => jobs.push(JSON.stringify({ ...job, cause: s.cause() }));
  /**
   * Do an uninstall, a forget or a replacing install over copies of the store, one that breaks at its first use, one at
   * its second and so on, until none is left. After each: what still runs in a new process has its data, and what
   * comes next, in this process or a new one, finishes the job.
   */
  const cutShort = async ({ cutShort: what, user, name, source, reads, value, nowhere }) => {
    for (let n = 0, broke = true; broke; n++) {
      for (const next of ["again", "restarted", "reinstalled"]) {
        const [saved, secrets] = [new Map(texts), new Map(secretStore)];
        let left = Infinity;
        broke = false;
        const using = (op) => (...args) => {
          if (left-- > 0) return saved[op](...args);
          broke = true;
          throw new Error("cut short");
        };
        const own = { store: { get: using("get"), set: using("set"), delete: using("delete") }, secretStore: secrets, dev: false };
        let p = build(own);
        await p.restore();
        const install = () => p.install(source, { user, name, grant: ["*"] });
        const id = p.features(user)[0].id;
        const act = { uninstall: () => p.uninstall(id, { user }), forget: () => p.forget(user), replace: install }[what];
        left = n;
        await act().catch(() => {});
        left = Infinity;
        const where = `with the store failing at use ${n + 1} of ${what}, then ${next}`;
        const q = build({ store: new Map(saved), secretStore: new Map(secrets), dev: false });
        await q.restore();
        const running = q.features(user);
        const read = await Promise.all(running.map((f) => f.run(reads)));
        q.close();
        if (read.some((v) => v !== value)) return `${where}: a feature still runs without its data`;
        if (what === "replace" && running.length !== 1) return `${where}: ${running.length} features have the name`;
        try {
          if (next === "restarted") {
            p.close();
            p = build(own);
            await p.restore();
          }
          if (next === "reinstalled") {
            const f = await install();
            if (!running.length && (await f.run(reads)) !== null) return `${where}: the new install reads the old one's data`;
          } else if (broke && !(next === "restarted" && what === "uninstall" && !running.length)) await act();
          if (what === "replace" || next === "reinstalled") for (const f of p.features(user)) await p.uninstall(f.id, { user });
        } catch (error) {
          return `${where}: ${error.message}`;
        } finally {
          p.close();
        }
        const stays = [...saved, ...secrets].find(([key, text]) => (key + text).includes(nowhere));
        if (stays) return `${where}: ${stays[0]} stays`;
      }
    }
    return null;
  };
  /** The host's processes: each its own surface and features over the one store. Steps act in "main" unless they name another. */
  const processes = new Map();
  let current = "main";
  const enter = (name) => {
    if (name === current) return;
    processes.set(current, { s, features });
    current = name;
    if (!processes.has(name)) processes.set(name, { s: build(), features: {} });
    ({ s, features } = processes.get(name));
  };
  /** Steps that different processes take at the same moment. Each one's outcome is a short value; they are sorted, since any may come first. */
  const together = (steps) => {
    const started = steps.map((step) => {
      enter(step.process ?? "main");
      const [host, mine] = [s, features];
      return attempt(async () => {
        if (step.install) {
          const f = await host.install(source(step), { user: step.user ?? "u", grant: step.grant ?? [], name: step.name });
          (mine[step.install] = f), (ids[step.install] = f.id);
          return "installed";
        }
        if (step.tick) return (await host.tick()).length;
        if (step.uninstall) return void (await host.uninstall(ids[step.uninstall], { user: step.user })) ?? "uninstalled";
        if (step.forget) return void (await host.forget(step.forget)) ?? "forgotten";
        if (step.run) return await mine[step.run].run(step.command, step.input ?? {});
        if (step.approveInstall) {
          const f = await host.approveInstall(step.approveInstall);
          (mine[step.as] = f), (ids[step.as] = f.id);
          return "installed";
        }
        if (step.tool) {
          const said = await callTool(step);
          return said.ok ? said.result : "error";
        }
        throw new Error(`conformance runner: unknown step in together ${JSON.stringify(step)}`);
      });
    });
    return Promise.all(started).then((all) => ({ value: all.map((o) => ("error" in o ? "error" : o.value)).sort() }));
  };
  const ids = {};
  const alias = (id) => Object.entries(ids).find(([, i]) => i === id)?.[0] ?? id;
  const deliveries = (list) => list.map((d) => ({ ...d, feature: alias(d.id) }));
  const approvalNames = new Map();
  const approvalName = (id) => approvalNames.get(id) ?? id;
  const approvalId = (name) => [...approvalNames].find(([, n]) => n === name)?.[0] ?? name;
  const nameApprovals = async () => {
    for (const a of await s.approvals().catch(() => [])) if (!approvalNames.has(a.id)) approvalNames.set(a.id, `#${approvalNames.size + 1}`);
  };
  const shownApproval = (a) => ({ ...a, id: approvalName(a.id), featureId: alias(a.featureId) });
  const source = (step) => (Array.isArray(step.source) ? step.source.join("\n") : step.source);
  /** The surface a step acts on: Graft's own when it says extensions: true. */
  const on = (step) => (step.extensions ? s.extensions : s);
  const requests = [];
  const save = (made) => {
    requests.push({ slug: made.slug, source: made.source, request: made.request, markdown: made.markdown });
    return `graft-requests/${made.slug}.md`;
  };
  const contracts = [];
  const servers = new Map();
  /** One server per surface, as one graft mcp process serves one, so it remembers what it tried. */
  const serverFor = (host) => {
    if (!servers.has(host)) servers.set(host, mcp.mcpServer(host, { save, contracts: () => contracts, requests: () => requests.map((r) => r.request) }));
    return servers.get(host);
  };
  let endpoint = null;
  /**
   * The surface's endpoint: one until a restart. Its developer mode is a surface of its own, as graft.dev.js's is,
   * and a surface with authenticate has none itself, as graft.serve.js's doesn't.
   */
  const served = (options = {}) =>
    (endpoint ??= serving.endpoint(s, { dev: def.devMode ? build({ store: new Map(), secretStore: new Map(), dev: true, developer: true, version: def.devVersion }) : undefined, contracts: () => contracts, ...options }));
  /** One request to the endpoint, as `{ status, headers, body }` with the body parsed. `as` is a token. */
  const http = async ({ method = "POST", as, headers = {}, body = "", repeat }) => {
    const text = repeat ? repeat.char.repeat(repeat.count) : typeof body === "string" ? body : mcpLine(body);
    const r = await served()({ method, headers: { "Content-Type": "application/json", ...(as && { Authorization: `Bearer ${as}` }), ...headers }, body: text });
    return { ...r, body: r.body ? JSON.parse(r.body) : null };
  };
  /**
   * One request to the panel, as its own page sends it unless `headers` says otherwise (null leaves one out), as
   * `{ status, headers, body }`. `as` is who the app's session says it is, and features and approvals go by the case's names.
   */
  const askPanel = async ({ path, method, as, headers = {}, body }) => {
    const mounted = panel(s, { user: (request) => shared.signIn(request.headers.session), ...(def.panelLog && { log: () => def.panelLog }) });
    const id = body?.id === undefined ? {} : { id: ids[body.id] ?? approvalId(body.id) };
    const sent = { host: "app.example", "sec-fetch-site": "same-origin", "x-graft": "1", "content-type": "application/json", ...(as && { session: as }), ...headers };
    const r = await mounted({
      method: method ?? (body === undefined ? "GET" : "POST"), url: `/graft/${path}`, headers: Object.fromEntries(Object.entries(sent).filter(([, v]) => v !== null)),
      body: body === undefined ? "" : typeof body === "string" ? body : JSON.stringify({ ...body, ...id }),
    });
    return { ...r, body: r.headers["content-type"] === "application/json" ? JSON.parse(r.body) : null };
  };
  shared.signIn = (session) => {
    const { throws, returns } = def.panelUser ?? {};
    if (throws) throw new Error(throws);
    return returns ?? session;
  };
  /** Call a served tool, for its structured result, or its text. */
  const callTool = async (step) => {
    const { status, body } = await http({ as: step.as ?? "t-ana", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: step.tool, arguments: step.pad ? { ...step.args, code: `${step.args.code}\n//${"x".repeat(step.pad)}` } : step.args ?? {} } } });
    if (status !== 200 || body.error) throw new Error(`${status}: ${body?.error?.message}`);
    const { structuredContent, content, isError } = body.result;
    if (structuredContent) return structuredContent;
    if (isError) throw new Error(content[0].text);
    return content[0].text;
  };
  const mcpLine = (message) => {
    if (typeof message === "string") return message;
    const code = message.params?.arguments?.code;
    if (!Array.isArray(code)) return JSON.stringify(message);
    return JSON.stringify({ ...message, params: { ...message.params, arguments: { ...message.params.arguments, code: code.join("\n") } } });
  };
  const textOf = (response) => response?.error?.message ?? (response?.result?.content ?? []).map((c) => c.text).join("\n");
  const extraText = (words = [], text) => {
    const extra = words.find((w) => String(text ?? "").includes(w));
    return extra === undefined ? null : `the text shouldn't contain "${extra}": ${String(text).slice(0, 300)}`;
  };
  const missingText = (words = [], text) => {
    const missing = words.find((w) => !String(text ?? "").toLowerCase().includes(w.toLowerCase()));
    return missing === undefined ? null : `the text should mention "${missing}": ${String(text).slice(0, 300)}`;
  };

  try {
    for (const [i, step] of c.steps.entries()) {
      const kind = Object.keys(step).find((k) => k !== "expect" && k !== "extensions" && k !== "process");
      enter(step.process ?? "main");
      let problem = null;
      switch (kind) {
        case "install": {
          const outcome = await attempt(() => on(step).install(source(step), { user: step.user ?? "u", grant: step.grant ?? [], name: step.name, origin: step.origin, limits: step.limits }));
          if (outcome.value) (features[step.install] = outcome.value), (ids[step.install] = outcome.value.id);
          problem = checkOutcome(step.expect, outcome);
          break;
        }
        case "installed": {
          const f = features[step.installed];
          problem = checkOutcome(step.expect, { value: f && { id: alias(f.id), name: f.name, user: f.user, hash: f.hash, origin: f.origin, surfaceVersion: f.surfaceVersion, grant: [...f.grant].sort() } });
          break;
        }
        case "run":
          problem = checkOutcome(step.expect, await attempt(() => features[step.run].run(step.command, step.input ?? {})));
          break;
        case "commands": {
          const list = () => s.commands(step.commands).map((c) => ({ feature: alias(c.id), command: c.command, does: c.does, input: c.input }));
          problem = checkOutcome(step.expect, await attempt(async () => list()));
          break;
        }
        case "before": {
          const outcome = await attempt(async () => {
            const r = await s.before(step.before, step.payload ?? {}, step.user === null ? {} : { user: step.user ?? "u" });
            return { ...r, deliveries: deliveries(r.deliveries), vetoed: r.vetoed && { ...r.vetoed, feature: alias(r.vetoed.id) } };
          });
          problem = checkOutcome(step.expect, outcome);
          break;
        }
        case "secret":
          problem = checkOutcome(step.expect, await attempt(() => on(step).setSecret(step.secret.user ?? "u", step.secret.name, step.secret.value)));
          break;
        case "secrets":
          problem = checkOutcome(step.expect, await attempt(() => s.secrets(step.secrets)));
          break;
        case "forget":
          problem = checkOutcome(step.expect, await attempt(() => s.forget(step.forget)));
          for (const [name, f] of Object.entries(features)) if (f.user === step.forget) delete features[name];
          break;
        case "uninstall":
          problem = checkOutcome(step.expect, await attempt(() => s.uninstall(ids[step.uninstall] ?? step.uninstall, step.user === undefined ? undefined : { user: step.user })));
          if (!step.expect?.error) delete features[step.uninstall];
          break;
        case "inspect":
          problem = checkOutcome(step.expect, await attempt(() => s.inspect(Array.isArray(step.inspect) ? step.inspect.join("\n") : step.inspect)));
          break;
        case "kept": {
          const outcome = await attempt(async () => (await s.kept(step.kept)).map(({ id, ...k }) => ({ feature: alias(id), ...k })));
          problem = checkOutcome(step.expect, outcome) ?? missingText(step.includes, JSON.stringify(outcome.value));
          break;
        }
        case "restore": {
          const outcome = await attempt(async () => {
            const results = await s.restore();
            for (const r of results.filter((r) => r.ok)) {
              const f = s.features(r.user).find((x) => x.id === r.id);
              if (f) features[alias(r.id)] = f;
            }
            return results.map((r) => ({ feature: alias(r.id), ok: r.ok, ...(r.error && { error: r.error }) }));
          });
          problem = checkOutcome(step.expect, outcome);
          for (const [f, words] of Object.entries(step.expect?.restoreErrors ?? {})) {
            const error = outcome.value?.find((r) => r.feature === f && !r.ok)?.error;
            problem ??= error === undefined ? `"${f}" should have been kept with an error: ${JSON.stringify(outcome.value)}` : missingText(words, error);
          }
          break;
        }
        case "emit": {
          const outcome = await attempt(async () => deliveries(await s.emit(step.emit, step.payload ?? {}, step.user ? { user: step.user } : {})));
          problem = step.expect?.error ? checkOutcome(step.expect, outcome) : checkOutcome({ resultMatches: step.expect?.deliveries ?? [] }, outcome);
          break;
        }
        case "tick": {
          if (typeof step.tick === "string") clock = localTime(step.tick);
          problem = checkOutcome({ resultMatches: step.expect?.deliveries ?? [] }, await attempt(async () => deliveries(await s.tick())));
          break;
        }
        case "clock":
          clock = localTime(step.clock);
          break;
        case "zones":
          Object.assign(zones, step.zones);
          break;
        case "policy":
          policy = step.policy;
          break;
        case "restart":
          s.close();
          features = {};
          endpoint = null;
          if (typeof step.restart === "object") def = { ...def, ...step.restart };
          s = build();
          break;
        case "flush":
          await s.flush();
          break;
        case "sleep":
          await new Promise((r) => setTimeout(r, step.sleep));
          break;
        case "mark":
          marks[step.mark] = on(step).auditLog.length;
          break;
        case "audit": {
          const a = step.audit;
          const log = on(step).auditLog;
          const entries = (a.since ? log.slice(marks[a.since]) : log).map((e) => (e.approval ? { ...e, approval: approvalName(e.approval) } : e));
          const fits = (e, want) => {
            const { errorIncludes, ...rest } = want;
            return !mismatch(rest, e) && (!errorIncludes || (e.error ?? "").toLowerCase().includes(errorIncludes.toLowerCase()));
          };
          if (a.last && !fits(entries.at(-1) ?? {}, a.last)) problem = `last audit entry ${JSON.stringify(entries.at(-1))} doesn't match ${JSON.stringify(a.last)}`;
          if (a.where) {
            const n = entries.filter((e) => fits(e, a.where)).length;
            if ("count" in a && n !== a.count) problem = `expected ${a.count} audit entries matching ${JSON.stringify(a.where)}, found ${n}`;
            if ("atLeast" in a && n < a.atLeast) problem = `expected at least ${a.atLeast} audit entries matching ${JSON.stringify(a.where)}, found ${n}`;
          }
          if (a.nowhere && JSON.stringify(entries).includes(a.nowhere)) problem = `the audit log must not contain ${JSON.stringify(a.nowhere)}`;
          break;
        }
        case "fetched": {
          const f = step.fetched;
          if ("count" in f && fetchLog.calls.length !== f.count) problem = `expected ${f.count} requests to reach the network, got ${fetchLog.calls.length}`;
          else if (f.last) problem = mismatch(f.last, fetchLog.calls.at(-1), "last request");
          else if (f.lastHeaders) problem = exact(f.lastHeaders, fetchLog.calls.at(-1)?.headers, "last request's headers");
          else if ("peakAtMost" in f && fetchLog.peak > f.peakAtMost) problem = `${fetchLog.peak} requests were in flight at once; at most ${f.peakAtMost} allowed`;
          break;
        }
        case "store":
          if ("size" in step.store && store.size !== step.store.size) problem = `expected ${step.store.size} entries in the store, found ${store.size}`;
          for (const [key, value] of [...texts, ...secretStore]) if (step.store.nowhere && (key + value).includes(step.store.nowhere)) problem = `the stores must not contain ${JSON.stringify(step.store.nowhere)}, but ${key} does`;
          break;
        case "describe": {
          const md = on(step).describe();
          const missing = (step.describe.includes ?? []).find((w) => !md.includes(w));
          const extra = (step.describe.excludes ?? []).find((w) => md.includes(w));
          if (missing) problem = `GRAFT.md should contain "${missing}"`;
          else if (extra) problem = `GRAFT.md shouldn't contain "${extra}"`;
          break;
        }
        case "contract":
          problem = checkOutcome(step.expect, { value: on(step).contract });
          break;
        case "try": {
          const code = Array.isArray(step.try) ? step.try.join("\n") : step.try;
          problem = checkOutcome(step.expect, await attempt(() => devmode.tryFeature(on(step), code, step.args ?? [])));
          break;
        }
        case "new":
          problem = checkOutcome(step.expect, await attempt(async () => {
            const { name, source, args } = devmode.newFeature(s, step.new);
            return { name, args, report: await devmode.tryFeature(s, source, args) };
          }));
          break;
        case "mcp": {
          const outcome = await attempt(() => serverFor(on(step)).handle(mcpLine(step.mcp)));
          problem = checkOutcome(step.expect, outcome) ?? missingText(step.includes, textOf(outcome.value)) ?? extraText(step.excludes, textOf(outcome.value));
          break;
        }
        case "release":
          contracts.push(JSON.parse(JSON.stringify(on(step).contract)));
          break;
        case "migrate": {
          const outcome = await attempt(() => versions.migrationBrief(on(step), step.migrate, { from: step.from, contracts, requests: requests.map((r) => r.request) }));
          const text = outcome.value?.markdown ?? "";
          problem = checkOutcome(step.expect, outcome) ?? missingText(step.includes, text) ?? extraText(step.excludes, text);
          break;
        }
        case "requests":
          problem = checkOutcome(step.expect, { value: requests }) ?? missingText(step.includes, requests.map((r) => r.markdown).join("\n"));
          break;
        case "approvals":
          problem = checkOutcome(step.expect, await attempt(async () => (await s.approvals(step.approvals === true ? undefined : step.approvals)).map(shownApproval)));
          break;
        case "approve":
        case "deny":
          problem = checkOutcome(step.expect, await attempt(async () => shownApproval(await s[kind](approvalId(step[kind]), step.user === undefined ? undefined : { user: step.user }))));
          break;
        case "serve":
          problem = checkOutcome(step.expect, await attempt(async () => void served()));
          break;
        case "panel": {
          const outcome = await attempt(() => askPanel(step.panel));
          const text = JSON.stringify([outcome.value?.headers, outcome.value?.body]);
          problem = checkOutcome(step.expect, outcome) ?? missingText(step.includes, text) ?? extraText(step.excludes, text);
          break;
        }
        case "http": {
          const outcome = await attempt(async () => {
            if (!step.http.times) return http(step.http);
            const all = await Promise.all(Array.from({ length: step.http.times }, () => http(step.http)));
            return all.map((r) => r.status).sort();
          });
          const text = JSON.stringify([outcome.value?.headers, outcome.value?.body]);
          problem = checkOutcome(step.expect, outcome) ?? missingText(step.includes, text) ?? extraText(step.excludes, text);
          break;
        }
        case "tool": {
          const outcome = await attempt(() => callTool(step));
          const text = typeof outcome.value === "string" ? outcome.value : JSON.stringify(outcome.value ?? outcome.error);
          problem = checkOutcome(step.expect, outcome) ?? missingText(step.includes, text) ?? extraText(step.excludes, text);
          break;
        }
        case "installRequests": {
          const outcome = await attempt(async () => (await s.installRequests(step.installRequests === true ? undefined : step.installRequests))
            .map((r) => ({ ...r, replaces: r.replaces.map((x) => ({ ...x, id: alias(x.id) })) })));
          const text = outcome.value?.map((r) => r.markdown).join("\n");
          problem = checkOutcome(step.expect, outcome) ?? missingText(step.includes, text) ?? extraText(step.excludes, text);
          break;
        }
        case "approveInstall": {
          const outcome = await attempt(() => s.approveInstall(step.approveInstall, step.user === undefined ? undefined : { user: step.user }));
          if (outcome.value) {
            const f = outcome.value;
            (features[step.as] = f), (ids[step.as] = f.id);
            outcome.value = { id: alias(f.id), name: f.name, user: f.user, hash: f.hash, origin: f.origin, grant: [...f.grant].sort() };
          }
          problem = checkOutcome(step.expect, outcome);
          break;
        }
        case "denyInstall":
          problem = checkOutcome(step.expect, await attempt(() => s.denyInstall(step.denyInstall, step.user === undefined ? undefined : { user: step.user })));
          break;
        case "cutShort":
          problem = await cutShort(step);
          break;
        case "storeFails":
          shared.storeFails = step.storeFails;
          shared.storeFailsFor = step.keys;
          break;
        case "work":
          problem = checkOutcome(step.expect, await attempt(async () => {
            const heard = [];
            for (const job of jobs.splice(0).map((text) => JSON.parse(text))) {
              heard.push(await s.causedBy("cause" in step ? step.cause : job.cause, () => shared.tell(job, job.user)));
            }
            return heard;
          }));
          break;
        case "sync":
          problem = checkOutcome(step.expect, await attempt(async () => {
            await s.sync(step.sync);
            const found = s.features(step.sync);
            for (const f of found) features[alias(f.id)] = f;
            return found.map((f) => alias(f.id));
          }));
          break;
        case "together":
          problem = checkOutcome(step.expect, await together(step.together));
          break;
        case "authenticated":
          problem = checkOutcome({ result: step.authenticated }, { value: shared.authenticated ?? 0 });
          break;
        default:
          problem = `unknown step ${JSON.stringify(step)}`;
      }
      await nameApprovals();
      if (problem) return { ok: false, reason: `step ${i + 1} (${kind}): ${problem}` };
    }
    return { ok: true };
  } finally {
    processes.set(current, { s, features });
    for (const p of processes.values()) {
      for (const f of Object.values(p.features)) f?.uninstall();
      p.s.close();
    }
  }
}
