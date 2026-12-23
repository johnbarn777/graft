// The server side of <graft-panel>: panel() serves its JavaScript (graft-panel.js) and the small JSON API behind it,
// for the app to mount at a path of its own. Who is asking comes only from the app's `user(request)`, and every action
// passes it on, so an id from the browser never reaches another user's things.

import { readFileSync } from "node:fs";
import { plain } from "./request.js";
import { BODY_MAX, BODY_TAKEN, mounted, plainHeaders } from "./serve.js";
import { sha256 } from "./sha256.js";
import { triedLine } from "./versions.js";

const SIGN_IN_MS = 5000;

/** The most the browser is sent of each: characters of a result, of code and of an approval's input; and how many things. */
const RESULT = 50_000;
const ITEMS = 200;
const CODE = 200_000;
const INPUT = 50_000;
const COMMANDS = 200;
const FIELDS = 50;
const ASKS = 100;
const LOG = 50;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
/** Words of a feature or an agent, on one line without hidden characters. */
const line = (text, max = 100) => (text === null || text === undefined ? null : clip(plain(String(text).slice(0, 20_000)), max));

/** A value whole, or the start of a long list and how many items it has, or the start of its text and how long that is. */
function cut(value, max) {
  if (Array.isArray(value) && value.length > ITEMS) return { ...cut(value.slice(0, ITEMS), max), items: value.length };
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2);
  } catch {
    return { text: "It is nested too deeply to show.", size: null };
  }
  return text.length <= max ? { value: value ?? null } : { text: text.slice(0, max), size: text.length };
}

const hostOf = (origin) => {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
};

/**
 * Why a request isn't from a page of this app, or null. A page elsewhere can't send x-graft without the app's leave
 * (CORS), and the browser itself says where a request comes from. An action with no word from the browser is refused.
 * Schemes aren't compared, since a proxy that ends TLS hides the app's own.
 */
function foreign(headers, reading) {
  if (headers["x-graft"] === undefined) return "Only the Graft panel's own requests are answered here. They carry an X-Graft header";
  const site = headers["sec-fetch-site"];
  if (site !== undefined) return site === "same-origin" ? null : "This request comes from another site";
  const { origin, host } = headers;
  if (origin === undefined) return reading ? null : "The browser didn't say which site this comes from. Pass its Origin and Sec-Fetch-Site headers on to the app";
  return host !== undefined && hostOf(origin) === host.toLowerCase() ? null : "This request comes from another site. If a proxy is in front of the app, have it pass the Host header on as it came";
}

/** Whether an error's message is for the person: one Graft or a feature wrote, and not one from the app's insides. */
const forUser = (error) => error?.constructor === Error && !error.hostOnly && error.code === undefined;

/**
 * The screens for a surface's features, to mount in your own web server at one path, like /graft. It serves the
 * JavaScript of `<graft-panel src="/graft">` and what that asks for. Like endpoint(), it takes a web Request, Node's
 * (request, response), or `{ method, url, headers, body }`.
 *
 * @param {object} s  The app's surface.
 * @param {{ user: (request: any) => any, log?: (user: string) => any, mcp?: string }} options
 *   `user` gets the request as your server has it, and returns the signed-in user's id from the app's own session, or
 *   nothing to refuse. `log` returns a user's saved audit entries; default: this process's. `mcp` is the address of
 *   your endpoint(), which the panel shows to people who want to connect an agent.
 */
