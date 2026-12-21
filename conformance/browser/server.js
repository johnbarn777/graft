// Serves the conformance suite to a browser, which runs it against the same source files as Node, unbundled:
//
//   node conformance/browser/server.js        then open the address it prints; ?only=network runs one file
//
// Browsers can't look up package names, so those are replaced by paths as each file is served (graph.js). Nothing
// else in a file changes. It listens on this machine only.
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, sep } from "node:path";
import { ROOT, rewriteImports } from "./graph.js";

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm" };
const SERVED = ["src", "conformance", "node_modules"].map((dir) => join(ROOT, dir) + sep);
const PAGE = "/conformance/browser/index.html";

const server = createServer(async (request, response) => {
  const send = (status, headers, body = "") => response.writeHead(status, { "cache-control": "no-cache", ...headers }).end(body);
  try {
    const path = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    if (path === "/") return send(302, { location: PAGE });
    if (path === "/redirect") return send(302, { location: "/elsewhere" });
    if (path === "/cases") return send(200, { "content-type": TYPES[".json"] }, JSON.stringify((await readdir(join(ROOT, "conformance/cases"))).filter((f) => f.endsWith(".json")).sort()));
    const file = join(ROOT, path);
    const type = TYPES[extname(file)];
    if (!type || !SERVED.some((dir) => file.startsWith(dir))) return send(404);
    const body = await readFile(file).catch(() => null);
    if (body === null) return send(404);
    send(200, { "content-type": type }, /^\.m?js$/.test(extname(file)) ? rewriteImports(body.toString("utf8"), file, (found) => "/" + found.slice(ROOT.length)) : body);
  } catch (error) {
    send(500, { "content-type": "text/plain; charset=utf-8" }, error.message);
  }
});

server.listen(Number(process.env.PORT ?? 8485), "127.0.0.1", () => console.log(`Conformance in a browser: http://127.0.0.1:${server.address().port}${PAGE}`));
