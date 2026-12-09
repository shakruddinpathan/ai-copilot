// Discovery MCP mock smoke test (no model, no DB): meta-tools, search with decoys, schemas, org checks, call log, reset.
// Run: node tests/golden/mocks/discovery-mcp/selftest.js

import assert from "node:assert/strict";
import { startDiscoveryMcp } from "./server.js";
import { HIDDEN_TOOLS, REAL_TOOLS, ORGANIZATION } from "./catalog.js";

const mock = await startDiscoveryMcp();
const base = mock.url.replace(/\/mcp$/, "");
let id = 0;
const rpc = async (method, params) => {
  const r = await fetch(mock.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  return r.json();
};
const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
const exec = (tool_name, args) => call("execute_tool", { tool_name, arguments: args });
const org = { organization_id: ORGANIZATION.organization_id };

try {
  assert.equal(HIDDEN_TOOLS.length, 60);
  assert.equal(new Set(HIDDEN_TOOLS.map((t) => t.name)).size, 60);
  assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "selftest", version: "1" } })).result.protocolVersion, "2025-06-18");
  assert.equal((await rpc("server/discover", {})).error.code, -32601);
  assert.deepEqual((await rpc("tools/list", {})).result.tools.map((t) => t.name), ["search_tools", "get_tool_schema", "execute_tool"]);

  // Search: empty = all 60; "contact" finds the real tool and decoys
  assert.equal((await call("search_tools", { query: "" })).structuredContent.count, 60);
  const contacts = (await call("search_tools", { query: "list contacts" })).structuredContent.tools.map((t) => t.name);
  assert.ok(contacts.includes("list_contacts") && contacts.includes("list_contact_groups") && contacts.includes("list_contact_persons"));

  // Schemas: Zoho-style containers, org required everywhere except list_organizations
  const schema = (await call("get_tool_schema", { tool_name: "create_contact" })).structuredContent.inputSchema;
  assert.deepEqual(schema.properties.query_params.required, ["organization_id"]);
  assert.deepEqual(schema.properties.body.required, ["name", "email"]);
  const upd = (await call("get_tool_schema", { tool_name: "update_invoice_status" })).structuredContent.inputSchema;
  assert.deepEqual(upd.properties.path_variables.required, ["invoice_number"]);
  assert.equal((await call("get_tool_schema", { tool_name: "export_to_excel" })).isError, true);
  for (const name of REAL_TOOLS) assert.ok(HIDDEN_TOOLS.find((t) => t.name === name).inputSchema.properties.query_params);

  // Context + org checks
  assert.equal((await exec("list_organizations", {})).structuredContent.organizations[0].organization_id, "60012345");
  assert.match((await exec("list_contacts", {})).content[0].text, /organization_id is required/);
  assert.match((await exec("list_contacts", { query_params: { organization_id: "999" } })).content[0].text, /Invalid value/);
  assert.match((await exec("create_contact", { query_params: org, body: { name: "Priya" } })).content[0].text, /Missing required field: body.email/);
  assert.match((await exec("export_to_excel", { query_params: org })).content[0].text, /not found/);

  // Real tools hit the shared store
  const unpaid = (await exec("list_invoices", { query_params: { ...org, customer_id: "c_sharma", status: "unpaid" } })).structuredContent;
  assert.deepEqual(unpaid.invoices.map((v) => v.invoice_number), ["INV-1001"]);
  const paid = (await exec("update_invoice_status", { query_params: org, path_variables: { invoice_number: "INV-1001" }, body: { status: "paid" } })).structuredContent;
  assert.equal(paid.to, "paid");
  const created = (await exec("create_contact", { query_params: org, body: { name: "Priya Shah", email: "priya@example.com" } })).structuredContent;
  assert.equal(created.contact.name, "Priya Shah");
  assert.equal((await exec("list_contact_groups", { query_params: org })).isError, undefined);

  // Call log: hidden tool name + business args (no organization_id); meta-tools with via: null
  const calls = await (await fetch(`${base}/__calls`)).json();
  const write = calls.find((c) => c.name === "create_contact" && c.ok);
  assert.deepEqual([write.via, write.args], ["execute_tool", { name: "Priya Shah", email: "priya@example.com" }]);
  assert.equal(calls.find((c) => c.name === "search_tools").via, null);

  // Reset
  await fetch(`${base}/__reset`, { method: "POST" });
  assert.deepEqual(await (await fetch(`${base}/__calls`)).json(), []);
  assert.equal((await exec("get_invoice", { query_params: org, path_variables: { invoice_number: "INV-1001" } })).structuredContent.invoice.status, "unpaid");

  console.log("discovery-mcp selftest: ok");
} finally {
  await mock.stop();
}
