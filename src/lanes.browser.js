// lanes.js in a browser page or a web worker, which runs its features on its own thread.
import { Cell } from "./cell.js";

const PAGES = 256;

/** A place for one instance, with nothing in it yet. */
export const open = (memoryMB) => ({ memory: new WebAssembly.Memory({ initial: PAGES, maximum: PAGES + Math.ceil(memoryMB * 16) }), cell: null });

export async function enter(box, make) {
  box.cell ??= await Cell.open(box.memory).catch(engineFailed);
  return box.cell.enter(make());
}

export const drop = (box) => {
  box.cell = null;
};

/** Let the page do something else. */
export const breathe = () => new Promise((resolve) => setTimeout(resolve));

/** The engine didn't start. That's nearly always one of two things about the page, so name the fix. */
function engineFailed(error) {
  const why = String(error?.message ?? error);
  if (/content security policy|unsafe-eval/i.test(why)) {
    throw new Error(`Graft's sandbox runs on WebAssembly, and this page's Content-Security-Policy blocks it. Add 'wasm-unsafe-eval' to its script-src`, { cause: error });
  }
  if (/fetching of the wasm|BufferSource|magic (word|number)/i.test(why)) {
    throw new Error(`Graft's sandbox couldn't load its engine, emscripten-module.wasm. Serve that file where your bundle looks for it: copy it from node_modules/@jitl/quickjs-wasmfile-release-sync/dist to the folder your bundled JavaScript is in`, { cause: error });
  }
  throw error;
}
