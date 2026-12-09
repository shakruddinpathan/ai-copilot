// search_records fallback: time phrases never act as free text, and a query that matches nothing is retried once
// with the same filters only; the result carries a one-line note for the reply.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runTool } from "../lib/copilot/tools.js";

const campaign = {
  name: "campaign", plural: "campaigns", label: "campaign", idField: "id", searchFields: ["name"], relations: [],
  fields: { id: { type: "number" }, name: { type: "string" }, status: { type: "string", enum: ["active", "paused"] } },
  actions: { list: { kind: "list", method: "GET", path: "/campaigns", permission: "campaigns:read" } },
};
const ROWS = [{ id: 1, name: "Diwali Push", status: "active" }, { id: 2, name: "Monsoon Offer", status: "paused" }, { id: 3, name: "Spring Deal", status: "active" }];

function ctx() {
  const calls = [];
  return {
    calls,
    user: { authenticated: true, id: "u1", name: "Viewer", permissions: ["campaigns:read"] },
    manifest: { auth: { separator: ":" }, entities: { campaign } },
    cache: new Map(),
    http: async (method, path) => { calls.push(`${method} ${path}`); return { ok: true, status: 200, data: ROWS }; },
    audit: { log: async () => {} },
  };
}
const names = (r) => r.data.records.map((x) => x.name).sort();

test("search: time phrase is dropped from the query, filters kept, note says the range can't be applied", async () => {
  const r = await runTool("search_records", { entity: "campaign", query: "this month", filters: { status: "active" } }, ctx());
  assert.deepEqual(names(r), ["Diwali Push", "Spring Deal"]);
  assert.match(r.data.note, /can't be filtered by "this month"/);
  assert.match(r.data.note, /one line/);
});

test("search: free text with no match → retried once without the query, same filters", async () => {
  const c = ctx();
  const r = await runTool("search_records", { entity: "campaign", query: "zzz nothing", filters: { status: "active" } }, c);
  assert.deepEqual(names(r), ["Diwali Push", "Spring Deal"]);
  assert.match(r.data.note, /Nothing matched "zzz nothing"/);
  assert.equal(c.calls.length, 1); // list fetched once (cached), filtered twice
});

test("search: a matching query is used as is, no note", async () => {
  const r = await runTool("search_records", { entity: "campaign", query: "Diwali", filters: { status: "active" } }, ctx());
  assert.deepEqual(names(r), ["Diwali Push"]);
  assert.equal(r.data.note, undefined);
});

test("search: a name plus a time phrase keeps the name", async () => {
  const r = await runTool("search_records", { entity: "campaign", query: "Spring Deal last week" }, ctx());
  assert.deepEqual(names(r), ["Spring Deal"]);
  assert.match(r.data.note, /"last week"/);
});

test("search: a time phrase as a filter value is dropped too, other filters kept, with the note", async () => {
  const r = await runTool("search_records", { entity: "campaign", filters: { month: "this month", status: "active" } }, ctx());
  assert.deepEqual(names(r), ["Diwali Push", "Spring Deal"]);
  assert.match(r.data.note, /can't be filtered by "this month"/);
});

test("search: no query → filters only, no note", async () => {
  const r = await runTool("search_records", { entity: "campaign", filters: { status: "paused" } }, ctx());
  assert.deepEqual(names(r), ["Monsoon Offer"]);
  assert.equal(r.data.note, undefined);
});