export function panel(s, { user: userOf, log = (user) => s.auditLog.filter((e) => e.user === user).reverse(), mcp = null } = {}) {
  if (typeof s?.install !== "function") throw new Error("panel() needs the app's surface: panel(surface, { user: (request) => id })");
  if (typeof userOf !== "function") {
    throw new Error("panel() needs user: (request) => id, which returns the signed-in user's id from your app's own session, or nothing to refuse. Without it, anyone could act as any user");
  }

  const script = readFileSync(new URL("./graft-panel.js", import.meta.url), "utf8");
  const tag = `"${sha256(script)}"`;

  /** What a feature or a request may do, and what it listens for, in the surface's words. */
  const uses = ({ events, asks }) => ({
    asks: asks.slice(0, ASKS), tooMany: asks.length > ASKS,
    events: s.contract.events.filter(({ name }) => events.includes(name)).map((e) => e.label ?? e.means),
  });
  const usesOf = (declared, on) => uses({ events: on, asks: s._asks({ ...declared, on }) });
  const names = (commands) => ({ commands: commands.slice(0, FIELDS).map((c) => line(c)), more: Math.max(0, commands.length - FIELDS) });
  const waiting = async (user, id) => (await s.approvals(user)).find((a) => a.id === id);
  const inputOf = (a) => JSON.stringify(a.input, null, 2);
  const TOO_MANY = `It asks for more than ${ASKS} things, too many to show, so it can't be installed here. Ask for a version that names only what it needs`;

  async function state(user) {
    await s.sync(user);
    const entries = [...(await log(user))].filter((e) => e?.user === user).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    const features = s.features(user);
    const commands = s.commands(user);
    const lastRun = (f) => f.stats.lastRunAt ?? entries.find((e) => e.featureId === f.id && !e.capability.startsWith("graft."))?.at ?? null;
    return {
      app: s.name,
      mcp,
      features: features.map((f) => ({ id: f.id, name: line(f.name), installedAt: f.stats.installedAt, lastRunAt: lastRun(f), ...usesOf(f, f.on) })),
      notRunning: (await s.kept(user)).map((k) => ({ id: k.id, name: line(k.name), error: line(k.error, 1000) })),
      commands: commands.slice(0, COMMANDS).map((c) => ({
        id: c.id, feature: line(c.feature), command: c.command, name: line(c.command), does: line(c.does, 500), input: c.input && Object.fromEntries(Object.entries(c.input).slice(0, FIELDS)),
      })),
      moreCommands: Math.max(0, commands.length - COMMANDS),
      requests: (await s.installRequests(user)).filter((r) => r.status === "waiting").map((r) => {
        const had = r.replaces.length ? new Set(r.replaces.flatMap((old) => old.grant)) : null;
        const { asks, ...rest } = usesOf(r, r.events);
        return {
          id: r.id, name: line(r.name), why: line(r.why, 2000), at: r.at, ...rest, ...names(r.commands), replaces: Boolean(had),
          asks: asks.map((a) => ({ ...a, ...(had && !had.has(a.scope) && { added: true }) })), tried: r.tried && line(triedLine(r.file, r.tried), 1000),
        };
      }),
      approvals: (await s.approvals(user)).filter((a) => a.status !== "denied").map((a) => {
        const input = inputOf(a);
        const whole = a.run && inputOf(a.run);
        const again = a.run && whole.length <= INPUT && commands.some((c) => c.id === a.featureId && c.command === a.run.command);
        return {
          id: a.id, featureId: a.featureId, feature: line(a.feature), capability: a.capability, label: a.label, explanation: line(a.explanation, 301), status: a.status, at: a.at, expiresAt: a.expiresAt,
          input: input.length <= INPUT ? input : null, size: input.length, run: again ? { ...a.run, name: line(a.run.command), text: whole } : null,
        };
      }),
      secrets: await s.secrets(user),
      log: entries.slice(0, LOG).map((e) => ({
        at: e.at, feature: line(e.feature), capability: line(e.capability), ok: e.ok, outcome: e.outcome ?? null, internal: e.internal === true, waiting: e.waiting === true,
        detail: line(e.detail, 300), error: e.internal ? null : line(e.error, 1000),
      })),
    };
  }

  const actions = {
    async run(user, { id, command, input }) {
      await s.sync(user);
      const found = s.commands(user).find((c) => c.id === id && c.command === command);
      if (!found) throw new Error("You have no such command. Its feature may have been uninstalled or updated: reload the page");
      return cut(await found.run(input ?? {}), RESULT);
    },
    uninstall: (user, { id }) => s.uninstall(String(id), { user }),
    async inspect(user, { source }) {
      await s.sync(user);
      const found = await s.inspect(source);
      const { asks, tooMany, events } = uses(found);
      if (tooMany) throw new Error(TOO_MANY);
      const had = [...s.features(user), ...(await s.kept(user))].some((f) => f.name === found.name);
      return { name: found.name, label: line(found.name), asks, events, ...names(found.commands.map((c) => c.name)), replaces: had };
    },
    async install(user, { source, name, scopes }) {
      if (typeof name !== "string" || !Array.isArray(scopes) || !scopes.every((x) => typeof x === "string")) throw new Error("Send source, name and scopes, as inspect returned them");
      await s.install(source, { user, name, grant: scopes });
    },
    async approve(user, { id }) {
      const asked = await waiting(user, id);
      if (asked && inputOf(asked).length > INPUT) throw new Error("Its input is too long to show, so it can't be approved here. Say no, and run it with less at a time");
      await s.approve(String(id), { user });
    },
    deny: async (user, { id }) => void (await s.deny(String(id), { user })),
    async approveInstall(user, { id }) {
      const asked = (await s.installRequests(user)).find((r) => r.id === id);
      if (asked && usesOf(asked, asked.events).tooMany) throw new Error(TOO_MANY);
      await s.approveInstall(String(id), { user });
    },
    denyInstall: (user, { id }) => s.denyInstall(String(id), { user }),
    async code(user, { id }) {
      const asked = (await s.installRequests(user)).find((r) => r.id === id);
      if (!asked) throw new Error("No such install request is waiting. It may have been answered already: reload the page");
      return cut(asked.source, CODE);
    },
    setSecret: (user, { name, value }) => s.setSecret(user, String(name), value || null),
  };

  const answer = (status, body, extra) => ({
    status,
    headers: {
      "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "content-type": "application/json", ...extra,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const refuse = (status, error, extra) => answer(status, { error }, extra);

  async function signedIn(request) {
    let timer;
    const tooSlow = new Promise((_, fail) => (timer = setTimeout(fail, SIGN_IN_MS, new Error("it took over 5 seconds"))));
    try {
      return await Promise.race([Promise.resolve().then(() => userOf(request)), tooSlow]);
    } catch (error) {
      console.error("Graft: panel()'s user(request) failed, so nobody was signed in:", error);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function respond({ method = "GET", url, headers: given, body }, request) {
    const headers = plainHeaders(given);
    const what = String(url ?? "").split(/[?#]/)[0].split("/").at(-1);
    const act = Object.hasOwn(actions, what) ? actions[what] : null;
    if (!act && what !== "state" && what !== "panel.js") return refuse(404, "Nothing is here. <graft-panel src=\"...\"> takes the path panel() is mounted at, and asks for what's under it");
    const expected = act ? "POST" : "GET";
    if (method !== expected) return refuse(405, `Use ${expected}`, { allow: expected });
    if (what === "panel.js") {
      const fresh = headers["if-none-match"] === tag;
      return answer(fresh ? 304 : 200, fresh ? "" : script, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", etag: tag });
    }
    const why = foreign(headers, !act);
    if (why) return refuse(403, why);
    const user = await signedIn(request);
    if (user === null || user === undefined || user === false || user === "") return refuse(401, "Sign in first");
    if (typeof user !== "string") return refuse(500, "panel()'s user(request) should return the user's id as a string, or nothing to refuse. It returned something else, so nobody was signed in");
    try {
      if (!act) return answer(200, await state(user));
      if (!/^application\/json\s*(;|$)/i.test(headers["content-type"] ?? "")) return refuse(415, "Send Content-Type: application/json");
      let input = request.readableDidRead && request.body; // Parsed already, as by express.json()
      if (!input) {
        const raw = typeof body === "function" ? await body(BODY_MAX) : body ?? "";
        if (raw === null || Buffer.byteLength(raw) > BODY_MAX) return refuse(413, `Send up to ${BODY_MAX.toLocaleString("en-US")} bytes`);
        try {
          input = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
        } catch {}
      }
      if (input === null || typeof input !== "object" || Array.isArray(input)) return refuse(400, "Send a JSON object");
      return answer(200, (await act(user, input)) ?? {});
    } catch (error) {
      if (error.message === BODY_TAKEN) throw error;
      if (act && forUser(error)) return refuse(400, line(error.message, 1000));
      console.error(`Graft: the panel's ${what} failed:`, error);
      return refuse(500, `${s.name} had a problem of its own, so this may not have gone through. Try again later`);
    }
  }

  return mounted(respond, (message) => refuse(500, message));
}
