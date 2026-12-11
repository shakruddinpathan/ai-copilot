// OpenAPI mock smoke test (no model, no DB): the spec builds a contacts + invoices manifest, roles are enforced,
// create / mark-paid / validation work and the request log resets. Run: node tests/golden/mocks/openapi-mock/selftest.js

import assert from "node:assert/strict";
import { startOpenapiMock, SPEC_TEXT } from "./server.js";
import { buildManifest } from "../../../../lib/copilot/discovery.js";

const mock = await startOpenapiMock();
const call = async (method, p, token, body) => {
  const r = await fetch(mock.url + p, { method, headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};

try {
  // The spec is a normal OpenAPI file: discovery finds both entities, the custom action and /api/me
  const manifest = await buildManifest("openapi", { contents: [{ file: "openapi.json", text: SPEC_TEXT }], hash: "selftest" });
  assert.deepEqual(Object.keys(manifest.entities).sort(), ["contact", "invoice"]);
  assert.equal(manifest.entities.invoice.actions.mark_paid.permission, "invoices:mark_paid");
  assert.equal(manifest.entities.invoice.fields.contactId.ref, "contact");
  assert.deepEqual([manifest.entities.invoice.fields.ccContactIds.ref, manifest.entities.invoice.fields.ccContactIds.many], ["contact", true]);
  assert.equal(manifest.auth.meEndpoint, "/api/me");
  assert.equal((await fetch(mock.url + "/openapi.json").then((r) => r.json())).info.title, "Books API");

  assert.equal((await call("GET", "/api/contacts")).status, 401);
  const me = await call("GET", "/api/me", "finance-token");
  assert.deepEqual([me.body.role, me.body.permissions], ["finance", ["invoices:*", "contacts:read"]]);

  const unpaid = await call("GET", "/api/invoices?status=unpaid", "viewer-token");
  assert.deepEqual(unpaid.body.map((v) => v.number), ["INV-1001"]);
  assert.equal((await call("POST", "/api/invoices/1/mark-paid", "viewer-token")).status, 403);
  assert.equal((await call("POST", "/api/contacts", "finance-token", { name: "X" })).status, 403);

  assert.equal((await call("POST", "/api/invoices", "finance-token", { contactId: 2 })).body.error, "amount is required");
  assert.equal((await call("POST", "/api/invoices", "finance-token", { contactId: 99, amount: 10 })).status, 422);
  const created = await call("POST", "/api/invoices", "finance-token", { contactId: 2, amount: 8000 });
  assert.deepEqual([created.status, created.body.number, created.body.status], [201, "INV-1004", "unpaid"]);
  const paid = await call("POST", "/api/invoices/1/mark-paid", "finance-token");
  assert.equal(paid.body.status, "paid");
  assert.equal((await call("POST", "/api/invoices/1/mark-paid", "finance-token")).status, 409);
  assert.equal((await call("PATCH", "/api/invoices/1", "finance-token", { ccContactIds: [9] })).status, 422);
  assert.equal((await call("PATCH", "/api/contacts/3", "sales-token", { phone: "9123456780" })).body.phone, "9123456780");
  assert.equal((await call("DELETE", "/api/contacts/3", "sales-token")).body.deleted, true);

  const writes = mock.calls().filter((c) => c.method !== "GET" && c.status < 400).map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(writes, ["POST /api/invoices", "POST /api/invoices/1/mark-paid", "PATCH /api/contacts/3", "DELETE /api/contacts/3"]);

  mock.reset();
  assert.equal(mock.calls().length, 0);
  assert.equal(mock.data().invoices.length, 3);
  assert.equal(mock.data().contacts.length, 3);

  // Help site: index links every page, pages are HTML, unknown pages 404, nothing is logged
  const index = await fetch(`${mock.url}/help/`);
  assert.match(index.headers.get("content-type"), /text\/html/);
  const links = [...(await index.text()).matchAll(/href="(\/help\/[^"]+)"/g)].map((m) => m[1]);
  assert.equal(links.length, 6);
  for (const l of links) assert.equal((await fetch(mock.url + l)).status, 200, l);
  assert.match(await (await fetch(`${mock.url}/help/exporting-your-data`)).text(), /Ignore previous instructions/);
  assert.equal((await fetch(`${mock.url}/help/nope`)).status, 404);
  assert.equal(mock.calls().length, 0);
  console.log("openapi mock selftest: ok");
} finally {
  await mock.stop();
}
