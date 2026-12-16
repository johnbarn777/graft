// Graft's own surface on an app: extensions are ordinary features installed on it. Graft asks them before a
// feature is installed on the app (before.feature.install) and sends them the app's audit entries
// (audit.written). The app's surface does both through the same before() and emit() any host uses.

/** Options a host may set for Graft's own surface, besides `user`. The rest of its definition is Graft's. */
export const EXTENSION_OPTIONS = ["canGrant", "audit", "limits", "network", "secrets", "secretStore", "store", "fetch", "now", "timeZone", "approve", "schedule"];

/** At most this many audit entries go to extensions in one delivery. */
export const AUDIT_BATCH = 100;

/** The definition of Graft's own surface on `app`. */
export function graftDefinition(app) {
  return {
    name: "Graft",
    about: `Graft's own surface on ${app.name}. Extensions are features installed here: they can check each feature before it's installed on ${app.name}, and receive ${app.name}'s audit log.`,
    version: "0.3.0",
    capabilities: {
      "features.list": {
        does: `Lists the features installed on ${app.name} for a user, oldest first: [{ id, name, hash, origin, grant, installedAt }], grant being the scopes the user granted.`,
        scope: "features:read",
        effect: "read",
        input: { user: "string" },
        run: ({ user }) =>
          app.features(user).map((f) => ({ id: f.id, name: f.name, hash: f.hash, origin: f.origin, grant: [...f.grant].sort(), installedAt: f.stats.installedAt })),
      },
    },
    events: {
      "audit.written": `Features called capabilities on ${app.name}. Payload: { entries, dropped }: the audit entries, oldest first, each { at, user, feature, featureId, featureHash, capability, ok, ms, error?, detail?, approval? }, and how many were dropped since the last delivery because over 1,000 were waiting. Up to ${AUDIT_BATCH} entries at a time, one delivery at a time.`,
    },
    before: {
      "feature.install": {
        means: `A feature is about to be installed on ${app.name}. Payload: { user, name, hash, origin, needs: [{ capability, scope, effect }], scopes, grant, network, secrets, commands, events, source }: scopes are the ones it uses, grant the ones the user is granting. Veto it with a reason the person installing it reads, naming what to change; say nothing to let it through.`,
        scope: "features:check",
      },
    },
  };
}

/** What before.feature.install's handlers see. */
export function installPayload(app, { user, name, hash, origin, shape, granted, source }) {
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
    grant: [...granted].sort(),
    network: [...shape.network],
    secrets: [...shape.secrets],
    commands: shape.commands.map((c) => c.name),
    events: [...shape.on],
    source,
  };
}
