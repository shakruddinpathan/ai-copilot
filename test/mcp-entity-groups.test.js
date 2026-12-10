// A product that lists ~1000 tools without features: stage 1 groups them by the entity in their names
// (prefix and verb removed, singular / plural merged, leftovers in "Other"); "Select suggested" picks contacts,
// invoices and payments; only the chosen groups are imported, list / get / create / update first.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { groupByEntity, entityOf, verbRank } from "../lib/mcp/grouping.js";
import { nameWords } from "../lib/mcp/catalog.js";

const obj = (properties = {}, required = []) => ({ type: "object", properties, required });
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
// product_verb_entity names: 20 entities × 50 verbs + 2 leftovers = 1002 tools
const ENTITIES = ["contact", "contact_person", "invoice", "customer_payment", "vendor_payment", "item", "bill", "estimate", "expense", "recurring_invoice", "sales_order", "purchase_order", "credit_note", "journal", "project", "task", "user", "tax", "currency", "bank_account"];
const VERBS = ["list", "get", "create", "update", "delete", "mark_as_active", "mark_as_inactive", "email", "bulk_delete", "import", "export", "get_comments", "add_comment", "delete_comment", "attach_file", "get_attachment", "approve", "submit", "void", "clone", "list_templates", "update_template", "enable_portal", "get_history", "send_reminder", "refund", "convert", "print", "upload", "apply_credits", "get_settings", "update_settings", "search", "preview", "get_pdf", "share", "archive", "unarchive", "get_logs", "calculate", "validate", "export_pdf", "link", "unlink", "assign", "reopen", "cancel", "restore", "merge", "post"];
const plural = (e) => (e.endsWith("y") ? `${e.slice(0, -1)}ies` : e.endsWith("x") ? `${e}es` : `${e}s`);
const NAMES = [...ENTITIES.flatMap((e) => VERBS.map((v) => { const [verb, ...rest] = v.split("_"); return `AcmeBooks_${verb}_${["list", "search"].includes(v) ? plural(e) : e}${rest.length ? `_${rest.join("_")}` : ""}`; })), "AcmeBooks_mark_as_sent", "AcmeBooks_get_organization_settings"];
const META = [
  { name: "list_products", description: "List the products", inputSchema: obj() },
  { name: "list_tools", description: "Tools of a product", inputSchema: obj({ product_id: { type: "string" } }, ["product_id"]) },
  { name: "get_tool_schema", description: "Input schemas of tools", inputSchema: obj({ product_id: { type: "string" }, tool_names: { type: "array", items: { type: "string" } } }, ["product_id", "tool_names"]) },
  { name: "execute_tool", description: "Run a tool", inputSchema: obj({ product_id: { type: "string" }, tool_name: { type: "string" }, arguments: { type: "object" } }, ["product_id", "tool_name", "arguments"]) },
];
const calls = [];
function callMeta(n, a) {
  calls.push({ n, a });
  if (n === "list_products") return ok({ products: [{ id: "books", name: "Acme Books" }] });
  if (a.product_id !== "books") return fail("unknown product");
  if (n === "list_tools") return ok({ tools: NAMES.map((name) => ({ name, description: name.replace(/_/g, " ") })) });
  if (n === "get_tool_schema") return ok({ tools: a.tool_names.filter((x) => NAMES.includes(x)).map((name) => ({ name, description: name.replace(/_/g, " "), input_schema: obj({ id: { type: "string" } }), annotations: { readOnlyHint: /_(list|get|search)_/.test(`_${name.split("_")[1]}_`) } })) });
  return ok({ ok: true });
}

let mcpServer, mcpBase, app, base, cookie = "";
let apiCo;
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  mcpServer = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      if (req.method !== "POST") { res.writeHead(req.method === "DELETE" ? 204 : 405); return res.end(); }
      const msg = JSON.parse(b || "{}");
      if (!("id" in msg)) { res.writeHead(202); return res.end(); }
      const result = (r) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: r })); };
      if (msg.method === "initialize") return result({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "suite", version: "1.0.0" } });
      if (msg.method === "tools/list") return result({ tools: META });
      if (msg.method === "tools/call") return result(callMeta(msg.params.name, msg.params.arguments || {}));
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }));
    });
  });
  await new Promise((r) => mcpServer.listen(0, "127.0.0.1", r));
  mcpBase = `http://127.0.0.1:${mcpServer.address().port}`;
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "I am not sure." }), dataDir: await mkdtemp(path.join(tmpdir(), "mcp-entity-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
  assert.equal((await admin("POST", "/login", { email: API_EMAIL, password: API_PASSWORD })).status, 200);
});
after(() => { apiCo?.stop(); app.server.close(); mcpServer.close(); });
async function admin(method, p, body) {
  const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
  return { status: r.status, body: await r.json() };
}

