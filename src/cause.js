// What caused the work being done now: the features whose capability calls led to it, and the scopes its caller is
// limited to. A cause is { chain: ["surface:feature"], scopes: Set | null }. It follows async work, so it reaches an emit() deep
// in the app, but not a queue or another process: Surface's cause() and causedBy() carry it there.
import { AsyncLocalStorage } from "#async-context";

/** How long after a call ended its cause still holds, for work it didn't wait for. Something the call started for good (a poller, a pool) is then nobody's doing. */
export const LINGERS_MS = 10_000;

/** The cause of what a person, a timer or the app itself started. */
export const NOTHING = { chain: [], scopes: null };
const current = new AsyncLocalStorage();

/** While a host's devMode() runs: the surfaces made in it, and those used in it. See openDevMode. */
const opening = new AsyncLocalStorage();
export const watched = (watch, fn) => opening.run(watch, fn);
export const watchNow = () => opening.getStore();

/** The cause of what's being done now. */
export const causeNow = () => {
  const cause = current.getStore();
  return cause && !(cause.endedAt + LINGERS_MS < performance.now()) ? cause : NOTHING;
};

/** Do host work that `cause` led to. */
export async function causedBy(cause, fn) {
  const own = { ...cause, endedAt: undefined };
  try {
    return await current.run(own, fn);
  } finally {
    own.endedAt = performance.now();
  }
}

/** Do work that nothing going on now is the cause of, like a scheduled event. */
export const onItsOwn = (fn) => current.run(undefined, fn);

/** Two causes of one thing: both chains, and only the scopes that both allow. */
export function both(a, b) {
  if (!b || a === b) return a;
  const scopes = a.scopes && b.scopes ? new Set([...a.scopes].filter((s) => b.scopes.has(s))) : a.scopes ?? b.scopes;
  return { chain: [...new Set([...a.chain, ...b.chain])], scopes };
}
