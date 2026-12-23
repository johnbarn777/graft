/** async-context.js in a browser, which can't follow async work yet: there, nothing is known to have a cause. */
export class AsyncLocalStorage {
  run(store, fn) {
    return fn();
  }
  getStore() {}
}

export const context = () => (fn) => fn();
