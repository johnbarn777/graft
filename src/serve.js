// graft serve: the real app's surface over MCP's Streamable HTTP, for the users its authenticate() knows.
// endpoint() is the whole protocol as a function from a request to a response, to mount in a server the app
// already has; serve() puts it on a port of its own.
//
// Every request is signed in on its own: there are no sessions to steal. What an agent sends can read, try on
// sample data, ask for an install and run what the user already installed. Installs and approvals are answered on
// the surface (approveInstall, approve), which nothing here calls.

import { AsyncLocalStorage } from "node:async_hooks";
import { fork } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { limiter } from "./builtins.js";
import { causedBy, onItsOwn } from "./cause.js";
import { hostError } from "./saved.js";
import { localDev, mcpServer, unsupported, PROTOCOL_VERSIONS, STATELESS_VERSIONS } from "./mcp.js";

/** The most a request's body may hold, in bytes. */
export const BODY_MAX = 1024 * 1024;
const PER_USER = 4;
const USERS_KEEP = 1000;
const DEV_AT_ONCE = 2;
const DEV_MS = 60_000;
const SIGN_IN_MS = 5000;
const WORKER = fileURLToPath(new URL("./devworker.js", import.meta.url));

const isSurface = (v) => typeof v?.install === "function" && typeof v?.describe === "function";

/** The most a developer-mode process may answer with, in bytes: it cuts its report down, so this is far more than enough. */
const ANSWER_MAX = 4 * 1024 * 1024;

/**
 * What the developer-mode process gets from this one's environment: enough to run, and the variables named
 * GRAFT_DEV_*, but none of the real app's secrets.
 */
const ENV_KEPT = ["PATH", "HOME", "USERPROFILE", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL", "TZ", "SYSTEMROOT", "NODE_PATH"];
const devEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => ENV_KEPT.includes(k) || k.startsWith("GRAFT_DEV_")));

/** The developer-mode processes running now, stopped when this one exits. */
const running = new Set();
let stopsOnExit = false;

/**
 * The app's graft.dev.js in a process per call, at most DEV_AT_ONCE at a time and one for each user, stopped after
 * `ms`, when the caller hangs up (`signal`), or when this process exits.
 */
function devProcess(file, ms) {
  if (!stopsOnExit) {
    stopsOnExit = true;
    process.once("exit", () => running.forEach((child) => child.kill("SIGKILL")));
  }
  const run = (op, signal, ...args) => new Promise((done, fail) => {
    if (signal?.aborted) return fail(new Error("The caller hung up before this started, so it didn't run"));
    const child = fork(WORKER, [file], { stdio: ["ignore", "ignore", "inherit", "ipc", "pipe"], execArgv: [], env: devEnv() });
    running.add(child);
    const chunks = [];
    let size = 0;
    let settled = false;
    const stop = (act, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", hungUp);
      running.delete(child);
      child.kill("SIGKILL");
      act(value);
    };
    const hungUp = () => stop(fail, new Error("The caller hung up, so this was stopped"));
    signal?.addEventListener("abort", hungUp);
    const timer = setTimeout(() => stop(fail, new Error(`This took over ${ms / 1000} seconds on the sample data, so it was stopped. Try fewer steps at a time, and look for a loop that doesn't end`)), ms);
    child.stdio[4].on("data", (chunk) => {
      size += chunk.length;
      if (size > ANSWER_MAX) stop(fail, new Error(`The developer mode answered with over ${ANSWER_MAX / 1024 / 1024} MiB, so it was stopped. Try fewer steps at a time`));
      else chunks.push(chunk);
    });
    child.on("error", (error) => stop(fail, hostError(`the developer mode didn't start: ${error.message}`)));
    child.once("close", () => {
      let answer;
      try {
        answer = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return stop(fail, new Error("The developer mode stopped before it answered. Try it again, with less at a time"));
      }
      const { value, error, hostOnly } = answer;
      if (error === undefined) stop(done, value);
      else stop(fail, hostOnly ? hostError(error) : new Error(error));
    });
    child.send({ op, args }, () => {});
  });
  return { try: (...a) => run("try", ...a), request: (...a) => run("request", ...a), migrate: (...a) => run("migrate", ...a) };
}

