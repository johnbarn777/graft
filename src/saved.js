// Reading and changing what's in the host's store, safely when several processes share it.

/** How many times in a row a change may lose to another process before it gives up. */
const TRIES = 100;

/** An error about the host's own store or files, which agents are never shown. */
export const hostError = (message, cause) => Object.assign(new Error(message, cause && { cause }), { hostOnly: true });

/** Run functions with the same key one at a time, in order. */
export function oneAtATime() {
  const tails = new Map();
  return (key, fn) => {
    const run = (tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => {}).then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    tails.set(key, tail);
    return run;
  };
}

/**
 * The host's store, with `update` for every read-then-write. With `swap(key, from, to)` a change that another
 * process beat is made again on what's saved now; without it, only one process may use the store.
 */
export function savedIn(store) {
  const inOrder = oneAtATime();
  const swaps = typeof store.swap === "function";

  /** What goes wrong in the store (a path, a database error) is for the host to read, not for a feature or an agent. */
  const ask = async (op, ...args) => {
    try {
      return await store[op](...args);
    } catch (error) {
      throw hostError(error?.message ?? String(error), error);
    }
  };

  const get = async (key) => (await ask("get", key)) ?? null;

  return {
    get,

    async remove(key) {
      if (typeof store.delete === "function") await ask("delete", key);
      else if (await get(key)) await ask("set", key, ""); // Read as nothing everywhere
    },

    /**
     * Give `change` the saved text (null: none) and save what it returns; undefined changes nothing.
     * It may be called again if another process saved first, so it must not keep anything from an earlier call.
     */
    update: (key, change) =>
      inOrder(key, async () => {
        for (let tries = 1; tries <= TRIES; tries++) {
          const from = await get(key);
          const to = change(from);
          if (to === undefined || to === from) return;
          if (!swaps) return void (await ask("set", key, to));
          const swapped = await ask("swap", key, from, to);
          if (swapped === true) return;
          if (swapped !== false) throw hostError(`store.swap(key, from, to) should return true if it saved, or false if the saved text wasn't "from" any more; it returned ${String(swapped)}`);
          await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(tries, 20)));
        }
        throw hostError(`store.swap refused to save ${key} ${TRIES} times in a row. Check that it compares the saved text with "from" exactly, and takes null as "nothing is saved"`);
      }),
  };
}
