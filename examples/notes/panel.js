// The notes app with a page: Ana's notes, and <graft-panel> with everything a person does with features.
//   npm run demo:panel        then open the address it prints
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { endpoint, panel } from "../../src/index.js";
import { notesSurface, sampleNotes } from "./app.js";

const read = (file) => readFile(new URL(file, import.meta.url), "utf8");
const db = sampleNotes();
const notes = notesSurface(db, {
  network: ["api.github.com"],
  secrets: { github: { domain: "api.github.com", does: "A GitHub token, to read your issues." } },
  authenticate: (headers) => ({ "Bearer anas-agent-key": "ana" })[headers.authorization],
});

// A real app looks at its session here. This one has only Ana.
const screens = panel(notes, { user: (request) => "ana", mcp: "/mcp" });
const sample = notesSurface(sampleNotes(), { network: notes.network, secrets: { github: { domain: "api.github.com", does: "A GitHub token." } } });
sample.devMode = async () => ({ surface: notesSurface(sampleNotes(), { network: notes.network, secrets: { github: { domain: "api.github.com", does: "A GitHub token." } } }), user: "ana" });
const agents = endpoint(notes, { dev: sample });

await notes.install(await read("features/todo-tagger.js"), { user: "ana", name: "TODO tagger", grant: ["notes:read", "notes:write", "ai"] });
// Ana's agent asks for one more, as it would over MCP.
await agents({
  method: "POST", headers: { authorization: "Bearer anas-agent-key", "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "request_install", arguments: { code: await read("features/clear-out.js"), why: "You asked for a quick way to delete notes you're done with." } } }),
});

const files = { "/": ["page.html", "text/html"], "/page.css": ["page.css", "text/css"], "/page.js": ["page.js", "text/javascript"] };
const server = createServer(async (request, response) => {
  // Everyone here is Ana, so another site must not get in by pointing its own name at this address (DNS rebinding).
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(request.headers.host ?? "")) return response.writeHead(403).end("Open this on localhost");
  const path = request.url.split("?")[0];
  if (path.startsWith("/graft/")) return screens(request, response);
  if (path === "/mcp") return agents(request, response);
  if (path === "/notes") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(db.get("ana")));
  if (!files[path]) return response.writeHead(404).end();
  const [file, type] = files[path];
  response.writeHead(200, { "content-type": `${type}; charset=utf-8`, "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'" });
  response.end(await read(`page/${file}`));
});
server.listen(Number(process.env.PORT ?? 8486), "127.0.0.1", () => console.log(`Notes, with its features: http://127.0.0.1:${server.address().port}\nAn agent can connect to /mcp there, with the header Authorization: Bearer anas-agent-key`));
