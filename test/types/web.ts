// What only compiles with the DOM's or Node's types: the platform's own fetch, Request and AbortSignal.
import { surface, endpoint } from "graft-sdk";

export const app = surface({ name: "x", fetch, store: localStorageStore() });
const respond = endpoint(app, { dev: app });

export const GET: (request: Request, context: { params: Promise<object> }) => Promise<Response> = respond;

export async function POST(request: Request): Promise<Response> {
  const { status, headers, body } = await respond({ method: request.method, headers: request.headers, body: await request.arrayBuffer(), signal: request.signal });
  return new Response(body || null, { status, headers });
}

function localStorageStore() {
  return { get: (k: string) => localStorage.getItem(k), set: (k: string, v: string) => localStorage.setItem(k, v), delete: (k: string) => localStorage.removeItem(k) };
}