/** Headers as a plain object with lowercase names, from Node's, a Fetch API Headers, or a plain object. */
export function plainHeaders(headers = {}) {
  const pairs = typeof headers.entries === "function" ? [...headers.entries()] : Object.entries(headers);
  return Object.fromEntries(pairs.filter(([, v]) => v !== undefined).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v)]));
}

const ENCODED = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;
const decoded = (value) => {
  const found = ENCODED.exec(value ?? "");
  return found ? Buffer.from(found[1], "base64").toString("utf8") : value;
};

/** What's wrong between a request's headers and its body, for MCP versions that send both, or null. */
function mismatch(headers, message) {
  const inBody = message?.params?._meta?.["io.modelcontextprotocol/protocolVersion"];
  const inHeader = headers["mcp-protocol-version"];
  const old = (v) => v === undefined || PROTOCOL_VERSIONS.includes(v);
  if (old(inBody) && old(inHeader)) return null;
  if (inBody === undefined && !STATELESS_VERSIONS.includes(inHeader)) return unsupported(message?.id ?? null, inHeader);
  const checks = [["MCP-Protocol-Version", inHeader, inBody], ["Mcp-Method", headers["mcp-method"], message?.method]];
  if (message?.method === "tools/call") checks.push(["Mcp-Name", decoded(headers["mcp-name"]), message.params?.name]);
  const wrong = checks.find(([, header, body]) => header === undefined || header !== body);
  if (!wrong) return null;
  return { jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32020, message: `Header mismatch: send ${wrong[0]} with the same value as the body${wrong[0] === "MCP-Protocol-Version" ? "'s _meta" : wrong[0] === "Mcp-Name" ? "'s params.name" : "'s method"}` } };
}

/**
 * A surface's MCP endpoint, to mount in your own web server, before anything that reads the request's body. The
 * function it returns takes what your server has:
 * - a web Request (Next.js, Hono), and returns a Response: `export const POST = endpoint(surface, { dev })`;
 * - `(request, response)` from Node's http or Express, and answers it: `app.all("/mcp", endpoint(surface, { dev }))`;
 * - `{ method, headers, body, signal? }`, and returns `{ status, headers, body }`. `body` is the request's text or
 *   bytes, or a function `(max) => Promise` of them, called only once the caller is signed in, which resolves to null
 *   when there are more than `max` bytes. `signal`, an AbortSignal, says the caller hung up: what it started on the
 *   sample data is stopped.
 *
 * @param {object} s  The real app's surface, with `authenticate`.
 * @param {{ dev: string | object, contracts?: () => object[], onRequest?: (request: object) => any }} options
 *   `dev` is the path of the app's graft.dev.js: try, migrate and request_install run there, in a process of their
 *   own, with the contracts/ next to it. A surface with devMode works too, with `contracts` for migrate, but then code
 *   nobody has approved runs in this process, and a slow feature slows your app. `onRequest` is told of each new
 *   install request, as installRequests() returns it.
 */
