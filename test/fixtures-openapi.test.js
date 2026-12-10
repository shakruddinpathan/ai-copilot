// The analyzer against the spec fixtures in test-fixtures/openapi: small, big (150 endpoints), complex ($ref chains,
// allOf/oneOf, circular refs, params, upload, deprecated), Swagger 2.0, and a broken spec that must fail cleanly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { buildManifest, parseSpec, SpecError } from "../lib/copilot/discovery.js";
import { createApp } from "../server.js";
import { MODULES } from "../test-fixtures/openapi/generate-big.mjs";

const fixture = (name) => readFile(new URL(`../test-fixtures/openapi/${name}`, import.meta.url), "utf8");
async function analyze(name) {
  const text = await fixture(name);
  await parseSpec(text);
  return buildManifest("openapi", { contents: [{ file: name.endsWith(".json") ? "openapi.json" : "openapi.yaml", text }], hash: name });
}
const actionCount = (m) => Object.values(m.entities).reduce((n, e) => n + Object.keys(e.actions).length, 0);

test("small.yaml: one entity, 5 actions, fields with types, enums and required", async () => {
  const m = await analyze("small.yaml");
  assert.deepEqual(Object.keys(m.entities), ["invoice"]);
  const inv = m.entities.invoice;
  assert.deepEqual(Object.keys(inv.actions).sort(), ["create", "delete", "list", "read", "update"]);
  assert.equal(actionCount(m), 5);
  assert.deepEqual(inv.actions.list.query, ["status"]);
  assert.deepEqual(inv.fields.status.enum, ["draft", "sent", "paid", "void"]);
  assert.equal(inv.fields.amount.type, "number");
  assert.equal(inv.fields.customer.required, true);
  assert.equal(inv.fields.dueDate.type, "date");
  assert.equal(m.auth.scheme, "bearer");
});

test("big.yaml: 25 modules, 150 endpoints, all found", async () => {
  const m = await analyze("big.yaml");
  assert.equal(Object.keys(m.entities).length, 25);
  assert.equal(actionCount(m), 150);
  for (const mod of MODULES) {
    const e = Object.values(m.entities).find((x) => x.plural === mod);
    assert.ok(e, mod);
    assert.deepEqual(Object.keys(e.actions).sort(), ["archive", "create", "delete", "list", "read", "update"], mod);
    assert.equal(e.actions.archive.kind, "custom");
  }
  assert.equal(m.auth.scheme, "header");
});

test("complex.yaml: $ref chains, allOf, oneOf, circular refs, params, upload, deprecated endpoints skipped", async () => {
  const m = await analyze("complex.yaml");
  const order = m.entities.order;
  assert.ok(order, Object.keys(m.entities).join(","));
  assert.deepEqual(Object.keys(order.actions).sort(), ["attachments", "create", "delete", "list", "read", "refund", "update"]);
  // allOf through a $ref chain (OrderRef → OrderAlias → Order): own and inherited fields, required kept
  const f = order.fields;
  for (const k of ["customerId", "items", "status", "total", "shipTo", "payment", "createdBy"]) { assert.ok(f[k], `field ${k}`); assert.ok(order.actions.create.fields.includes(k), `create sends ${k}`); }
  assert.equal(f.customerId.required, true);
  assert.equal(f.items.many, true);
  assert.deepEqual([f.items.type, f.total.type, f.payment.type, f.shipTo.type], ["object", "object", "object", "object"], "arrays of objects, nested objects and oneOf unions");
  assert.deepEqual(f.status.enum, ["pending", "paid", "shipped", "cancelled"]);
  assert.equal(f.legacyCode.deprecated, true);
  // merge-patch+json bodies are read too
  assert.ok(order.actions.update.fields?.includes("customerId"));
  // query params from $ref'd parameters; header params are not offered as query
  assert.deepEqual(order.actions.list.query.sort(), ["cursor", "limit", "status"]);
  // deprecated endpoints are not offered
  assert.ok(!Object.values(m.entities).some((e) => /legacy/.test(e.plural)), "deprecated endpoints skipped");
  assert.match(m.entities.customer.fields.nameLocal.description, /नाम/, "unicode descriptions survive");
});

test("swagger2.json: Swagger 2.0 body params, definitions and security definitions", async () => {
  const m = await analyze("swagger2.json");
  const t = m.entities.ticket;
  assert.deepEqual(Object.keys(t.actions).sort(), ["close", "create", "delete", "list", "read", "update"]);
  assert.deepEqual(t.actions.list.query, ["status", "page"]);
  assert.deepEqual(t.actions.create.fields, ["subject", "priority", "requester", "tags"]);
  assert.equal(t.fields.subject.required, true);
  assert.deepEqual(t.fields.priority.enum, ["low", "normal", "high", "urgent"]);
  assert.ok(m.entities.agent.actions.list);
  assert.equal(m.auth.scheme, "header");
});

test("broken.yaml and other bad input: clean SpecError with a line number, never a crash", async () => {
  await assert.rejects(parseSpec(await fixture("broken.yaml")), (e) => e instanceof SpecError && e.status === 422 && /isn't valid YAML \(line \d+\)/.test(e.message));
  await assert.rejects(parseSpec("{ not json"), /isn't valid JSON/);
  await assert.rejects(parseSpec("title: just yaml\n"), /no "openapi" or "swagger"/);
  await assert.rejects(parseSpec('{"openapi":"3.0.0","info":{}}'), /no paths/);
  await assert.rejects(parseSpec('{"swagger":"1.2","paths":{"/a":{}}}'), /Unsupported spec version/);
});

test("broken.yaml through the setup wizard: a 422 with a clear message, nothing saved", async () => {
  const app = await createApp({ pgClient: new PGlite(), dataDir: await mkdtemp(path.join(tmpdir(), "fx-")), seedDemo: false, model: async () => ({ content: "" }) });
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  let cookie = "";
  const call = async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.equal((await call("POST", "/signup", { name: "Fx", email: "fx@example.com", password: "correct-horse-9", company: "Fx Co" })).status, 201);
    assert.equal((await call("PATCH", "/onboarding/connection", { baseUrl: "https://api.example.test", authType: "none", specText: await fixture("broken.yaml"), specName: "broken.yaml" })).status, 200);
    const r = await call("POST", "/onboarding/discover");
    assert.equal(r.status, 422);
    assert.match(r.body.error, /isn't valid YAML \(line \d+\).*uploaded file broken\.yaml/);
    assert.doesNotMatch(r.body.error, /at \w+ \(|node_modules|stack/i);
    assert.equal((await call("PATCH", "/onboarding/connection", { baseUrl: "https://api.example.test", authType: "none", specText: await fixture("small.yaml"), specName: "small.yaml" })).status, 200);
    const ok = await call("POST", "/onboarding/discover");
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.discovery.actions, 5);
  } finally { app.server.close(); }
});
