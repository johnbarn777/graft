// Developer mode for the surface's next, breaking release: graft try, graft migrate and graft mcp with
// --host graft.dev.v2.js. It reads the same contracts/ and graft-requests/ as graft.dev.js.
import { devSurface } from "./graft.dev.js";
import { NEXT } from "./surface.js";

export default devSurface(NEXT);