export function endpoint(s, { dev, contracts, onRequest, devMs = DEV_MS } = {}) {
  if (!isSurface(s)) throw new Error("endpoint() needs the app's surface: endpoint(surface, { dev: \"graft.dev.js\" })");
  if (typeof s.authenticate !== "function") {
    throw new Error(`${s.name} can't be served: it has no authenticate, so anyone could act as any user. Add authenticate: (headers) => user to surface({ ... }), which returns the signed-in user's id for a request's headers, or nothing to refuse`);
  }
  if (typeof dev !== "string" && !isSurface(dev)) {
    throw new Error(`${s.name} can't be served without its developer mode, where agents try features on sample data. Pass its graft.dev.js: { dev: "graft.dev.js" }`);
  }
  const local = typeof dev === "string" ? null : localDev(dev, contracts);
  const tools = local ? Object.fromEntries(["try", "request", "migrate"].map((op) => [op, (signal, ...a) => onItsOwn(() => local[op](...a))])) : devProcess(resolve(dev), devMs);
  const hangUps = new AsyncLocalStorage();
  const everyone = limiter(DEV_AT_ONCE);
  const people = new Map();

  const personOf = (user) => {
    let person = people.get(user);
    if (person) people.delete(user);
    else {
      const oneAtATime = limiter(1);
      const queued = (op) => (...args) => {
        const signal = hangUps.getStore();
        return oneAtATime(() => everyone(() => tools[op](signal, ...args)));
      };
      person = { active: 0, server: mcpServer(s, { user, dev: { try: queued("try"), request: queued("request"), migrate: queued("migrate") }, save: tell }) };
    }
    people.set(user, person);
    for (const [name, { active }] of people) {
      if (people.size <= USERS_KEEP) break;
      if (!active) people.delete(name);
    }
    return person;
  };

  async function tell(request) {
    try {
      await onRequest?.(request);
    } catch {}
  }

  async function signedIn(headers) {
    let timer;
    const tooSlow = new Promise((done) => (timer = setTimeout(done, SIGN_IN_MS, null)));
    try {
      return await Promise.race([Promise.resolve().then(() => s.authenticate(headers)), tooSlow]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  const answer = (status, body, extra = {}) => ({
    status,
    headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...(body && { "content-type": "application/json" }), ...extra },
    body: body ? JSON.stringify(body) : "",
  });
  const refuse = (status, message, extra) => answer(status, { jsonrpc: "2.0", id: null, error: { code: -32000, message } }, extra);

  async function respond({ method, headers: given, body, signal }) {
    if (method !== "POST") return refuse(405, "Send one JSON-RPC message in a POST. This endpoint has no streams or sessions", { allow: "POST" });
    const headers = plainHeaders(given);
    if (headers.origin !== undefined) return refuse(403, "Requests from web pages aren't served here: they carry an Origin header. Connect from an MCP client");
    const { user, scopes } = callerOf(await signedIn(headers));
    if (user === null || user === undefined || user === false || user === "") {
      return refuse(401, "Not signed in. Send the sign-in header this app gave you, like Authorization: Bearer <token>", { "www-authenticate": "Bearer" });
    }
    if (typeof user !== "string") return refuse(500, "This app's authenticate should return the user's id as a string, { user, scopes: [\"notes:read\"] } to limit what this caller's agent may use, or nothing to refuse. It returned something else, so nobody was signed in");
    if (!/^application\/json\s*(;|$)/i.test(headers["content-type"] ?? "")) return refuse(415, "Send Content-Type: application/json");
    const person = personOf(user);
    if (person.active >= PER_USER) return refuse(429, `You have ${PER_USER} requests running. Wait for one to finish`, { "retry-after": "5" });
    person.active++;
    try {
      const raw = typeof body === "function" ? await body(BODY_MAX) : body ?? "";
      if (raw !== null && typeof raw !== "string" && !ArrayBuffer.isView(raw) && !(raw instanceof ArrayBuffer)) {
        throw new Error(BODY_TAKEN);
      }
      const bytes = raw === null ? null : Buffer.from(raw);
      if (bytes === null || bytes.length > BODY_MAX) return refuse(413, `A message can hold up to ${BODY_MAX.toLocaleString("en-US")} bytes. Send less code or input`);
      let text;
      let message;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        message = JSON.parse(text);
      } catch {
        return answer(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: send one JSON-RPC message as JSON, in UTF-8" } });
      }
      const wrong = mismatch(headers, message);
      if (wrong) return answer(400, wrong);
      const response = await hangUps.run(signal, () => causedBy({ chain: [], scopes }, () => person.server.handle(text)));
      if (!response) return answer(202);
      const stateless = STATELESS_VERSIONS.includes(headers["mcp-protocol-version"]);
      const status = { [-32700]: 400, [-32600]: 400, [-32022]: 400, [-32601]: stateless ? 404 : 200 }[response.error?.code] ?? 200;
      return answer(status, response);
    } finally {
      person.active--;
    }
  }

  return mounted(respond, (message) => refuse(500, message));
}

/**
 * A handler for what the app's server has (see endpoint) around `respond(request, original)`, which takes and
 * returns plain objects. `taken` answers when the body was read before: whoever sets the app up sees what to change.
 */
export function mounted(respond, taken) {
  const answer = (request, original) =>
    respond(request, original).catch((error) => {
      if (error.message === BODY_TAKEN) return taken(BODY_TAKEN);
      throw error;
    });
  return async (request, response) => {
    if (typeof response?.writeHead === "function") return answerNode(request, response, (r) => answer(r, request));
    if (typeof request?.arrayBuffer !== "function") return respond(request, request);
    const { status, headers, body } = await answer({ method: request.method, url: request.url, headers: request.headers, signal: request.signal, body: (max) => webBody(request, max) }, request);
    return new Response(body || null, { status, headers });
  };
}

export const BODY_TAKEN = "Graft needs the request's body as it was sent, but something read it first. Mount it before what parses bodies, like express.json()";

/** Who authenticate() said is calling, and the scopes they're limited to, or null for no limit. An answer of another shape is passed on as it is, to be refused. */
function callerOf(found) {
  if (found === null || typeof found !== "object") return { user: found, scopes: null };
  const { user, scopes } = found;
  const fits = typeof user === "string" && user && Object.keys(found).every((k) => k === "user" || k === "scopes");
  if (!fits || (scopes !== undefined && !(Array.isArray(scopes) && scopes.every((s) => typeof s === "string" && s)))) return { user: found };
  return { user, scopes: scopes ? new Set(scopes) : null };
}

/** A web Request's body, or null when it's over `max` bytes. It's read to its end, so that the connection can be used again. */
async function webBody(request, max) {
  if (request.bodyUsed) throw new Error(BODY_TAKEN);
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size <= max) chunks.push(chunk);
  }
  return size > max ? null : Buffer.concat(chunks);
}

