// panel() around its rules, which are in conformance/cases/panel.json: the servers it mounts in, what an app's own
// failures say, and the client's file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { surface, panel } from "../src/index.js";

const SOURCE = `export const name = "Hi"; export const needs = ["x.ask"];
export const commands = { hi: ({ to }) => "Hi " + to, ask: () => graft.x.ask({}), send: () => graft.net.fetch({ url: "https://api.example.com/", secret: "key" }) };
export const network = ["api.example.com"]; export const secrets = ["key"];`;

async function app(options = {}) {
  const s = surface({
    name: "Shop",
    capabilities: { "x.ask": { does: "Ask.", scope: "x", effect: "destructive", run: () => "done" } },
    network: ["api.example.com"],
    secrets: { key: { domain: "api.example.com", does: "A key." } },
    fetch: async () => new Response("ok"),
    ...options,
  });
  const f = await s.install(SOURCE, { user: "ana", name: "Hi", grant: ["x", "net:api.example.com", "secret:key"] });
  return { s, f };
}
const HEADERS = { "x-graft": "1", "content-type": "application/json", "sec-fetch-site": "same-origin" };

/** Run with console.error collected instead of printed. */
async function quietly(run) {
  const said = [];
  const real = console.error;
  console.error = (...args) => said.push(args.map(String).join(" "));
  try {
    return [await run(), said.join("\n")];
  } finally {
    console.error = real;
  }
}

test("a panel answers a web Request, Node's request and response, and a plain object, and user() gets the original", async () => {
  const { s, f } = await app();
  const seen = [];
  const respond = panel(s, { user: (request) => (seen.push(request), "ana") });
  const body = JSON.stringify({ id: f.id, command: "hi", input: { to: "you" } });

  const web = new Request("https://shop.example/graft/run", { method: "POST", headers: { "x-graft": "1", "content-type": "application/json", origin: "https://shop.example", host: "shop.example" }, body });
  const answer = await respond(web);
  assert.ok(answer instanceof Response);
  assert.equal(answer.status, 200, "a web Request's Host header is enough, with Origin");
  assert.deepEqual(await answer.json(), { value: "Hi you" });
  assert.equal(seen[0], web);

  const plain = { method: "POST", url: "/graft/run?x=1", headers: HEADERS, body };
  assert.deepEqual(JSON.parse((await respond(plain)).body), { value: "Hi you" });
  assert.equal(seen[1], plain);

  const server = createServer((request, response) => {
    if (request.headers.parsed) {
      // What express.json() leaves behind: the stream read, and request.body set.
      return void request.toArray().then((parts) => {
        request.body = JSON.parse(Buffer.concat(parts));
        respond(request, response);
      });
    }
    request.session = { user: "ana" };
    respond(request, response);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    for (const extra of [{}, { parsed: "yes" }]) {
      const got = await fetch(`http://127.0.0.1:${server.address().port}/graft/run`, { method: "POST", headers: { ...HEADERS, ...extra }, body });
      assert.deepEqual(await got.json(), { value: "Hi you" });
    }
    assert.deepEqual(seen[2].session, { user: "ana" });
  } finally {
    server.closeAllConnections();
    server.close();
  }
  await f.uninstall();
});

test("the panel's JavaScript is the file in the package, cached by its ETag", async () => {
  const { s, f } = await app();
  const respond = panel(s, { user: () => assert.fail("no sign-in is needed for it") });
  const got = await respond({ method: "GET", url: "/graft/panel.js", headers: {} });
  assert.equal(got.body, readFileSync(new URL("../src/graft-panel.js", import.meta.url), "utf8"));
  assert.equal((await respond({ method: "GET", url: "/graft/panel.js", headers: { "if-none-match": got.headers.etag } })).status, 304);
  const { GraftPanel, text } = await import("graft-sdk/panel");
  assert.equal(typeof GraftPanel, "function", "it can be imported on a server, where there is no HTMLElement");
  assert.equal(text.run, "Run");
  assert.doesNotMatch(got.body, /innerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
  await f.uninstall();
});

test("what goes wrong in the app is logged, never sent: its log, its sign-in, its secret store", async () => {
  const boom = () => { throw new Error("postgres://admin@db refused"); };
  const { s, f } = await app({ secretStore: { get: boom, set: boom } });
  const ask = (options, path, body) => quietly(() => panel(s, { user: () => "ana", ...options })({ method: body ? "POST" : "GET", url: `/graft/${path}`, headers: HEADERS, body: JSON.stringify(body ?? {}) }));
  const hidden = async (options, status, path, body) => {
    const [answer, said] = await ask(options, path, body);
    assert.equal(answer.status, status);
    assert.doesNotMatch(answer.body, /postgres/);
    return said;
  };
  assert.match(await hidden({ user: boom }, 401, "state"), /postgres/);
  assert.match(await hidden({}, 500, "state"), /postgres/);
  assert.match(await hidden({}, 500, "setSecret", { name: "key", value: "made-up-value" }), /postgres/);
  await hidden({}, 400, "run", { id: f.id, command: "send" });
  assert.match(s.auditLog.at(-1).error, /postgres/);
  assert.equal(s.auditLog.at(-1).internal, true);
  await f.uninstall();

  const other = await app();
  const [answer, said] = await quietly(() => panel(other.s, { user: () => "ana", log: boom })({ method: "GET", url: "/graft/state", headers: HEADERS }));
  assert.equal(answer.status, 500);
  assert.doesNotMatch(answer.body, /postgres/);
  assert.match(said, /postgres/);
  await other.f.uninstall();
});

test("panel() needs a surface and a sign-in", async () => {
  const { s, f } = await app();
  assert.throws(() => panel({}), /needs the app's surface/);
  assert.throws(() => panel(s), /user: \(request\) => id/);
  await f.uninstall();
});

test("an approval keeps the command that asked, unless its input is long", async () => {
  const { s, f } = await app();
  await assert.rejects(f.run("ask", { to: "x" }), /approval/);
  assert.deepEqual((await s.approvals("ana"))[0].run, { command: "ask", input: { to: "x" } });
  await s.deny((await s.approvals("ana"))[0].id);
  await f.uninstall();
  const again = await s.install(SOURCE, { user: "ana", name: "Hi", grant: ["x", "net:api.example.com", "secret:key"] });
  await assert.rejects(again.run("ask", { to: "x".repeat(10_001) }), /approval/);
  assert.equal((await s.approvals("ana"))[0].run, null);
  await again.uninstall();
});
