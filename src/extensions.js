// Graft's own surface on an app: extensions are ordinary features installed on it. Graft asks them before a
// feature is installed on the app (before.feature.install) and sends them the app's audit entries
// (audit.written). The app's surface does both through the same before() and emit() any host uses.
import { readSource } from "#read-source";
import { openDevMode } from "./devmode.js";

/** Options a host may set for Graft's own surface, besides `user`. The rest of its definition is Graft's. */
export const EXTENSION_OPTIONS = ["canGrant", "audit", "limits", "network", "secrets", "secretStore", "store", "fetch", "now", "timeZone", "approve", "schedule"];

/** At most this many audit entries go to extensions in one delivery. */
export const AUDIT_BATCH = 100;

/** The definition of Graft's own surface on `app`. */
export function graftDefinition(app) {
  return {
    name: "Graft",
    about: `Graft's own surface on ${app.name}. Extensions are features installed here: they can check each feature before it's installed on ${app.name}, and receive ${app.name}'s audit log. An extension runs as the user who installed it here, whatever triggered it: its storage is that user's in commands, events and checks alike.`,
    version: "0.3.1",
    capabilities: {
      "features.list": {
        does: `Lists the features installed on ${app.name} for a user, oldest first: [{ id, name, hash, origin, surfaceVersion, grant, installedAt }], surfaceVersion being the version of ${app.name}'s surface it was installed for, grant the scopes the user granted.`,
        label: `See which features each person has installed on ${app.name}`,
        scope: "features:read",
        effect: "read",
        input: { user: "string" },
        run: async ({ user }) => {
          await app.sync(user);
          return app.features(user).map((f) => ({ id: f.id, name: f.name, hash: f.hash, origin: f.origin, surfaceVersion: f.surfaceVersion, grant: [...f.grant].sort(), installedAt: f.stats.installedAt }));
        },
      },
    },
    events: {
      "audit.written": { label: `A feature does anything on ${app.name}, or is installed or uninstalled. It is told who, which feature and what was called`, means: `Features called capabilities on ${app.name}, or were installed, refused or uninstalled, or a user was forgotten. Payload: { entries, dropped }: the audit entries, oldest first, each { at, user, feature, featureId, featureHash, surfaceVersion, capability, ok, ms, deprecated?, error?, internal?, detail?, approval? }, and how many were dropped since the last delivery because over 1,000 were waiting. surfaceVersion is the version of ${app.name}'s surface the feature was installed for; deprecated is true when the call goes away in a later version. Installs are entries too, with capability "graft.install" or "graft.uninstall" and also { outcome: "installed" | "refused" | "uninstalled", origin, grant, checks? }: featureId null when refused, error the refusal, checks each check's answer { feature, ok, veto?, error? }. "graft.forget", with outcome "forgotten" and no feature, says that everything kept for user was deleted: delete what you keep about them too. Up to ${AUDIT_BATCH} entries at a time, one delivery at a time, so one command's calls may arrive over several deliveries.` },
    },
    before: {
      "feature.install": {
        means: `A feature is about to be installed on ${app.name}. Payload: { user, name, hash, origin, needs: [{ capability, scope, effect }], scopes, grant, network, secrets, commands, events, source }: scopes are the ones it uses; grant the ones the user is granting, sorted, starting with "*" if they grant everything (every scope it stands for is listed too, never network domains or secrets); origin where the person installing it says the code came from, as they gave it (Graft doesn't check it), or null; effect read, write or destructive. Veto it with a reason the person installing it reads, naming what to change; say nothing to let it through.`,
        label: `Read the code of every feature before anyone installs it on ${app.name}, and refuse it`,
        scope: "features:check",
      },
    },
    ...(typeof app.devMode === "function" && { devMode: () => extensionsDevMode(app) }),
  };
}

const sectionsOf = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : value === undefined ? {} : { Result: value };

/**
 * Developer mode for Graft's own surface: the app's developer mode, with the extension tried on the sample
 * copy's own Graft surface, as its extensions user. Two more steps install a feature in the app (so checks
 * run) and run its commands (so audit entries flow), and every step shows what reached the extensions.
 */