/** The body of a request to Node's server, or null as soon as it's over `max` bytes. The rest is let through unkept, so that the connection can be used again. */
function nodeBody(request, max) {
  return new Promise((done, fail) => {
    if (request.readableDidRead || request.readableEnded) return fail(new Error(BODY_TAKEN));
    if (request.destroyed) return fail(new Error("The caller hung up"));
    let chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size <= max) return void chunks.push(chunk);
      chunks = [];
      done(null);
    });
    request.once("end", () => done(Buffer.concat(chunks)));
    request.once("error", fail);
    request.once("close", () => fail(new Error("The caller hung up")));
  });
}

/** Answer a request to Node's server. Never rejects: an error here is the host's to read, on stderr. */
async function answerNode(request, response, respond) {
  const hangUp = new AbortController();
  response.once("close", () => response.writableFinished || hangUp.abort());
  const { status, headers, body } = await respond({ method: request.method, url: request.url, headers: request.headers, signal: hangUp.signal, body: (max) => nodeBody(request, max) }).catch((error) => {
    if (!hangUp.signal.aborted) console.error(`Graft: a request failed: ${error?.stack ?? error}`);
    return { status: 500, headers: {}, body: "" };
  });
  if (response.destroyed) return;
  response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
  response.end(body);
}

/**
 * Serve a surface to its users' agents over MCP, at /mcp. Put TLS in front before listening on anything but this
 * machine: sign-in headers are as good as passwords.
 *
 * @param {object} s  The real app's surface, with `authenticate`.
 * @param {{ dev: string | object, port?: number, listen?: string, onRequest?: (request: object) => any }} options
 *   As for endpoint(), with the port (default 8484; 0 for any free one) and the address (default 127.0.0.1).
 * @returns {Promise<{ url: string, port: number, close(): Promise<void> }>}
 */
export async function serve(s, { port = 8484, listen = "127.0.0.1", ...options } = {}) {
  const respond = endpoint(s, options);
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000, connectionsCheckingInterval: 1000, maxHeaderSize: 16 * 1024 }, (request, response) => {
    if (request.url.split("?")[0] === "/mcp") return respond(request, response);
    response.writeHead(404, { "content-type": "text/plain" }).end("This server answers at /mcp\n");
  });
  server.maxConnections = 256;
  await new Promise((done, fail) => {
    server.once("error", (error) => fail(new Error(error.code === "EADDRINUSE" ? `Port ${port} is in use. Pass another, like --port ${port + 1}` : `Can't listen on ${listen}:${port}: ${error.message}`)));
    server.listen(port, listen, done);
  });
  const at = server.address().port;
  return {
    url: `http://${listen.includes(":") ? `[${listen}]` : listen}:${at}/mcp`,
    port: at,
    close: () => new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}
