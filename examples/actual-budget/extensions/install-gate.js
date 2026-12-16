export const name = "Install gate";

export const needs = [];

const REPO = "https://github.com/vinod-family/actual-features/";
const DEFAULT_DOMAINS = ["ntfy.sh"];
const MAX_REFUSALS = 50;

async function allowedDomains() {
  const saved = await graft.storage.get({ key: "domains" });
  return saved === null ? DEFAULT_DOMAINS.slice() : saved;
}

function normalizeDomain(d) {
  return String(d).trim().toLowerCase().replace(/\.$/, "");
}

function fromRepo(origin) {
  if (typeof origin !== "string") return false;
  const o = origin.trim();
  if (o.slice(0, REPO.length).toLowerCase() !== REPO) return false;
  const rest = o.slice(REPO.length);
  if (rest.length === 0) return false;
  return !/(^|\/)\.\.?(\/|$)|[?#\\]|%2e|%2f/i.test(rest);
}

function check(p, domains) {
  const reasons = [];
  const grant = p.grant || [];
  const network = (p.network || []).map(normalizeDomain);
  const uses = (p.scopes || []).concat(
    network.map((d) => "net:" + d),
    (p.secrets || []).map((s) => "secret:" + s)
  );
  const onlyThis = "grant only " + (uses.length ? JSON.stringify(uses) : "[] (it uses no scopes)") + ".";

  if (grant.includes("*")) {
    reasons.push('It was granted everything ("*"). Instead, ' + onlyThis);
  } else {
    const extra = grant.filter((g) => !uses.includes(g));
    if (extra.length) {
      reasons.push(
        "It was granted scopes it doesn't use: " + extra.join(", ") +
          ' (granting everything, "*", does this). Instead, ' + onlyThis
      );
    }
  }

  const changes = (p.needs || []).filter((n) => n.effect !== "read");
  if (changes.length && !fromRepo(p.origin)) {
    const what = changes.map((n) => n.capability + " (" + n.effect + ")").join(", ");
    reasons.push(
      "It changes the budget (" + what + ") but its origin is " +
        (p.origin ? '"' + p.origin + '"' : "not given") +
        ", not the reviewed repository " + REPO +
        ". Get it reviewed and merged there and install it from there, or use a read-only version."
    );
  }

  const granted = grant.filter((g) => g.startsWith("net:")).map((g) => normalizeDomain(g.slice(4)));
  const talks = [...new Set(network.concat(granted))];
  const blocked = talks.filter((d) => !domains.includes(d));
  if (blocked.length) {
    reasons.push(
      "It sends data to " + blocked.join(", ") + ", which " + (blocked.length > 1 ? "are" : "is") +
        " not on the owner's allowed domains (" + (domains.join(", ") || "none") +
        "). Ask the owner to allow " + (blocked.length > 1 ? "them" : "it") +
        ' with "Allow domain", or use a feature that only talks to allowed domains.'
    );
  }
  return reasons;
}

export const commands = {
  "Allow domain": {
    does: "Let features send data to this domain.",
    input: { domain: "string" },
    run: async ({ domain }) => {
      const d = normalizeDomain(domain);
      if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d)) {
        throw new Error('"' + domain + '" is not a domain name. Give one like "ntfy.sh", without https:// or a path.');
      }
      const domains = await allowedDomains();
      if (domains.includes(d)) return d + " is already allowed. Allowed: " + domains.join(", ") + ".";
      domains.push(d);
      await graft.storage.set({ key: "domains", value: domains });
      return "Allowed " + d + ". Allowed: " + domains.join(", ") + ".";
    },
  },
  "Remove domain": {
    does: "Stop allowing features that send data to this domain. Features already installed stay installed.",
    input: { domain: "string" },
    run: async ({ domain }) => {
      const d = normalizeDomain(domain);
      const domains = await allowedDomains();
      if (!domains.includes(d)) {
        return d + " wasn't on the list, so nothing changed. Allowed: " + (domains.join(", ") || "none") + ".";
      }
      const left = domains.filter((x) => x !== d);
      await graft.storage.set({ key: "domains", value: left });
      return "Removed " + d + ". Allowed: " + (left.join(", ") || "none") + ".";
    },
  },
  "Allowed domains": {
    does: "Show the domains features may send data to.",
    input: {},
    run: async () => {
      const domains = await allowedDomains();
      return domains.length ? domains : "No domains are allowed: features that use the network are refused.";
    },
  },
  "Recent refusals": {
    does: "Show the latest features refused, newest first, and why.",
    input: { limit: "number?" },
    run: async ({ limit }) => {
      const log = (await graft.storage.get({ key: "refusals" })) || [];
      if (!log.length) return "Nothing has been refused.";
      return log.slice(-(limit || 20)).reverse();
    },
  },
};

export const on = {
  "before.feature.install": async (p) => {
    const reasons = check(p, await allowedDomains());
    if (!reasons.length) return;
    const now = await graft.time.now();
    const log = (await graft.storage.get({ key: "refusals" })) || [];
    log.push({ at: now.at, user: p.user, feature: p.name, origin: p.origin || null, grant: p.grant, reasons });
    await graft.storage.set({ key: "refusals", value: log.slice(-MAX_REFUSALS) });
    return {
      veto:
        '"' + p.name + '" was refused by the owner\'s install rules:\n' +
        reasons.map((r, i) => i + 1 + ". " + r).join("\n"),
    };
  },
};
