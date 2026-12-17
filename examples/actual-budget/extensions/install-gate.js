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

// The owner's list of reviewed code, imported from the reviewed repository: { hashes, from, importedAt }.
// A feature's origin is whatever the installer says, so only its hash ties it to reviewed code.
async function reviewedList() {
  return (await graft.storage.get({ key: "reviewed" })) || { hashes: [], from: null, importedAt: null };
}

function parseHash(entry, i) {
  const token = String(entry).trim().split(/\s+/)[0].toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(token)) {
    throw new Error(
      "Entry " + (i + 1) + ' ("' + String(entry).slice(0, 80) + '") isn\'t a SHA-256 hash. Give each as "sha256:<64 hex>", ' +
        "or paste the lines of `shasum -a 256 *.js` run in the reviewed repository. Nothing was imported."
    );
  }
  return "sha256:" + token;
}

function check(p, domains, reviewed) {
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
  if (changes.length && !reviewed.hashes.includes(p.hash)) {
    const what = changes.map((n) => n.capability + " (" + n.effect + ")").join(", ");
    const list = reviewed.hashes.length
      ? reviewed.hashes.length + " imported " + reviewed.importedAt.slice(0, 10) + (reviewed.from ? " from " + reviewed.from : "")
      : "empty: none imported yet";
    reasons.push(
      "It changes the budget (" + what + "), and its code isn't on the owner's reviewed list (" + list + "). " +
        "Get it merged in " + REPO + ' and ask the owner to add it with "Import reviewed hashes", or use a read-only version. ' +
        "Origins aren't trusted: only the code's hash counts."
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
  "Import reviewed hashes": {
    does:
      "Replace the list of reviewed code with the hashes of the files in the reviewed repository (" + REPO + "), " +
      "as \"sha256:<hex>\" or the lines `shasum -a 256 *.js` prints there. Features that change the budget install only if their hash is on it.",
    input: { hashes: "array", from: "string?" },
    run: async ({ hashes, from }) => {
      const parsed = [...new Set(hashes.map(parseHash))];
      const now = await graft.time.now();
      await graft.storage.set({ key: "reviewed", value: { hashes: parsed, from: from || null, importedAt: now.at } });
      return "Imported " + parsed.length + " reviewed hash" + (parsed.length === 1 ? "" : "es") + (from ? " from " + from : "") +
        ". Features that change the budget now install only if their code is one of these.";
    },
  },
  "Reviewed hashes": {
    does: "Show the reviewed code's hashes, where they came from and when they were imported.",
    input: {},
    run: async () => reviewedList(),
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
    const reasons = check(p, await allowedDomains(), await reviewedList());
    if (!reasons.length) return;
    const now = await graft.time.now();
    const log = (await graft.storage.get({ key: "refusals" })) || [];
    log.push({ at: now.at, user: p.user, feature: p.name, hash: p.hash, origin: p.origin || null, grant: p.grant, reasons });
    await graft.storage.set({ key: "refusals", value: log.slice(-MAX_REFUSALS) });
    return {
      veto:
        '"' + p.name + '" was refused by the owner\'s install rules:\n' +
        reasons.map((r, i) => i + 1 + ". " + r).join("\n"),
    };
  },
};
