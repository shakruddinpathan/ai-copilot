// Flat MCP mock smoke test (no model, no DB): start, list tools, create a contact, check the log, reset.
// Run: node tests/golden/mocks/flat-mcp/selftest.js

import assert from "node:assert/strict";
import { startFlatMcp } from "./server.js";

const mock = await startFlatMcp();
const base = mock.url.replace(/\/mcp$/, "");
let id = 0;
const rpc = async (method, params) => {
  const r = await fetch(mock.url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  return r.json();
};

try {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "selftest", version: "1" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal((await rpc("server/discover", {})).error.code, -32601);
  assert.equal((await rpc("resources/list", {})).error.code, -32601);

  const tools = (await rpc("tools/list", {})).result.tools;
  assert.equal(tools.length, 10);
  assert.equal(tools.find((t) => t.name === "delete_contact").annotations.destructiveHint, true);

  const unpaid = (await rpc("tools/call", { name: "list_invoices", arguments: { customer_id: "c_sharma", status: "unpaid" } })).result;
  assert.deepEqual(unpaid.structuredContent.invoices.map((v) => v.invoice_number), ["INV-1001"]);

  const missing = (await rpc("tools/call", { name: "create_contact", arguments: { name: "Priya Shah" } })).result;
  assert.equal(missing.isError, true);

  const created = (await rpc("tools/call", { name: "create_contact", arguments: { name: "Ravi K", email: "rk@example.com" } })).result;
  assert.equal(created.structuredContent.contact.name, "Ravi K");

  const calls = await (await fetch(`${base}/__calls`)).json();
  assert.deepEqual(calls.map((c) => [c.name, c.ok]), [["list_invoices", true], ["create_contact", false], ["create_contact", true]]);

  assert.equal((await fetch(`${base}/__reset`, { method: "POST" })).status, 200);
  assert.deepEqual(await (await fetch(`${base}/__calls`)).json(), []);
  const after = (await rpc("tools/call", { name: "list_contacts", arguments: {} })).result.structuredContent;
  assert.equal(after.count, 3);

  console.log("flat-mcp selftest: ok");
} finally {
  await mock.stop();
}
