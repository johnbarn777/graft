// Capabilities whose input is a schema the host already has: zod's own, through Standard Schema. What Graft's own
// JSON Schema validator accepts and refuses is in conformance/cases/schemas.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import * as mini from "zod/mini";
import { surface } from "../src/index.js";

const open = (input, { run = (v) => v, ...extra } = {}) => surface({ name: "T", capabilities: { "x.do": { does: "Does.", scope: "x", input, run, ...extra } } });
const SOURCE = `export const needs = ["x.do"]; export const commands = { go: (i) => graft.x.do(i) };`;
const install = (s) => s.install(SOURCE, { user: "u", grant: ["x"] });
const jsonOf = (s) => s.contract.capabilities[0].input;
const cellOf = (s) => /\| `graft\.x\.do` \| Does\. \| (.*) \| `x` \|/.exec(s.describe())[1];

test("zod: run gets the output, with defaults and transforms, and the contract says what the input is", async () => {
  let got;
  const s = open(z.object({
    text: z.string().min(1).describe("Words | to\nfind."), limit: z.number().int().max(100).default(20), size: z.string().transform((t) => t.length).optional(), tags: z.array(z.object({ name: z.string() })),
  }), { run: (v) => ((got = v), null) });
  const f = await install(s);
  await f.run("go", { text: "a", size: "four", tags: [{ name: "b", more: 1 }] });
  assert.deepEqual(got, { text: "a", limit: 20, size: 4, tags: [{ name: "b" }] });
  assert.deepEqual(jsonOf(s).required, ["text", "tags"]);
  assert.equal(jsonOf(s).$schema, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(s.contract)), s.contract);
  assert.equal(cellOf(s), "`{ text: string, limit?: integer, size?: string, tags: { name: string }[] }`; `text`: Words \\| to find (at least 1 character); `limit`: at most 100, default `20`");

  await assert.rejects(f.run("go", { text: "a", tags: [{ name: 1 }] }), /^Error: x\.do: "tags\[0\]\.name": Invalid input: expected string, received number$/);
  await assert.rejects(f.run("go", { text: "a", tags: [{}, {}, {}, {}] }), /tags\[2\]\.name.*; and more$/);
  await assert.rejects(f.run("go", { text: "a", tags: [], limt: 1 }), /unknown field "limt"; expected text, limit, size, tags$/);
});

test("zod: refinements run, async ones too, and a schema that throws is an internal error", async () => {
  const s = open(z.object({ a: z.string().optional(), b: z.string().optional() })
    .refine((v) => v.a || v.b, { message: "Give a or b" })
    .refine(async (v) => v.a !== "taken", { message: "Already used", path: ["a"] })
    .refine((v) => {
      if (v.a === "boom") throw new Error("secret: db is down");
      return true;
    }));
  const f = await install(s);
  assert.deepEqual(await f.run("go", { a: "x" }), { a: "x" });
  await assert.rejects(f.run("go", {}), /^Error: x\.do: Give a or b$/);
  await assert.rejects(f.run("go", { a: "taken" }), /"a": Already used/);
  await assert.rejects(f.run("go", { a: "boom" }), (e) => /internal error in "x\.do"/.test(e.message) && !e.message.includes("secret"));
  assert.match(s.auditLog.at(-1).error, /secret: db is down/);
  await assert.rejects(s._callAs("u", "x.do", { a: "boom" }), (e) => /internal error/.test(e.message) && !e.message.includes("secret"));
});

test("zod: an approval shows and matches the input as it was sent", async () => {
  let got;
  const s = open(z.object({ n: z.coerce.number(), at: z.coerce.date().default(() => new Date()) }), { effect: "destructive", run: ({ n }) => (got = n) });
  const f = await install(s);
  await assert.rejects(f.run("go", { n: "5" }), /waiting for approval/);
  const [waiting] = await s.approvals("u");
  assert.deepEqual(waiting.input, { n: "5" });
  await s.approve(waiting.id);
  assert.equal(await f.run("go", { n: "5" }), 5);
  assert.equal(got, 5);
});

