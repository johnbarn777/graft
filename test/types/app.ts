// A host app under strict settings: what must compile, and (after @ts-expect-error) what must not.
// test/types.test.js compiles it as an app that depends on graft-sdk would. It never runs.
import { z } from "zod";
import { surface, endpoint, serve, SPEC, type Store, type Surface, type SurfaceOptions, type InputOf } from "graft-sdk";

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <A, B>(..._: Same<A, B> extends true ? [] : ["the types differ"]) => {};

interface Note { id: string; title: string }
declare const db: { notesFor(user: string): Note[]; search(user: string, text: string, limit?: number): Promise<Note[]> };

export const notes = surface({
  name: "Notes",
  capabilities: {
    "notes.list": { does: "List notes.", scope: "notes:read", effect: "read", run: (_, { user }) => db.notesFor(user) },
    "notes.search": {
      does: "Search notes.",
      input: { text: "string", limit: "number?", tags: "array?", extra: "object", raw: "any" },
      run: async ({ text, limit, tags, extra, raw }, who) => {
        same<typeof text, string>();
        same<typeof limit, number | undefined>();
        same<typeof tags, unknown[] | undefined>();
        same<typeof extra, Record<string, unknown>>();
        same<typeof raw, unknown>();
        same<typeof who.user, string>();
        return db.search(who.user, text, limit);
      },
    },
    "notes.drop": {
      does: "Delete by id.",
      label: "Delete one of your notes",
      effect: "destructive",
      input: { id: "string" },
      explain: async ({ id }, { user }) => { same<typeof id, string>(); return db.notesFor(user).find((n) => n.id === id)?.title; },
      run: ({ id }) => { same<typeof id, string>(); },
    },
    "notes.method": { does: "As a method.", input: { id: "string" }, run({ id }) { return id.length; } },
    "notes.typo": {
      does: "Reads a field it didn't declare.",
      input: { id: "string" },
      // @ts-expect-error: "ID" isn't a field
      run: ({ ID }) => ID,
    },
  },
  events: { "note.saved": "The user saved a note.", "note.old": { means: "Old.", label: "Old", deprecated: "Use note.saved" } },
  before: { "notes.import": { means: "Notes are about to be imported.", changes: { notes: "array" } } },
  canGrant: async (user, scope) => user === "ana" && scope !== "ai",
  audit: (entry) => entry.ms.toFixed(),
  store: new Map<string, string>(),
  timeZone: (user) => (user === "ana" ? "Europe/Paris" : undefined),
  network: ["api.github.com"],
  secrets: { github: { domain: "api.github.com", does: "A GitHub token." } },
  devMode: async () => ({ surface: sample(), user: "ana", actions: { sync: { does: "Sync.", run: ({ days }) => days } }, show: () => ({ Notes: [] }) }),
  extensions: { user: "admin", network: ["logs.example.com"] },
  authenticate: (headers) => headers.authorization?.slice(7),
});

// HOST.md's pattern: options for the real app or the sample one, spread in last, and run still gets its types.
export const appSurface = (app: typeof db, options: Omit<Partial<SurfaceOptions>, "capabilities"> = {}): Surface => surface({
  name: "Spread",
  capabilities: {
    "a.flat": { does: "Flat.", input: { id: "string" }, run: ({ id }, { user }) => { same<typeof id, string>(); return app.search(user, id); } },
    "a.zod": { does: "zod.", input: z.object({ n: z.number().default(1) }), run: ({ n }) => { same<typeof n, number>(); } },
    // @ts-expect-error: "ID" isn't a field
    "a.typo": { does: "Typo.", input: { id: "string" }, run: ({ ID }) => ID },
  },
  ...options,
});
export const sampleSurface = appSurface(db, { timeZone: "Europe/Paris", devMode: async () => ({ surface: appSurface(db), user: "ana" }) });
export const queued = async (s: Surface) => {
  const job = JSON.stringify({ cause: s.cause() });
  same<number, Awaited<ReturnType<typeof s.causedBy<number>>>>();
  return s.causedBy(JSON.parse(job).cause, () => 1);
};

const idSchema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] } as const;

