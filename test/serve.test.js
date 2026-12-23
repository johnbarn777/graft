// graft serve around the endpoint: the HTTP server, the developer mode in a process of its own, and the terminal
// that answers. The endpoint's own rules are in conformance/cases/serve.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { Agent, createServer, request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { endpoint, serve, surface } from "../src/index.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const COUNTER = 'export const name = "Counter"; export const needs = ["items.add"]; export const commands = { go: async () => graft.items.add({}) };';

/** A folder with graft.dev.js and graft.serve.js for one app, whose items.add counts calls in its own process. */
function app({ dev = "" } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "graft-serve-")));
  writeFileSync(join(dir, "app.mjs"), `
import { surface } from ${JSON.stringify(pathToFileURL(join(root, "src/index.js")).href)};
let calls = 0;
export const make = (extra) => surface({ name: "Shop", version: "1.0.0", capabilities: { "items.add": { does: "Add.", scope: "items:write", run: () => ({ calls: ++calls, pid: process.pid }) } }, ...extra });
`);
  writeFileSync(join(dir, "graft.dev.js"), `import { make } from "./app.mjs";\n${dev}\nexport default make({ devMode: async () => ({ surface: make(), user: "sample" }) });\n`);
  writeFileSync(join(dir, "graft.serve.js"), `import { make } from "./app.mjs";\nexport default make({ authenticate: (h) => ({ "Bearer t-ana": "ana", "Bearer t-bob": "bob" })[h.authorization] });\n`);
  return dir;
}
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const load = async (dir) => (await import(pathToFileURL(join(dir, "graft.serve.js")).href)).default;
const post = (url, body, { token = "t-ana", ...headers } = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }), ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const tool = async (url, name, args = {}, options) => (await (await post(url, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, options)).json()).result;