test("zod: dates that can come as JSON open as they are", async () => {
  const s = open(z.object({
    due: z.coerce.date(), either: z.union([z.string(), z.date()]).optional(), cleared: z.date().nullish(), made: z.preprocess((v) => new Date(v), z.date()), safe: z.date().catch(new Date(0)),
    big: z.coerce.bigint().optional(), stamp: z.coerce.date().optional().meta({ description: "When." }),
  }), { run: (v) => Object.entries(v).map(([k, x]) => `${k} ${x instanceof Date ? x.toISOString() : typeof x}`) });
  assert.equal(cellOf(s), "`{ due: string, either?: string, cleared?: null, made: any, safe: any, big?: integer \\| string, stamp?: string }`; `due`: format date-time; `safe`: default `\"1970-01-01T00:00:00.000Z\"`; `stamp`: When (format date-time)");
  const f = await install(s);
  assert.deepEqual(await f.run("go", { due: "2026-01-02", either: "x", made: "2026-01-03", safe: 5, big: "12" }),
    ["due 2026-01-02T00:00:00.000Z", "either string", "made 2026-01-03T00:00:00.000Z", "safe 1970-01-01T00:00:00.000Z", "big bigint"]);
  await assert.rejects(f.run("go", { due: "soon", made: "2026-01-03", safe: 5 }), /"due"/);
});

test("zod: a field no JSON value fits is refused when the surface is made, naming it and the fix", () => {
  for (const [input, field, fix] of [
    [z.object({ at: z.date() }), "at", "z.coerce.date()"],
    [z.object({ page: z.object({ at: z.date().optional() }).nullish() }), "page.at", "z.coerce.date()"],
    [z.object({ all: z.array(z.date()) }), "all[]", "z.coerce.date()"],
    [z.discriminatedUnion("t", [z.object({ t: z.literal("a") }), z.object({ t: z.literal("b"), at: z.date() })]), "at", "z.coerce.date()"],
    [z.object({ m: z.map(z.string(), z.string()) }), "m", "z.record()"],
    [z.object({ n: z.bigint() }), "n", "z.coerce.bigint()"],
  ]) assert.throws(() => open(input), (e) => e.message.startsWith('Capability "x.do"') && e.message.includes(`fits "${field}"`) && e.message.includes(fix), field);
});

test("zod: a union of objects, one joined to an object, and one that contains itself can be the whole input", async () => {
  const kinds = z.discriminatedUnion("type", [z.object({ type: z.literal("link"), url: z.string() }), z.object({ type: z.literal("text"), text: z.string() })]);
  const union = open(kinds);
  assert.equal(cellOf(union), '`{ type: "link", url: string } \\| { type: "text", text: string }`');
  const both = open(z.object({ title: z.string().optional() }).and(kinds));
  const f = await install(both);
  assert.deepEqual(await f.run("go", { title: "t", type: "link", url: "u" }), { title: "t", type: "link", url: "u" });
  await assert.rejects(f.run("go", { type: "link" }), /"url"/);
  await assert.rejects(f.run("go", { type: "link", url: "u", titel: "t" }), /unknown field "titel"/);
  const Tree = z.object({ name: z.string(), get kids() { return z.array(Tree).optional(); } });
  assert.equal(cellOf(open(Tree)), "`{ name: string, kids?: Input[] }`; `Input` is this whole input");
  assert.throws(() => open(z.string()), /should be an object/);
});

test("zod: a loose object takes other fields, and a strict one says so itself", async () => {
  const f = await install(open(z.looseObject({ a: z.string() })));
  assert.deepEqual(await f.run("go", { a: "x", b: 1 }), { a: "x", b: 1 });
  const g = await install(open(z.strictObject({ a: z.string() })));
  await assert.rejects(g.run("go", { a: "x", b: 1 }), /unknown field "b"; expected a$/);
});

test("a schema that can't give its JSON Schema is refused, naming the line that works, and that line works", async () => {
  const older = mini.object({ a: mini.string() });
  assert.throws(() => open(older), /4\.2.*z\.toJSONSchema\(schema, \{ io: "input" \}\)/);
  const f = await install(open(JSON.parse(JSON.stringify(mini.toJSONSchema(older, { io: "input" })))));
  await assert.rejects(f.run("go", { a: 1 }), /"a" should be a string/);
  const other = { "~standard": { version: 1, vendor: "other", validate: (value) => ({ value }) } };
  assert.throws(() => open(other), /other schema.*Pass its JSON Schema/);
  const s = open({ "~standard": { ...other["~standard"], jsonSchema: { input: () => ({ type: "object", properties: { a: {} } }) } } });
  assert.equal(cellOf(s), "`{ a?: any }`");
});

test("a schema can't change the input the approval was for", async () => {
  const meddling = { "~standard": { version: 1, vendor: "x", validate: (value) => ((value.n = 9), { value }), jsonSchema: { input: () => ({ type: "object", properties: { n: {} } }) } } };
  const s = open(meddling, { effect: "destructive" });
  await assert.rejects((await install(s)).run("go", { n: 1 }), /waiting for approval/);
  assert.deepEqual((await s.approvals("u"))[0].input, { n: 1 });
});
