/** What a piece of async work was started by. Browsers get async-context.browser.js instead. */
import { AsyncResource } from "node:async_hooks";
export { AsyncLocalStorage } from "node:async_hooks";

/** Remember the async context here, the app's own included, and return a function that calls another one in it. */
export function context() {
  const here = new AsyncResource("GraftRun");
  return (fn) => here.runInAsyncScope(fn);
}
