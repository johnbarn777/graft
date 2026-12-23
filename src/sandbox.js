import { context } from "#async-context";
import * as lanes from "#lanes";
import { both } from "./cause.js";

/** How many times in a row a feature may be stopped for running over its limits before it stays stopped. */
const STOPS = 3;
/** How many calls past the limit the host still hears of. A feature that makes more is refused where it runs. */
const REFUSED = 1000;
/** How much of what a feature sends is started on before the app gets a turn: calls, and characters of input. */
const AT_ONCE = 50;
const AT_ONCE_SIZE = 256 * 1024;
/** The most answers handed to a feature in one go. */
const ANSWERS = 100;

/**
 * One feature's sealed world. Each sandbox gets its own WebAssembly instance:
 * separate memory, and it can be thrown away whole if the feature leaves work
 * half-finished. Only JSON strings cross the boundary. A run that goes over its
 * limits is stopped, instance and all, and the next run gets a fresh one.
 *
 * The instance (cell.js) runs wherever lanes.js puts it: in Node, off the app's thread. Here is everything the feature
 * must not decide: whether a call is allowed now, what caused it, and when a run is over.
 */
export class Sandbox {
  #options;
  #limits;
  /** Where the instance is, or null when there's none. What comes from another one is nobody's. */
  #box = null;
  #busy = false;
  #jobs = [];
  #queue = Promise.resolve();
  #closed = false;
  /** The run under way: { cause, command, within, promise, resolve, reject }. `within` calls a function in its caller's async context, so what the feature calls in the app finds what the app keeps there. */
  #run = null;
  #calls = 0;
  #deadline = 0;
  #timer;
  /** Fails what #ask waits for. */
  #asked;
  #shape;
  /** Times in a row it was stopped, with no run that worked in between. */
  stops = 0;

  /** `onCall(name, input, refusal, cause, command)` answers a capability call, `cause` being what led to it (cause.js) and `command` the one running, `{ command, input }`, or null. `owner`'s sandboxes share what one person's may use at once. */
  static async create(options) {
    const box = new Sandbox(options);
    await box.#open();
    box.#arm();
    box.#shape = await box.#ask({ op: "describe" });
    return box;
  }

  constructor(options) {
    this.#options = options;
    this.#limits = options.limits;
  }

