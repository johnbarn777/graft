// The package's entry in a browser page or a web worker (package.json's "browser" condition): the same core as
// index.js. Serving agents over HTTP takes Node, so serve, endpoint and panel are here only to say so.
export { surface, SPEC } from "./surface.js";

const needsNode = (name) => () => {
  throw new Error(`${name}() needs Node: a browser can't take HTTP requests. Call it in your app's server, where graft-sdk loads its Node entry. In the browser, use surface()`);
};
export const serve = needsNode("serve");
export const endpoint = needsNode("endpoint");
export const panel = needsNode("panel");
