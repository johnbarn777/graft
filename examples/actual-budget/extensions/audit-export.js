// An extension on Graft's own surface for Actual: sends Actual's audit log to Datadog's log intake, one
// request per batch, with the owner's Datadog API key added by Actual. If Datadog can't be reached, the
// newest 200 unsent entries are kept and sent with the next batch.
export const name = "Audit export";
export const network = ["http-intake.logs.datadoghq.com"];
export const secrets = ["datadog"];

const INTAKE = "https://http-intake.logs.datadoghq.com/api/v2/logs";
const KEEP = 200;

const log = (e) => ({
  ddsource: "graft",
  service: "actual-budget",
  status: e.ok ? "info" : "error",
  message: `${e.feature} called ${e.capability} for ${e.user}${e.ok ? "" : ` and failed: ${e.error ?? "no reason given"}`}`,
  ...e,
  ...(e.error && { error: e.error.slice(0, 500) }),
  ...(e.detail && { detail: e.detail.slice(0, 500) }),
});

export const on = {
  "audit.written": async ({ entries, dropped }) => {
    const unsent = (await graft.storage.get({ key: "unsent" })) ?? [];
    const logs = [...unsent, ...entries.map(log)];
    if (dropped) logs.push({ ddsource: "graft", service: "actual-budget", status: "warn", message: `${dropped} audit entries were dropped before they reached this exporter` });
    let problem;
    try {
      const res = await graft.net.fetch({ url: INTAKE, method: "POST", secret: "datadog", headers: { "Content-Type": "application/json" }, body: JSON.stringify(logs) });
      if (!res.ok) problem = `Datadog answered ${res.status}: ${res.body.slice(0, 200)}`;
    } catch (error) {
      problem = error.message;
    }
    const sent = (await graft.storage.get({ key: "sent" })) ?? 0;
    if (!problem) {
      await graft.storage.set({ key: "unsent", value: [] });
      await graft.storage.set({ key: "sent", value: sent + logs.length });
      return;
    }
    await graft.storage.set({ key: "unsent", value: logs.slice(-KEEP) });
    await graft.storage.set({ key: "lastError", value: problem });
    throw new Error(`${problem}. Kept ${Math.min(logs.length, KEEP)} entries to send with the next batch`);
  },
};

export const commands = {
  "Export status": {
    does: "How many entries went to Datadog, how many wait to be sent, and the last error.",
    run: async () => ({
      sent: (await graft.storage.get({ key: "sent" })) ?? 0,
      waiting: ((await graft.storage.get({ key: "unsent" })) ?? []).length,
      lastError: (await graft.storage.get({ key: "lastError" })) ?? null,
    }),
  },
};