  /** Start a fresh instance and load the feature in it. */
  async #open() {
    const { source, filename, capabilityNames, owner } = this.#options;
    const { memoryMB } = this.#limits;
    // This QuickJS build can't measure its own allocations (no malloc_usable_size), so its own limit never trips.
    // Capping the instance's WebAssembly memory is what holds: past it, allocation fails and the feature gets "out of memory".
    this.#box = lanes.open(memoryMB, owner);
    this.#arm();
    const { error } = await this.#ask({ op: "boot", source, filename, names: JSON.stringify(capabilityNames), memoryMB });
    if (error === undefined) return;
    this.#shut();
    throw new Error(`${filename} failed to load: ${error}`);
  }

  /** Have the instance do something that isn't a run. Resolves to what it gave, with an `error` if it had to be stopped. */
  #ask(job) {
    return new Promise((resolve, reject) => {
      this.#asked = reject;
      this.#enter({ job, resolve });
    });
  }

  /** Give the instance a job, after the ones it has: { job, begin? | resolve? }, `begin` being the run it starts, or { answer, cause, within } for one of its calls. */
  #enter(job) {
    clearTimeout(this.#timer);
    this.#jobs.push(job);
    if (!this.#busy) this.#next();
  }

  async #next() {
    const box = this.#box;
    const [first] = this.#jobs;
    if (!box || !first) return;
    // Answers that are here together go in together.
    let n = 1;
    if (first.answer) while (n < ANSWERS && this.#jobs[n]?.answer) n++;
    const jobs = this.#jobs.splice(0, n);
    if (first.begin) {
      this.#run = first.begin;
      this.#calls = 0;
      this.#arm();
    }
    const job = first.job ?? { op: "settle", answers: jobs.map((j) => j.answer), promise: this.#run?.promise };
    // What the feature does in there is this run's, whatever has started by the time it's looked at here.
    const run = this.#run;
    this.#busy = true;
    const asked = Date.now();
    let out;
    try {
      out = await lanes.enter(box, () => {
        // Waiting for others isn't its own time.
        this.#deadline += Date.now() - asked;
        const { calls } = this.#limits;
        return {
          ...job, until: this.#deadline, left: run ? calls - this.#calls : 0, told: run ? calls + REFUSED - this.#calls : REFUSED,
          refusal: run ? tooMany(calls) : NOT_RUNNING,
        };
      });
      if (box === this.#box) await this.#serve(out.calls, out.logs, run, box, jobs);
    } catch (error) {
      if (box === this.#box) this.#shut(error);
      return;
    }
    if (box !== this.#box) return;
    this.#busy = false;
    if (first.answer && out.applied < n) this.#jobs.unshift(...jobs.slice(out.applied));
    this.#finish(first, out, run);
    this.#next();
  }

  /** What a job came to: an answer, the end of the run, or of the instance. */
  #finish(first, out, run) {
    if (first.resolve) {
      if (out.broken) out.error = FULL;
      // The thread it looped on had to be ended, so nothing is left to go on with.
      if (!out.state && out.overran) out.error = OVERRAN;
      return first.resolve(out);
    }
    if (out.overran) return this.#kill(OVERRAN);
    if (out.broken || (out.done && !out.done.ok && out.done.text === "out of memory")) return this.#kill(FULL);
    if (!run) return;
    if (out.promise !== undefined) run.promise = out.promise;
    if (out.done) {
      this.#run = null;
      if (!out.done.ok) return run.reject(new Error(out.done.text));
      this.stops = 0;
      return run.resolve(out.done.text);
    }
    // It waits for the host now.
    if (!this.#jobs.length) {
      this.#timer = setTimeout(() => this.#kill(`Timed out after ${this.#limits.ms}ms, so it was stopped`), Math.max(this.#deadline - Date.now(), 0));
    }
  }

  /** Do what the feature asked for while it ran, in order. */
  async #serve(calls, logs, run, box, jobs) {
    const { onLog, onCall } = this.#options;
    for (const [level, text, at] of logs) onLog(level, text, at);
    let size = 0;
    for (const [i, [name, input, resolve, reject, reading, problem]] of calls.entries()) {
      size += input.length;
      if (i && (i % AT_ONCE === 0 || size > AT_ONCE_SIZE)) {
        size = input.length;
        await lanes.breathe();
        if (box !== this.#box) return;
      }
      let refusal = problem ?? null;
      if (!run) refusal = NOT_RUNNING;
      else if (++this.#calls > this.#limits.calls) refusal = tooMany(this.#limits.calls);
      // Work an earlier run left behind isn't this run's: what caused the call whose answer led here counts too.
      const read = reading === null ? null : jobs[reading];
      const cause = run && both(run.cause, read?.cause);
      const within = (read ?? run)?.within ?? context();
      const answer = (ok, text) => {
        // Gone if its instance was stopped meanwhile: the answer is nobody's.
        if (box === this.#box) this.#enter({ answer: [resolve, reject, ok, text], cause, within });
      };
      within(async () => {
        try {
          answer(true, await onCall(name, input, refusal, cause, run?.command ?? null));
        } catch (error) {
          answer(false, error?.message ?? String(error));
        }
      });
    }
  }

  #arm() {
    this.#deadline = Date.now() + this.#limits.ms;
  }

  describe() {
    const { text, error } = this.#shape;
    if (error !== undefined) throw new Error(error);
    return JSON.parse(text);
  }

  /** Run a command or event handler. Runs are queued: one at a time per feature. `cause` is what led to it. `check` is asked when this one's turn comes; if it throws, nothing runs. */
  invoke(kind, name, payload, cause, check) {
    const run = this.#queue.then(check).then(() => this.#invokeNow(kind, name, payload, cause));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #invokeNow(kind, name, payload, cause) {
    const json = JSON.stringify(payload === undefined ? null : payload);
    const command = kind === "command" ? { command: name, input: payload } : null;
    // Once more if the instance is stopped for what an earlier run left behind, before this one starts.
    for (;;) {
      if (!this.#box && !this.#closed) {
        if (this.stops >= STOPS) throw new Error(STAYS_STOPPED);
        try {
          await this.#open();
        } catch (error) {
          this.stops++;
          throw error;
        }
      }
      if (this.#closed) throw new Error(UNINSTALLED);
      const text = await new Promise((resolve, reject) => {
        this.#enter({ job: { op: "invoke", kind, name, json }, begin: { cause, command, within: context(), promise: 0, resolve, reject } });
      });
      if (text !== NOT_STARTED) return JSON.parse(text);
    }
  }

  /** Stop a run that went over its limits, and throw its instance away: the next run gets a fresh one. */
  #kill(reason) {
    this.stops++;
    this.#shut(new Error(`${reason}. ${this.stops < STOPS ? AGAIN : STAYS_STOPPED}`));
  }

  /** Let the instance go. Capability calls under way run to completion; their answers are dropped. */
  #shut(error) {
    clearTimeout(this.#timer);
    const run = this.#run;
    const jobs = this.#jobs;
    if (this.#box) lanes.drop(this.#box);
    this.#box = this.#run = null;
    this.#jobs = [];
    this.#busy = false;
    this.#asked?.(error);
    run?.reject(error);
    for (const { begin } of jobs) begin?.resolve(NOT_STARTED);
  }

  /** Stop the feature for good. */
  dispose() {
    if (this.#closed) return;
    this.#closed = true;
    this.#shut(new Error(UNINSTALLED));
  }
}

const NOT_STARTED = Symbol("not started");
const NOT_RUNNING = "Call capabilities only while a command or event handler is running";
const tooMany = (calls) => `Too many capability calls (limit ${calls} per run)`;
const UNINSTALLED = "This feature was uninstalled";
const AGAIN = "Its next run starts it afresh: what it saved is kept, what it held in memory is gone";
const OVERRAN = "Stopped: the feature used too much CPU time";
const FULL = "Stopped: the feature ran out of memory";
/** What a feature that keeps running over its limits is told, and the host. */
const STAYS_STOPPED = `Stopped ${STOPS} times in a row for running over its limits, so it stays stopped until the app restarts. Install a version that does less in each run, or uninstall it`;
