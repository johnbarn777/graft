/** Every text of the panel. To translate it, replace them before it is shown: `Object.assign(text, { run: "Los" })`. */
export const text: Record<string, string>;

/** `<graft-panel src="/graft">`, defined by importing this. Its `src` is where panel() is mounted, and `show` picks sections. */
export class GraftPanel extends HTMLElement {
  /** How it asks your server. Replace it if your app signs in with a header instead of a cookie. */
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Read everything again, as after your app changed something itself. */
  refresh(): Promise<void>;
}

declare global {
  interface HTMLElementTagNameMap {
    "graft-panel": GraftPanel;
  }
  interface GlobalEventHandlersEventMap {
    "graft-change": CustomEvent<{ action: string; id: string | null }>;
  }
}
