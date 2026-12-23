// What only compiles with the DOM's or Node's types: the platform's own fetch, Request and AbortSignal.
import { surface, endpoint, panel } from "graft-sdk";
import { GraftPanel, text } from "graft-sdk/panel";

export const app = surface({ name: "x", fetch, store: localStorageStore() });
const respond = endpoint(app, { dev: app });

export const GET: (request: Request, context: { params: Promise<object> }) => Promise<Response> = respond;

export async function POST(request: Request): Promise<Response> {
  const { status, headers, body } = await respond({ method: request.method, headers: request.headers, body: await request.arrayBuffer(), signal: request.signal });
  return new Response(body || null, { status, headers });
}

const screens = panel(app, { user: async (request: Request) => request.headers.get("x-user"), log: async () => [], mcp: "/mcp" });
export const PUT: (request: Request, context: { params: Promise<object> }) => Promise<Response> = screens;
// @ts-expect-error: a panel without a sign-in would let anyone act as any user
panel(app, {});

Object.assign(text, { run: "Los" });
const shown: GraftPanel | null = document.querySelector("graft-panel");
if (shown) shown.fetch = (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization: "Bearer x" } });
document.addEventListener("graft-change", (event) => event.detail.action.toUpperCase());

function localStorageStore() {
  return { get: (k: string) => localStorage.getItem(k), set: (k: string, v: string) => localStorage.setItem(k, v), delete: (k: string) => localStorage.removeItem(k) };
}