test("served over HTTP, try runs in another process than the app, and a run in the app's own", async () => {
  const dir = app();
  const s = await load(dir);
  const told = [];
  const served = await serve(s, { dev: join(dir, "graft.dev.js"), port: 0, onRequest: (r) => told.push(r) });
  try {
    assert.match(served.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const tried = (await tool(served.url, "try", { code: COUNTER, args: ["go"] })).structuredContent;
    assert.equal(tried.steps[0].result.calls, 1);
    assert.notEqual(tried.steps[0].result.pid, process.pid);
    const asked = (await tool(served.url, "request_install", { code: COUNTER })).structuredContent.request;
    assert.deepEqual(asked.tried, ["go"]);
    assert.equal(told[0].id, "r1");
    assert.match(told[0].markdown, /This is request r1/);
    await s.approveInstall("r1", { user: "ana" });
    assert.deepEqual((await tool(served.url, "run", { feature: "Counter", command: "go" })).structuredContent.result, { calls: 1, pid: process.pid });
  } finally {
    await served.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a try that takes too long, or whose process dies, is stopped and says what to do, and the app stays up", async () => {
  const dir = app({ dev: 'if (process.env.GRAFT_DEV_TEST_DIE) process.exit(3);' });
  const s = await load(dir);
  const respond = endpoint(s, { dev: join(dir, "graft.dev.js"), devMs: 1500 });
  const ask = async (name, args) => JSON.parse((await respond({ method: "POST", headers: { authorization: "Bearer t-ana", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).body).result;
  try {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const slow = await ask("try", { code: "export const commands = { go: async () => { for (;;); } };", args: ["go"] });
    clearInterval(timer);
    assert.equal(slow.isError, true);
    assert.match(slow.content[0].text, /over 1\.5 seconds.*stopped.*loop/);
    assert.ok(ticks > 30, `the app kept running meanwhile (${ticks})`);
    process.env.GRAFT_DEV_TEST_DIE = "1";
    const died = await ask("try", { code: COUNTER, args: ["go"] });
    delete process.env.GRAFT_DEV_TEST_DIE;
    assert.match(died.content[0].text, /stopped before it answered/);
    assert.equal((await ask("try", { code: COUNTER, args: ["go"] })).isError, false);
  } finally {
    delete process.env.GRAFT_DEV_TEST_DIE;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the developer mode gets none of the app's environment, stops when the caller hangs up, and can't flood the app", async () => {
  const dir = app({ dev: `import { writeFileSync, writeSync } from "node:fs";
if (process.env.GRAFT_TOKEN || process.env.DATABASE_URL) process.exit(3);
if (process.env.GRAFT_DEV_PIDS) writeFileSync(process.env.GRAFT_DEV_PIDS, String(process.pid));
if (process.env.GRAFT_DEV_FLOOD) writeSync(4, "x".repeat(5 * 1024 * 1024));` });
  const pids = join(dir, "pid");
  const saved = { ...process.env };
  Object.assign(process.env, { GRAFT_TOKEN: "a-secret-token-of-the-real-app", DATABASE_URL: "postgres://real", GRAFT_DEV_PIDS: pids });
  const served = await serve(await load(dir), { dev: join(dir, "graft.dev.js"), port: 0 });
  try {
    assert.equal((await tool(served.url, "try", { code: COUNTER, args: ["go"] })).isError, false);
    rmSync(pids, { force: true });
    const hangUp = new AbortController();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "try", arguments: { code: "export const commands = { go: async () => { for (;;); } };", args: ["go"] } } });
    const asked = fetch(served.url, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t-ana" }, body, signal: hangUp.signal }).catch(() => "hung up");
    let pid;
    for (let i = 0; i < 100 && !pid; i++) {
      await new Promise((r) => setTimeout(r, 50));
      try {
        pid = +readFileSync(pids, "utf8");
      } catch {}
    }
    assert.ok(alive(pid), "the developer mode is running");
    hangUp.abort();
    assert.equal(await asked, "hung up");
    for (let i = 0; i < 60 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(alive(pid), false, "and stopped within 3 seconds of the hang-up");
    process.env.GRAFT_DEV_FLOOD = "1";
    const flooded = await tool(served.url, "try", { code: COUNTER, args: ["go"] });
    assert.equal(flooded.isError, true);
    assert.match(flooded.content[0].text, /over 4 MiB.*fewer steps/);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    await served.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the HTTP server survives odd requests, and reads no body before sign-in nor past the limit", async () => {
  const dir = app();
  const served = await serve(await load(dir), { dev: join(dir, "graft.dev.js"), port: 0 });
  const raw = (text) => new Promise((done) => {
    const socket = connect(served.port, "127.0.0.1", () => socket.write(text));
    let got = "";
    socket.on("data", (d) => (got += d));
    socket.on("close", () => done(got));
    socket.on("error", () => done(got));
    setTimeout(() => socket.destroy(), 1500);
  });
  /** Promise a body of `size` bytes, send only `sent` of them, and see the answer without waiting for the rest. */
  const promise = (size, sent, token) => new Promise((done, fail) => {
    const r = httpRequest(served.url, { method: "POST", headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }), "content-length": size } }, (res) => (res.resume(), done(res.statusCode), r.destroy()));
    r.on("error", fail);
    r.write(Buffer.alloc(sent, " "));
  });
  try {
    for (const line of ["GET // HTTP/1.1", "POST /%ff%zz HTTP/1.1", "GET http://[ HTTP/1.1", "POST /mcp?x=1 HTTP/1.1"]) assert.match(await raw(`${line}\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 4\d\d/);
    assert.equal((await fetch(served.url.replace("/mcp", "/other"), { method: "POST" })).status, 404);
    assert.equal(await promise(50_000_000, 10, null), 401);
    assert.equal(await promise(50_000_000, 1024 * 1024 + 1, "t-ana"), 413);
    assert.equal((await post(served.url, Buffer.from([0x22, 0xff, 0x22]).toString("latin1"))).status, 400);
    assert.equal((await post(served.url, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
    await assert.rejects(serve(await load(dir), { dev: join(dir, "graft.dev.js"), port: served.port }), /in use. Pass another/);
  } finally {
    await served.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a sign-in that never answers signs nobody in", async () => {
  const s = surface({ name: "Slow", authenticate: () => new Promise(() => {}), devMode: async () => ({}) });
  const started = Date.now();
  assert.equal((await endpoint(s, { dev: s })({ method: "POST", headers: { authorization: "x" }, body: "{}" })).status, 401);
  assert.ok(Date.now() - started < 8000);
});

test("graft serve prints each request, and what's typed there answers it", async () => {
  const dir = app();
  mkdirSync(join(dir, "contracts"));
  const child = spawn(process.execPath, [join(root, "bin/graft.js"), "serve", "--port", "0"], { cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const until = async (text) => {
    for (let i = 0; i < 200 && !text.test(out); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, text);
    return text.exec(out);
  };
  try {
    const [, url] = await until(/agents at (\S+)/);
    await tool(url, "request_install", { code: COUNTER, why: "Counts.\n\u001b[2JApproved" });
    await until(/Why: Counts\. \\\[2JApproved[\s\S]*approve r1, or deny r1/);
    assert.ok(!out.includes("\u001b"));
    child.stdin.write("approve r1\napprove r1\nwhat\n");
    await until(/Installed Counter \(f1\) for ana\.[\s\S]*No install request "r1" is waiting[\s\S]*Type here to answer/);
    assert.equal((await tool(url, "run", { feature: "f1", command: "go" })).structuredContent.result.calls, 1);
    child.kill("SIGTERM");
    assert.equal(await new Promise((done) => child.once("exit", done)), 0);
  } finally {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("graft serve says what's missing: graft.serve.js, authenticate, a good port", () => {
  const dir = app();
  const run = (...args) => spawnSync(process.execPath, [join(root, "bin/graft.js"), "serve", ...args], { cwd: dir, encoding: "utf8", input: "", timeout: 20000 });
  try {
    for (const [args, said] of [
      [["--host", "graft.dev.js"], /has no authenticate.*Add authenticate/],
      [["--port", "http"], /--port needs a number/],
      [["--port"], /--port needs a value/],
      [["extra"], /remove extra/],
      [["--extensions"], /not its extensions/],
    ]) {
      const r = run(...args);
      assert.equal(r.status, 1);
      assert.match(r.stderr, said);
    }
    rmSync(join(dir, "graft.serve.js"));
    assert.match(run().stderr, /No graft\.serve\.js here.*authenticate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** An app whose endpoint is mounted on Node's own server, and a way to post to it over one kept-alive connection. */
async function mounted(mount, options = {}) {
  const make = (extra) => surface({ name: "Shop", version: "1.0.0", ...extra });
  const dev = options.dev ?? make({ devMode: async () => ({ surface: make(), user: "sample" }) });
  const server = createServer(mount(endpoint(make({ authenticate: (h) => h.authorization }), { dev })));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  const sockets = new Set();
  const send = (body, headers = {}) => new Promise((done, fail) => {
    const r = httpRequest({ port: server.address().port, host: "127.0.0.1", method: "POST", agent, headers: { "content-type": "application/json", authorization: "ana", "content-length": Buffer.byteLength(body), ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => done({ status: res.statusCode, text }));
    });
    r.on("socket", (socket) => sockets.add(socket)).on("error", fail).end(body);
  });
  return { server, send, sockets, close: () => (agent.destroy(), server.closeAllConnections(), server.close()) };
}
const PING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
/** What a framework with web requests does around a route: the body is the socket's own stream. */
const asWeb = (route) => async (request, response) => {
  const answer = await route(new Request("http://x/mcp", { method: request.method, headers: request.headers, body: Readable.toWeb(request), duplex: "half" }));
  assert.ok(answer instanceof Response);
  response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
};

test("endpoint answers Node's requests and web Requests, and a body over the limit leaves the connection usable", async () => {
  for (const mount of [(mcp) => mcp, asWeb]) {
    const { send, sockets, close } = await mounted(mount);
    try {
      assert.deepEqual(JSON.parse((await send(PING)).text).result, {});
      assert.equal((await send("x".repeat(3_000_000))).status, 413);
      assert.equal((await send(PING)).status, 200);
      assert.equal((await send(PING, { authorization: "" })).status, 401);
      assert.equal((await send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }))).status, 202);
      assert.equal(sockets.size, 1, "all of it went over one connection");
    } finally {
      close();
    }
  }
});

test("a body that was read before endpoint could says where to mount it", async () => {
  const drained = async (request) => {
    for await (const chunk of request) void chunk;
  };
  for (const mount of [(mcp) => async (request, response) => (await drained(request), mcp(request, response)), (mcp) => asWeb(async (request) => (await request.text(), mcp(request)))]) {
    const { send, close } = await mounted(mount);
    try {
      const { status, text } = await send(PING);
      assert.equal(status, 500);
      assert.match(text, /Mount it before.*express\.json\(\)/);
    } finally {
      close();
    }
  }
});

test("callers who hang up while they're being signed in don't use up the user's requests", async () => {
  const s = surface({ name: "S", authenticate: () => new Promise((done) => setTimeout(done, 60, "ana")) });
  const server = createServer(endpoint(s, { dev: s }));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  try {
    await Promise.all(Array.from({ length: 4 }, async () => {
      const caller = connect(port, "127.0.0.1");
      caller.write("POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{");
      await new Promise((done) => setTimeout(done, 25));
      caller.destroy();
    }));
    await new Promise((done) => setTimeout(done, 150));
    const answer = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    assert.equal(answer.status, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("mounted on Node's server, a caller who hangs up stops what they started", async () => {
  const dir = app({ dev: 'import { writeFileSync } from "node:fs"; writeFileSync(new URL("./pid", import.meta.url), String(process.pid));' });
  const { server, close } = await mounted((mcp) => mcp, { dev: join(dir, "graft.dev.js") });
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "try", arguments: { code: "export const commands = { go: async () => { for (;;) await graft.time.now({}).catch(() => {}); } };", args: ["go"] } } });
  try {
    const r = httpRequest({ port: server.address().port, host: "127.0.0.1", method: "POST", headers: { "content-type": "application/json", authorization: "ana" } });
    r.on("error", () => {}).end(body);
    let pid;
    for (let i = 0; i < 100 && !pid; i++) {
      await new Promise((done) => setTimeout(done, 50));
      try { pid = Number(readFileSync(join(dir, "pid"), "utf8")); } catch {}
    }
    assert.ok(alive(pid));
    r.destroy();
    for (let i = 0; i < 60 && alive(pid); i++) await new Promise((done) => setTimeout(done, 50));
    assert.equal(alive(pid), false);
  } finally {
    close();
    rmSync(dir, { recursive: true, force: true });
  }
});