// Every kind of input in one surface: each run gets its own type.
export const mixed = surface({
  name: "Mixed",
  capabilities: {
    "x.flat": { does: "Flat.", input: { id: "string", n: "number?" }, run: ({ id, n }) => { same<typeof id, string>(); same<typeof n, number | undefined>(); } },
    "x.zod": {
      does: "zod, with a default, a transform and a date.",
      input: z.object({ text: z.string(), limit: z.number().default(5), at: z.coerce.date().optional(), size: z.string().transform((s) => s.length), tags: z.array(z.object({ name: z.string() })) }),
      run: async ({ text, limit, at, size, tags }, who) => {
        same<typeof text, string>();
        same<typeof limit, number>();
        same<typeof at, Date | undefined>();
        same<typeof size, number>();
        same<typeof tags, { name: string }[]>();
        same<typeof who.user, string>();
      },
    },
    "x.union": {
      does: "A union.",
      input: z.discriminatedUnion("type", [z.object({ type: z.literal("a"), n: z.number() }), z.object({ type: z.literal("b") })]),
      run: (input) => (input.type === "a" ? input.n : null),
    },
    "x.json": { does: "JSON Schema.", input: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false }, run: (input) => { same<typeof input, Record<string, unknown>>(); } },
    "x.const": { does: "As const.", input: idSchema, run: (input) => { same<typeof input, Record<string, unknown>>(); } },
    "x.named": { does: "A flat shape with fields named like keywords.", input: { type: "string", properties: "array" }, run: ({ type, properties }) => { same<typeof type, string>(); same<typeof properties, unknown[]>(); } },
    "x.none": { does: "No input.", run: () => 1 },
    "x.typo": {
      does: "Reads a field zod doesn't have.",
      input: z.object({ id: z.string() }),
      // @ts-expect-error: "ID" isn't a field
      run: ({ ID }) => ID,
    },
  },
});

function sample(): Surface {
  return surface({ name: "Notes" });
}

// @ts-expect-error: no name
surface({});
// @ts-expect-error: not a field type
surface({ name: "x", capabilities: { a: { does: "A.", input: { n: "int" }, run: () => 1 } } });
// @ts-expect-error: the schema isn't an object's
surface({ name: "x", capabilities: { a: { does: "A.", input: { type: "array", items: {} }, run: () => 1 } } });
// @ts-expect-error: no run
surface({ name: "x", capabilities: { a: { does: "A." } } });
// @ts-expect-error: an option that doesn't exist
surface({ name: "x", capabilites: {} });
// @ts-expect-error: not an effect
surface({ name: "x", capabilities: { a: { does: "A.", effect: "delete", run: () => 1 } } });

same<InputOf<{ a: "string" }>["a"], string>();

export const sql: Store = {
  get: async (_key) => null,
  set: async (_key, _text) => {},
  swap: async (_key, from, to) => from === null || from !== to,
};
// @ts-expect-error: swap says whether it saved
export const noAnswer: Store = { get: () => null, set: () => {}, swap: async () => {} };

export async function use(note: Note) {
  await notes.restore();
  const feature = await notes.install("", { user: "ana", grant: ["notes:read"] });
  // @ts-expect-error: who is it for?
  await notes.install("");
  // @ts-expect-error: who does it concern?
  await notes.emit("note.saved", note);
  const result = await feature.run("Show", note);
  // @ts-expect-error: a feature's answer is unknown until you check it
  result.title;
  for (const d of await notes.emit("note.saved", note, { user: "ana" })) console.log(d.ok ? d.result : d.error.length);

  const { payload, vetoed } = await notes.before("notes.import", { notes: [note] }, { user: "ana" });
  if (vetoed) return vetoed.reason;
  // @ts-expect-error: features may have written it, so check it first
  payload.notes[0];

  for (const c of notes.commands("ana")) await c.run(Object.fromEntries(Object.keys(c.input ?? {}).map((k) => [k, 1])));
  for (const a of await notes.approvals("ana")) await notes.approve(a.id, { user: "ana" });
  for (const r of await notes.installRequests("ana")) console.log(r.markdown, (await notes.approveInstall(r.id)).id);
  notes.extensions?.features("admin");

  const respond = endpoint(notes, { dev: "graft.dev.js", onRequest: (r) => r.why });
  const { status } = await respond({ method: "POST", headers: { authorization: "Bearer x", accept: ["a", "b"] }, body: "{}" });
  const server = await serve(notes, { dev: notes, port: 0 });
  await server.close();
  return `${SPEC} ${status}`;
}
