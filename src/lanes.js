// Where features' instances run in Node: on a few worker threads, the lanes, so no feature holds up the app's own.
//
// An instance's memory is shared between threads, and all there is to it is in there. So a lane is only a place to
// enter instances from, one at a time, and an instance nobody is inside can go on in any lane. When one takes long, the
// others that were on its lane move to another, with all they held; when one won't stop, its thread is ended, and it
// alone is lost.
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";

/** The engine's own memory: the wasm module's declared minimum, 16 MB. */
const PAGES = 256;
/** How long others wait for a busy lane before they move to another, in ms. */
const LONG_MS = 10;
/** How long past its time a job may take to stop by itself before its thread is ended: some of the engine's own loops never look at the time. */
const GRACE_MS = 1000;
/** The same for a feature that's gone. */
const GONE_MS = 50;
/** How long to leave it after a lane couldn't start, if there are others. */
const AGAIN_MS = 1000;
/** A lane that did nothing for this long is ended, except the last. */
const IDLE_MS = 10_000;
/** How many instances a lane is ready to enter at once. The others' engines are started again when their turn comes, in about 1 ms, so many features don't fill its heap. */
const READY = 500;
const MOST_LANES = Math.min(Math.max(availableParallelism(), 8), 16);
/** How many of one owner's features may be busy at once, so that one person's can't take every lane. */
const PER_OWNER = 2;

const lanes = new Set();
/** Jobs waiting for a lane, oldest first: { box, make, resolve, reject }. */
let waiting = [];
/**
 * Memories nothing uses now, by their most pages. A thread's garbage collector doesn't count shared memory, so what's
 * let go could pile up for good. Using it again bounds it to the most ever in use at once. The lane wipes it first.
 */
const spare = new Map();
let module;
let sweeping;
/** Whether a lane couldn't start just now, while others run. */
let resting = false;
let ids = 0;

/** A place for one instance, with nothing in it yet. Those of the same `owner` share PER_OWNER. */
export function open(memoryMB, owner) {
  const maximum = PAGES + Math.ceil(memoryMB * 16);
  const used = spare.get(maximum)?.pop();
  return { id: ids++, owner, maximum, memory: used ?? new WebAssembly.Memory({ initial: PAGES, maximum, shared: true }), wipe: Boolean(used), lane: null, state: null, gone: false, ending: null };
}

/** Keep the memory of an instance that's gone, once no thread can be in it. */
function release(box) {
  if (!spare.has(box.maximum)) spare.set(box.maximum, []);
  spare.get(box.maximum).push(box.memory);
  box.memory = null;
}

/**
 * Have an instance do a job (Cell.enter). `make()` gives it when its turn comes, so the wait doesn't count. Resolves
 * to what happened, or to { overran: true } or { broken: true } if its thread was lost. One job at a time per instance.
 */
export const enter = (box, make) => new Promise((resolve, reject) => {
  waiting.push({ box, make, resolve, reject });
  next();
});

/** Let an instance go. One that's busy is stopped; its job never resolves. */
export function drop(box) {
  box.gone = true;
  waiting = waiting.filter((w) => w.box !== box);
  const { lane } = box;
  if (lanes.has(lane) && lane.job?.box === box) return watch(lane, GONE_MS);
  if (lanes.has(lane)) forget(lane, box);
  if (box.ending) box.ending.then(() => release(box));
  else release(box);
}

function forget(lane, box) {
  lane.boxes.delete(box);
  lane.worker.postMessage({ forget: box.id });
}

/** Let the app do something else. */
export const breathe = () => new Promise((resolve) => setImmediate(resolve));

const idle = (lane) => lane.ready && !lane.job;
const busyOf = (owner) => {
  let n = 0;
  for (const { job } of lanes) if (job && job.box.owner === owner) n++;
  return n;
};

/** Start what can start, and a new lane if something waits for nothing but one. */
function next() {
  let stuck = false;
  for (let i = 0; i < waiting.length; ) {
    const { box } = waiting[i];
    const home = lanes.has(box.lane) ? box.lane : null;
    if (busyOf(box.owner) >= PER_OWNER) i++;
    else if (home && !home.long && home.job) i++;
    else {
      const lane = home && idle(home) ? home : [...lanes].find(idle);
      if (!lane) {
        stuck = true;
        break;
      }
      start(lane, waiting.splice(i, 1)[0], home);
    }
  }
  if (stuck && lanes.size < MOST_LANES && [...lanes].every((lane) => lane.long) && !(resting && lanes.size)) spawn();
}

