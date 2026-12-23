// One lane (lanes.js): a thread that enters features' instances, one job at a time. It holds no secret, grant or user,
// and gets and gives only strings and numbers, plus the memory an instance lives in.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { Cell } from "./cell.js";

const module = workerData.module ?? (await compile());
const instantiateWasm = (imports, done) => {
  done(new WebAssembly.Instance(module, imports), module);
};

/** The engine as published, but taking a memory that threads share, so another lane can take an instance over: one bit of its import. */
async function compile() {
  const near = createRequire(createRequire(import.meta.url).resolve("quickjs-emscripten"));
  const bytes = await readFile(near.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"));
  // Import "a"."a", a memory (2) with a maximum (1), of at least 256 pages.
  const at = bytes.indexOf(Buffer.from([1, 0x61, 1, 0x61, 2, 1, 0x80, 2]));
  if (at < 0 || at > 5000) throw new Error("this isn't the quickjs-emscripten version Graft was made for: install the one in graft-sdk's package.json");
  bytes[at + 5] = 3;
  return WebAssembly.compile(bytes);
}

/** Clear a memory another feature used, all of it. Pages that are still untouched stay so. */
function clear({ buffer }) {
  const empty = new Uint8Array(65_536);
  for (let at = 0; at < buffer.byteLength; at += empty.length) {
    const page = new Uint8Array(buffer, at, empty.length);
    if (Buffer.compare(page, empty)) page.fill(0);
  }
}

const cells = new Map();
parentPort.on("message", async ({ forget, id, memory, state, wipe, job }) => {
  if (forget !== undefined) return cells.delete(forget);
  let out;
  try {
    if (wipe) clear(memory);
    if (memory) cells.set(id, await Cell.open(memory, { state, instantiateWasm }));
    out = cells.get(id).enter(job);
  } catch {
    out = { calls: [], logs: [], broken: true };
  }
  parentPort.postMessage(out);
});
parentPort.postMessage({ module });
