// graft mcp's transport: the MCP server in mcp.js over this process's stdin and stdout.
import { createInterface } from "node:readline";
import { mcpServer } from "./mcp.js";

/** Serve over stdio: one JSON-RPC message per line in, one per line out, answered in order. */
export function serveStdio(host, { save, contracts, requests, input = process.stdin, output = process.stdout }) {
  const server = mcpServer(host, { save, contracts, requests });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let queue = Promise.resolve();
  lines.on("line", (line) => {
    if (!line.trim()) return;
    queue = queue.then(async () => {
      const response = await server.handle(line);
      if (response) output.write(JSON.stringify(response) + "\n");
    });
  });
  return new Promise((resolve) => lines.on("close", () => queue.then(resolve)));
}