function start(lane, job, home) {
  const { box } = job;
  lane.job = job;
  lane.used = Date.now();
  lane.worker.ref();
  // Another lane may write to its memory from here on, so the old one must forget it, and does before it's asked again.
  if (home && home !== lane) forget(home, box);
  const moved = home !== lane;
  box.lane = lane;
  lane.boxes.delete(box);
  lane.boxes.add(box);
  if (lane.boxes.size > READY) {
    const [oldest] = lane.boxes;
    forget(lane, oldest);
    oldest.lane = null;
  }
  const made = job.make();
  lane.worker.postMessage({ id: box.id, job: made, ...(moved && { memory: box.memory, state: box.state, wipe: box.wipe }) });
  box.wipe = false;
  lane.timer = setTimeout(() => {
    lane.long = true;
    watch(lane, Math.max(made.until - Date.now(), 0) + GRACE_MS);
    next();
  }, LONG_MS);
}

/** End a lane's thread if its job isn't done in `ms`. */
function watch(lane, ms) {
  const { job } = lane;
  clearTimeout(lane.timer);
  lane.timer = setTimeout(() => {
    // Its answer may be here already, if the app itself was busy: look at what came in first.
    setImmediate(() => lane.job === job && lose(lane, { overran: true }));
  }, ms);
}

function done(lane, out) {
  const { job } = lane;
  if (!job) return;
  clearTimeout(lane.timer);
  lane.job = null;
  lane.long = false;
  job.box.state = out.state;
  if (job.box.gone) {
    forget(lane, job.box);
    release(job.box);
  }
  lane.worker.unref();
  job.resolve(out);
  next();
}

/** A lane is over. The job in it ends as `out`; the instances that were on it go on in others. */
function lose(lane, out) {
  if (!lanes.delete(lane)) return;
  clearTimeout(lane.timer);
  const ending = lane.worker.terminate();
  if (lane.job) {
    const { box, resolve } = lane.job;
    box.ending = ending;
    if (box.gone) ending.then(() => release(box));
    resolve({ calls: [], logs: [], ...out });
    lane.job = null;
  }
  next();
}

function spawn() {
  const lane = { worker: null, boxes: new Set(), ready: false, job: null, long: false, timer: null, used: Date.now() };
  const failed = (error) => {
    lanes.delete(lane);
    if (lanes.size) {
      // What waits can still have its turn on one of the others.
      resting = true;
      setTimeout(() => {
        resting = false;
        next();
      }, AGAIN_MS).unref();
      return;
    }
    const jobs = waiting;
    waiting = [];
    for (const job of jobs) job.reject(cantStart(error));
  };
  try {
    // None of the app's own flags, environment or output: a lane needs nothing but its messages.
    lane.worker = new Worker(new URL("./worker.js", import.meta.url), { name: "graft", workerData: { module }, execArgv: [], env: {}, resourceLimits: { maxOldGenerationSizeMb: 256 } });
  } catch (error) {
    return failed(error);
  }
  lanes.add(lane);
  lane.worker.on("message", (message) => {
    if (lane.ready) return done(lane, message);
    lane.ready = true;
    module = message.module;
    lane.worker.unref();
    next();
  });
  lane.worker.on("error", (error) => (lane.ready ? lose(lane, { broken: true }) : failed(error)));
  lane.worker.on("exit", () => (lane.ready ? lose(lane, { broken: true }) : lanes.has(lane) && failed(new Error("it ended at once"))));
  sweeping ??= setInterval(sweep, IDLE_MS).unref();
}

function sweep() {
  for (const lane of lanes) if (lanes.size > 1 && idle(lane) && lane.used + IDLE_MS < Date.now()) lose(lane);
}

const cantStart = (error) => new Error(`Graft couldn't start the thread that features run on: ${error?.message ?? error}. If your app is bundled, keep graft-sdk out of the bundle: serverExternalPackages: ["graft-sdk"] in next.config, or --external:graft-sdk for esbuild. If Node runs with --permission, add --allow-worker`, { cause: error });

/** Never called. It tells tools that copy only the files a server loads, like Next.js's standalone output, that a lane loads these. */
export const traced = () => import("./worker.js");
