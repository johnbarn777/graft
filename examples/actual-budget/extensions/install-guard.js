// An extension on Graft's own surface for Actual: checks every feature before it's installed.
// It refuses code the owner blocked and a second copy of code a user already has, and tells the owner
// through ntfy when someone installs a feature that can change the budget.
export const name = "Install guard";
export const needs = ["features.list"];
export const network = ["ntfy.sh"];
export const secrets = ["ntfy"];

const get = async (key, fallback) => (await graft.storage.get({ key })) ?? fallback;

export const on = {
  "before.feature.install": async (p) => {
    const blocked = await get("blocked", {});
    if (blocked[p.hash]) {
      return { veto: `This code (${p.hash}) is blocked: ${blocked[p.hash].why}. Install a different version, or ask the owner to unblock it.` };
    }
    const same = (await graft.features.list({ user: p.user })).find((f) => f.hash === p.hash);
    if (same) return { veto: `${p.user} already has this exact code installed as "${same.name}" (${same.id}). Use that one, or uninstall it first.` };

    const writes = p.needs.filter((n) => n.effect !== "read");
    const topic = await get("topic", null);
    if (!writes.length || !topic) return;
    const res = await graft.net.fetch({
      url: `https://ntfy.sh/${topic}`,
      method: "POST",
      secret: "ntfy",
      headers: { Title: `${p.user} is installing "${p.name}"`, Tags: "warning" },
      body:
        `It can change the budget: ${writes.map((n) => `${n.capability} (${n.effect})`).join(", ")}. ` +
        `Scopes: ${p.scopes.join(", ")}. Code ${p.hash}, ${p.origin ? `from ${p.origin}` : "origin not given"}.`,
    });
    if (!res.ok) console.warn(`ntfy answered ${res.status}: ${res.body.slice(0, 200)}`);
  },
};

export const commands = {
  "Notify me": {
    does: "Send a notice to this ntfy topic when someone installs a feature that can change the budget.",
    input: { topic: "string" },
    run: async ({ topic }) => {
      if (!/^[\w-]{1,64}$/.test(topic)) throw new Error("A topic is 1 to 64 letters, digits, - or _");
      await graft.storage.set({ key: "topic", value: topic });
      return `Notices go to ntfy.sh/${topic}.`;
    },
  },
  "Block code": {
    does: "Refuse every install of this exact code (its sha256 hash), with the reason people will see.",
    input: { hash: "string", why: "string" },
    run: async ({ hash, why }) => {
      if (!/^sha256:[0-9a-f]{64}$/.test(hash)) throw new Error('hash looks like "sha256:" and 64 hex digits, as features.list and the audit log show it');
      if (!why.trim()) throw new Error("Say why, so the person installing it knows what to do instead");
      const blocked = await get("blocked", {});
      blocked[hash] = { why: why.trim(), at: (await graft.time.now()).at };
      await graft.storage.set({ key: "blocked", value: blocked });
      return `Blocked ${hash}. Already installed copies keep running; uninstall them to stop them.`;
    },
  },
  "Unblock code": {
    does: "Let this code be installed again.",
    input: { hash: "string" },
    run: async ({ hash }) => {
      const blocked = await get("blocked", {});
      if (!blocked[hash]) return `${hash} isn't blocked.`;
      delete blocked[hash];
      await graft.storage.set({ key: "blocked", value: blocked });
      return `Unblocked ${hash}.`;
    },
  },
  "Blocked code": {
    does: "List the blocked code and why.",
    run: async () => {
      const blocked = Object.entries(await get("blocked", {})).map(([hash, b]) => ({ hash, ...b }));
      return blocked.length ? blocked : "Nothing is blocked.";
    },
  },
};