test("entity of a tool name: prefix and verb removed, plural merged, joining words end it", () => {
  const drop = new Set(["acme", "books"]);
  const e = (n) => entityOf(nameWords(n), drop);
  assert.equal(e("AcmeBooks_get_contact_person"), "contact_person");
  assert.equal(e("AcmeBooks_list_contacts"), "contact");
  assert.equal(e("AcmeBooks_mark_invoice_as_sent"), "invoice");
  assert.equal(e("AcmeBooks_bulk_delete_customer_payments"), "customer_payment");
  assert.equal(e("AcmeBooks_email_sales_orders"), "sales_order");
  assert.equal(e("AcmeBooks_mark_as_sent"), "");
  // Small sub-entities join their parent; singletons go to "Other"; groups ordered list, get, create, update first
  const g = groupByEntity(["p_list_contacts", "p_get_contact", "p_create_contact", "p_get_contact_comments", "p_list_invoices", "p_update_invoice", "p_get_invoice", "p_whoami"].map((name) => ({ name })));
  assert.deepEqual(g.map((x) => [x.label, x.names.map((n) => n.name)]), [
    ["Contacts", ["p_list_contacts", "p_get_contact", "p_get_contact_comments", "p_create_contact"]],
    ["Invoices", ["p_list_invoices", "p_get_invoice", "p_update_invoice"]],
    ["Other", ["p_whoami"]],
  ]);
  assert.ok(verbRank("x_list_a") < verbRank("x_get_a") && verbRank("x_get_a") < verbRank("x_create_a") && verbRank("x_create_a") < verbRank("x_update_a") && verbRank("x_update_a") < verbRank("x_void_a"));
});

let conn;
test("1000 tools of one product, no features tool: grouped by entity; suggested = contacts, invoices, payments", async () => {
  const created = (await admin("POST", "/onboarding/mcp", { name: "Suite", serverUrl: `${mcpBase}/mcp` })).body;
  const c = (await admin("POST", `/onboarding/mcp/${created.id}/test`, {})).body;
  conn = c;
  assert.equal(c.status, "connected", c.lastError);
  assert.equal(c.featuresPending, true);
  assert.equal(c.tools.length, 0);
  const groups = Object.fromEntries(c.features.map((f) => [f.group, f.count]));
  assert.equal(c.features.reduce((n, f) => n + f.count, 0), NAMES.length, "every tool in exactly one group");
  assert.ok(c.features.every((f) => f.product === "Acme Books" && f.byEntity && f.count <= 60), JSON.stringify(groups));
  for (const g of ["Contacts", "Contact persons", "Invoices", "Customer payments", "Vendor payments", "Sales orders", "Bank accounts"]) assert.equal(groups[g], 50, `${g}: ${JSON.stringify(groups)}`);
  assert.equal(groups.Other, 2);
  assert.equal(c.features.length, 21);
  const sug = c.features.filter((f) => f.suggested).map((f) => f.group).sort();
  assert.deepEqual(sug, ["Contacts", "Customer payments", "Invoices"]);
  assert.ok(!calls.some((x) => x.n === "get_tool_schema"), "stage 1 fetches no schemas");
});

test("only the chosen groups are imported, in list / get / create / update order within a limit", async () => {
  calls.length = 0;
  const pick = ["Acme Books › Contacts", "Acme Books › Invoices"];
  const c = (await admin("POST", `/onboarding/mcp/${conn.id}/features`, { features: pick, limits: { "Acme Books › Invoices": 10 } })).body;
  const by = c.tools.reduce((m, t) => ({ ...m, [t.feature]: [...(m[t.feature] || []), t.name] }), {});
  assert.deepEqual(Object.keys(by).sort(), pick);
  assert.equal(by["Acme Books › Contacts"].length, 50);
  assert.equal(by["Acme Books › Invoices"].length, 10);
  // The 10 imported invoice tools are the first by verb: nothing left out ranks before anything imported
  const inv = NAMES.filter((n) => /_invoices?(_|$)/.test(n) && !/recurring/.test(n));
  const imported = new Set(by["Acme Books › Invoices"]), maxIn = Math.max(...[...imported].map(verbRank)), minOut = Math.min(...inv.filter((n) => !imported.has(n)).map(verbRank));
  assert.ok(maxIn <= minOut, `${[...imported]} vs rank ${minOut}`);
  for (const n of ["AcmeBooks_list_invoices", "AcmeBooks_search_invoices", "AcmeBooks_get_invoice"]) assert.ok(imported.has(n), n);
  const f = c.features.find((x) => x.key === "Acme Books › Invoices");
  assert.deepEqual([f.count, f.imported, f.cut], [50, 10, true]);
  // Schemas fetched only for the chosen names; tools run through the executor with the product id
  const asked = calls.filter((x) => x.n === "get_tool_schema").flatMap((x) => x.a.tool_names);
  assert.ok(asked.every((n) => /_contacts?(_|$)|_invoices?(_|$)/.test(n) && !/person|recurring/.test(n)), asked.filter((n) => !/_contacts?(_|$)|_invoices?(_|$)/.test(n)).join(","));
  assert.deepEqual(app.store.tenant(apiCo.tenantId).get("mcpTools", { connectionId: c.id, name: "AcmeBooks_get_contact" }).via.extra, { product_id: "books" });
  // The admin list shows tools in that order too
  const ranks = c.tools.filter((t) => t.feature === "Acme Books › Contacts").map((t) => t.rank);
  assert.ok(ranks.every((r) => Number.isInteger(r)));
  await admin("DELETE", `/onboarding/mcp/${c.id}`);
});
