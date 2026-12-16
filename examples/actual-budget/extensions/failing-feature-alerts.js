export const name = "Failing feature alerts";
export const needs = ["features.list"];
export const network = ["ntfy.sh"];
export const secrets = ["ntfy"];

const TOPIC_URL = "https://ntfy.sh/actual-owner";
const THRESHOLD = 3;
const QUIET_MS = 24 * 60 * 60 * 1000;
const KEEP_RECENT = 200;

async function load() {
  return (await graft.storage.get({ key: "state" })) || { features: {}, recent: [], dropped: 0 };
}

async function save(state) {
  await graft.storage.set({ key: "state", value: state });
}

const owners = {};
async function ownerOf(user, featureId) {
  if (!(user in owners)) {
    try {
      owners[user] = await graft.features.list({ user });
    } catch (e) {
      owners[user] = [];
    }
  }
  return owners[user].find((f) => f.id === featureId) || null;
}

async function notify(f) {
  const lines = [
    `"${f.name}" has failed ${f.pending} time${f.pending === 1 ? "" : "s"} since you were last told.`,
    `Whose: ${f.user}${f.origin ? " (from " + f.origin + ")" : ""}`,
    `Capability: ${f.lastCapability}`,
    `Last error: ${f.lastError || "(no message)"}`,
    `Last failure: ${f.lastAt}`,
  ];
  const res = await graft.net.fetch({
    url: TOPIC_URL,
    method: "POST",
    secret: "ntfy",
    headers: { Title: `Actual feature failing: ${f.name}`, Priority: "high", Tags: "warning" },
    body: lines.join("\n"),
  });
  if (!res.ok) throw new Error(`ntfy answered ${res.status}: ${res.body.slice(0, 200)}`);
}

export const on = {
  "audit.written": async ({ entries, dropped }) => {
    const state = await load();
    if (dropped) state.dropped += dropped;
    let changed = !!dropped;
    for (const e of entries) {
      if (e.ok) continue;
      changed = true;
      const id = e.featureId || e.feature;
      const f = state.features[id] || (state.features[id] = {
        name: e.feature, user: e.user, pending: 0, total: 0, notifiedAt: null,
      });
      f.name = e.feature;
      f.user = e.user;
      f.pending += 1;
      f.total += 1;
      f.lastCapability = e.capability;
      f.lastError = e.error || "";
      f.lastAt = e.at;
      state.recent.push({ at: e.at, featureId: id, feature: e.feature, user: e.user, capability: e.capability, error: e.error || "" });
    }
    if (!changed) return;
    if (state.recent.length > KEEP_RECENT) state.recent = state.recent.slice(-KEEP_RECENT);

    const now = Date.parse((await graft.time.now()).at);
    for (const [id, f] of Object.entries(state.features)) {
      if (f.pending < THRESHOLD) continue;
      if (f.notifiedAt && now - Date.parse(f.notifiedAt) < QUIET_MS) continue;
      const installed = await ownerOf(f.user, id);
      if (installed) f.origin = installed.origin;
      try {
        await notify(f);
        f.notifiedAt = new Date(now).toISOString();
        f.pending = 0;
        console.log(`Notified about "${f.name}"`);
      } catch (err) {
        console.log(`Could not notify about "${f.name}": ${err.message}`);
      }
    }
    await save(state);
  },
};

function fmtAt(iso) {
  return iso ? iso.slice(0, 16).replace("T", " ") + " UTC" : "never";
}

export const commands = {
  "Show failing features": {
    does: "Lists the features whose calls failed in the last few days (7 unless you say), with whose they are and the last error.",
    input: { days: "number?" },
    run: async ({ days }) => {
      const span = days === undefined ? 7 : days;
      if (!(span > 0)) throw new Error("days must be a number above 0.");
      const state = await load();
      const since = Date.parse((await graft.time.now()).at) - span * 24 * 60 * 60 * 1000;
      const byFeature = {};
      for (const r of state.recent) {
        if (Date.parse(r.at) < since) continue;
        const b = byFeature[r.featureId] || (byFeature[r.featureId] = {
          feature: r.feature, user: r.user, failures: 0, capabilities: {},
        });
        b.failures += 1;
        b.capabilities[r.capability] = (b.capabilities[r.capability] || 0) + 1;
        b.lastAt = r.at;
        b.lastCapability = r.capability;
        b.lastError = r.error;
      }
      const list = Object.entries(byFeature)
        .map(([id, b]) => ({
          ...b,
          lastAt: fmtAt(b.lastAt),
          lastNotified: fmtAt(state.features[id] && state.features[id].notifiedAt),
          sinceLastNotice: state.features[id] ? state.features[id].pending : 0,
        }))
        .sort((a, b) => b.failures - a.failures);
      const out = { days: span, features: list };
      if (state.dropped) out.note = `${state.dropped} audit entries were dropped before reaching this extension, so counts may be low.`;
      if (!list.length) out.message = `No feature has had a failed call in the last ${span} day${span === 1 ? "" : "s"}.`;
      return out;
    },
  },
};