async function extensionsDevMode(app) {
  const session = await openDevMode(app);
  const dev = session.surface;
  if (!dev.extensions) {
    await session.close?.();
    throw new Error(`${app.name}'s devMode returns a surface without extensions, so there's nowhere to try one. Give the surface it returns the same extensions: { user } as ${app.name}'s`);
  }
  const user = session.user;
  const sent = [];
  let check = null;
  // One clock: --tick moves Graft's, and the app's audit entries follow it.
  dev.now = () => dev.extensions.now();
  dev._onExtensions = (kind, value) => (kind === "audit.written" ? sent.push(...value) : (check = value));
  const deliveries = () =>
    sent.splice(0).map(({ feature, ok, result, error, entries }) => ({ feature, entries, ok, ...(ok ? { result: result ?? null } : { error }) }));
  /** Run a step on the app, then wait for the audit entries it wrote to reach the extensions, and show them. */
  const step = (run) => async (input) => {
    sent.length = 0;
    let sections;
    try {
      sections = { ...sectionsOf(await run(input)) };
    } catch (error) {
      await dev.flush();
      if (!sent.length) throw error;
      sections = { Failed: error.message, ok: false };
    }
    await dev.flush();
    const shown = deliveries();
    if (shown.length) {
      sections["Sent to extensions (audit.written)"] = shown;
      if (shown.some((d) => !d.ok)) sections.ok = false;
    }
    return sections;
  };
  const actions = {
    install: {
      does: `Install a feature in ${app.name} for the sample user "${user}", so extensions check it first: --install '{"file":"other.js"}' (or "source" with the code; "grant", default ["*"]; "origin"; "name")`,
      run: step(async ({ file, source, grant = ["*"], origin, name, ...rest } = {}) => {
        const extra = Object.keys(rest);
        if (extra.length) throw new Error(`--install takes file or source, grant, origin and name, not ${extra.join(", ")}`);
        if ((file === undefined) === (source === undefined)) throw new Error('--install needs the feature as "file" (a path) or "source" (its code), one of them');
        if (!Array.isArray(grant) || !grant.every((g) => typeof g === "string")) throw new Error("--install's grant is a list of scopes, like [\"*\"]");
        const code = source ?? (await readSource(String(file)));
        check = null;
        try {
          const f = await dev.install(code, { user, grant, origin, name });
          return { Installed: { name: f.name, id: f.id, hash: f.hash, commands: f.commands }, ...checked() };
        } catch (error) {
          if (!check?.vetoed) throw error;
          return { Refused: { by: check.vetoed.feature, reason: check.vetoed.reason }, ...checked() };
        }
      }),
    },
    "app-run": {
      does: `Run a command of a feature installed with --install, as the sample user: --app-run '{"command":"Do the thing","input":{}}'. Its calls go to audit.written`,
      run: step(async ({ command, input = {}, ...rest } = {}) => {
        const extra = Object.keys(rest);
        if (extra.length) throw new Error(`--app-run takes command and input, not ${extra.join(", ")}`);
        const all = dev.commands(user);
        const found = all.find((c) => c.command === command);
        if (!found) throw new Error(`No feature installed in ${app.name} for "${user}" has the command ${JSON.stringify(command)}. Install one with --install first. Commands: ${all.map((c) => JSON.stringify(c.command)).join(", ") || "none"}`);
        return { [`${found.feature}: ${command}`]: (await found.run(input)) ?? null };
      }),
    },
  };
  function checked() {
    const list = (check?.deliveries ?? []).map(({ feature, ok, error, veto }) => ({ feature, ok, ...(error !== undefined && { error }), ...(veto !== undefined && { veto }) }));
    return { "Checked by (before.feature.install)": list.length ? list : "no extension checks installs", ...(list.some((d) => !d.ok) && { ok: false }) };
  }
  for (const [name, action] of Object.entries(session.actions)) {
    if (Object.hasOwn(actions, name)) throw new Error(`${app.name}'s devMode step "${name}" clashes with graft try --extensions's own --${name}; rename it`);
    actions[name] = { does: action.does, run: step(action.run) };
  }
  return {
    surface: dev.extensions,
    user: dev.extensionsUser,
    actions,
    ...(session.show && { show: async () => ({ ...sectionsOf(await session.show()) }) }),
    close: async () => {
      dev.close();
      await session.close?.();
    },
  };
}

/** What before.feature.install's handlers see. */
export function installPayload(app, { user, name, hash, origin, shape, granted, everything, source }) {
  const needs = shape.needs.map((n) => {
    const cap = app.capabilities[n];
    return { capability: n, scope: cap.scope ?? n, effect: cap.effect ?? "write" };
  });
  const scopes = [...new Set([
    ...needs.map((n) => n.scope),
    ...shape.on.filter((e) => e.startsWith("before.")).map((e) => app.hooks[e.slice(7)].scope),
    ...shape.network.map((d) => `net:${d}`),
    ...shape.secrets.map((s) => `secret:${s}`),
  ])];
  return {
    user,
    name,
    hash,
    origin,
    needs,
    scopes,
    grant: [...(everything ? ["*"] : []), ...granted].sort(),
    network: [...shape.network],
    secrets: [...shape.secrets],
    commands: shape.commands.map((c) => c.name),
    events: [...shape.on],
    source,
  };
}
