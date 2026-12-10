// Discovery without an OpenAPI spec: a pasted endpoint list or a Postman collection; and a served spec (the OpenAPI mock).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { endpointsToOpenApi, postmanToOpenApi, normalizePath, SpecImportError } from "../lib/copilot/spec-import.js";
import { buildManifest } from "../lib/copilot/discovery.js";
import { startOpenapiMock } from "../tests/golden/mocks/openapi-mock/server.js";

let app, base, cookie = "";
const admin = async (method, p, body) => {
  const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
  return { status: r.status, body: await r.json() };
};
const manifestOf = async (spec) => buildManifest("openapi", { contents: [{ file: "openapi.json", text: JSON.stringify(spec) }], hash: "t" });

const ENDPOINTS = `# Orders API
GET    /api/orders                  List orders
GET    /api/orders/:id              Get one order
POST   /api/orders {customerId*, total:number, status: pending|paid|refunded}   Create an order
PATCH  /api/orders/:id {status: pending|paid|refunded}
DELETE /api/orders/:id
POST   /api/orders/:id/refund       Refund an order
GET    /api/customers
POST   /api/customers {name*, email*}`;

const POSTMAN = {
  info: { _postman_id: "abc", name: "Helpdesk API", schema: "https://schema.getpostman.com/json/collection/v2.1.0/collection.json" },
  auth: { type: "bearer" },
  item: [{ name: "Tickets", item: [
    { name: "List tickets", request: { method: "GET", url: { raw: "{{baseUrl}}/v1/tickets?status=open", path: ["v1", "tickets"] } },
      response: [{ body: JSON.stringify({ data: [{ id: 7, subject: "Login broken", priority: "high", createdAt: "2026-12-01T10:00:00Z" }] }) }] },
    { name: "Create ticket", request: { method: "POST", url: "{{baseUrl}}/v1/tickets", body: { mode: "raw", raw: '{"subject": "{{subject}}", "priority": "low", "customerId": 12}' } } },
    { name: "Close ticket", request: { method: "POST", url: "https://api.helpdesk.test/v1/tickets/42/close" } },
    { name: "Update ticket", request: { method: "PATCH", url: { raw: "{{baseUrl}}/v1/tickets/:id", path: ["v1", "tickets", ":id"] }, body: { mode: "raw", raw: '{"priority": "high"}' } } },
  ] }],
};

before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "ok" }), dataDir: await mkdtemp(path.join(tmpdir(), "spec-import-")), seedDemo: false });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  await admin("POST", "/signup", { company: "Shop", email: "owner@shop.test", password: "password-1" });
});
after(() => app.server.close());

test("the OpenAPI mock's spec is served at /openapi.json and covers every route", async () => {
  const host = await startOpenapiMock();
  try {
    const r = await fetch(host.url + "/openapi.json");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /application\/json/);
    const spec = await r.json();
    assert.match(spec.openapi, /^3\./);
    const ops = Object.entries(spec.paths).flatMap(([p, o]) => Object.keys(o).filter((m) => m !== "parameters").map((m) => `${m.toUpperCase()} ${p}`));
    assert.equal(ops.length, 12);
    for (const res of ["contacts", "invoices"]) {
      for (const op of [`GET /api/${res}`, `POST /api/${res}`, `GET /api/${res}/{id}`, `PATCH /api/${res}/{id}`, `DELETE /api/${res}/{id}`]) assert.ok(ops.includes(op), op);
    }
    assert.ok(ops.includes("POST /api/invoices/{id}/mark-paid") && ops.includes("GET /api/me"));
    assert.deepEqual(spec.components.schemas.Invoice.properties.status.enum, ["unpaid", "paid", "overdue", "cancelled"]);
    const m = await manifestOf(spec);
    assert.deepEqual(Object.keys(m.entities).sort(), ["contact", "invoice"]);
    assert.equal(m.entities.invoice.actions.mark_paid.kind, "custom");
    assert.equal(m.entities.invoice.actions.mark_paid.permission, "invoices:mark_paid");
    assert.equal(m.entities.invoice.fields.contactId.ref, "contact");
    assert.equal(m.auth.meEndpoint, "/api/me");
  } finally { await host.stop(); }
});

test("endpoint list → OpenAPI → manifest", async () => {
  const m = await manifestOf(endpointsToOpenApi(ENDPOINTS));
  assert.deepEqual(Object.keys(m.entities).sort(), ["customer", "order"]);
  const o = m.entities.order;
  assert.deepEqual(Object.keys(o.actions).sort(), ["create", "delete", "list", "read", "refund", "update"]);
  assert.equal(o.actions.refund.kind, "custom");
  assert.deepEqual(o.fields.status.enum, ["pending", "paid", "refunded"]);
  assert.equal(o.fields.customerId.required, true);
  assert.equal(o.fields.total.type, "number");
  assert.throws(() => endpointsToOpenApi("list orders please"), SpecImportError);
  assert.throws(() => endpointsToOpenApi("# nothing"), /at least one endpoint/);
});

test("Postman collection → OpenAPI → manifest", async () => {
  const spec = postmanToOpenApi(POSTMAN);
  assert.deepEqual(Object.keys(spec.paths).sort(), ["/v1/tickets", "/v1/tickets/{id}", "/v1/tickets/{id}/close"]);
  const m = await manifestOf(spec);
  const t = m.entities.ticket;
  assert.deepEqual(Object.keys(t.actions).sort(), ["close", "create", "list", "update"]);
  assert.equal(t.fields.subject.type, "string");
  assert.equal(t.fields.customerId.type, "number");
  assert.equal(t.fields.createdAt.type, "date", "fields from saved example responses");
  assert.equal(m.auth.scheme, "bearer");
  assert.equal(normalizePath("{{host}}/customers/12/orders/7"), "/customers/{customerId}/orders/{id}");
  assert.throws(() => postmanToOpenApi({ info: {}, item: "x" }), /isn't a Postman collection/);
});

test("setup: no spec found → discovery uses the company's endpoint list", async () => {
  const noSpecApi = `${base}/nospec`;
  assert.equal((await admin("PATCH", "/onboarding/connection", { baseUrl: noSpecApi, authType: "none" })).status, 200);
  const none = await admin("POST", "/onboarding/discover", {});
  assert.equal(none.status, 422);
  assert.match(none.body.error, /list your main endpoints/);
  const bad = await admin("PATCH", "/onboarding/connection", { baseUrl: noSpecApi, authType: "none", endpointsText: "orders: everything" });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error, /Line 1/);
  assert.equal((await admin("PATCH", "/onboarding/connection", { baseUrl: noSpecApi, authType: "none", endpointsText: ENDPOINTS })).status, 200);
  const r = await admin("POST", "/onboarding/discover", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.discovery.source, "your list of endpoints");
  assert.equal(r.body.discovery.entities, 2);
  assert.equal((await admin("GET", "/onboarding")).body.connection.endpointsText, ENDPOINTS);
});

test("setup: an uploaded Postman collection is converted and discovered", async () => {
  const up = await admin("PATCH", "/onboarding/connection", { baseUrl: `${base}/nospec`, authType: "none", specText: JSON.stringify(POSTMAN), specName: "helpdesk.json" });
  assert.equal(up.status, 200);
  assert.equal(up.body.specName, "helpdesk (Postman collection).json");
  const r = await admin("POST", "/onboarding/discover", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(r.body.discovery.source, /Postman collection/);
  assert.deepEqual(Object.keys(r.body.manifest.entities), ["ticket"]);
});
