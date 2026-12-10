// Large discovery servers: stage 1 lists products / features with tool counts only (no schemas, nothing imported,
// a suggested starter set); stage 2 imports only the features the admin picks, at most 150 tools per feature
// ("120 of 140 imported" → import the rest); bulk actions per tool group. Real HTTP mock MCP server + the real app.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { crawl } from "../lib/mcp/crawler.js";
import { classifyTools } from "../lib/mcp/classify.js";

const obj = (properties = {}, required = []) => ({ type: "object", properties, required });
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
// product → feature → n tools (half reads, half writes)
const SIZES = { crm: { contacts: 42, deals: 30 }, books: { invoices: 160, payments: 10 } };
const LABEL = { crm: "CRM", books: "Books", contacts: "Contacts", deals: "Deals", invoices: "Invoices", payments: "Payments" };
const toolsOf = (p, f) => Array.from({ length: SIZES[p]?.[f] || 0 }, (_, i) => ({
  name: `${p}_${i % 2 ? "update" : "list"}_${f}_${i}`, description: `${i % 2 ? "Update" : "List"} ${f} (${i})`,
  input_schema: obj({ id: { type: "string" } }), annotations: i % 2 ? { readOnlyHint: false } : { readOnlyHint: true },
}));
const META = [
  { name: "list_products", description: "List the products", inputSchema: obj() },
  { name: "get_features", description: "Features of a product", inputSchema: obj({ product_id: { type: "string" } }, ["product_id"]) },
  { name: "list_tools", description: "Tools of a feature", inputSchema: obj({ product_id: { type: "string" }, feature_id: { type: "string" } }, ["product_id", "feature_id"]) },
  { name: "get_tool_schema", description: "Input schemas of tools", inputSchema: obj({ product_id: { type: "string" }, tool_names: { type: "array", items: { type: "string" } } }, ["product_id", "tool_names"]) },
  { name: "execute_tool", description: "Run a tool", inputSchema: obj({ product_id: { type: "string" }, tool_name: { type: "string" }, arguments: { type: "object" } }, ["product_id", "tool_name", "arguments"]) },
];
const calls = [];
function callMeta(n, a) {
  calls.push({ n, a });
  if (n === "list_products") return ok({ products: Object.keys(SIZES).map((id) => ({ id, name: LABEL[id] })) });
  if (n === "get_features") return SIZES[a.product_id] ? ok({ features: Object.keys(SIZES[a.product_id]).map((id) => ({ id, name: LABEL[id] })) }) : fail("unknown product");
  if (n === "list_tools") return ok({ tools: toolsOf(a.product_id, a.feature_id).map((t) => ({ name: t.name, description: t.description })) });
  if (n === "get_tool_schema") return ok({ tools: Object.keys(SIZES[a.product_id] || {}).flatMap((f) => toolsOf(a.product_id, f)).filter((t) => a.tool_names.includes(t.name)) });
  if (n === "execute_tool") return ok({ ok: true });
  return fail("unknown tool");
}

let mcpServer, mcpBase, app, base, cookie = "";
let apiCo;
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  mcpServer = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      if (req.method === "DELETE") { res.writeHead(204); return res.end(); }
      if (req.method !== "POST") { res.writeHead(405); return res.end(); }
      const msg = JSON.parse(b || "{}");
      if (!("id" in msg)) { res.writeHead(202); return res.end(); }
      const json = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      const result = (r) => json({ jsonrpc: "2.0", id: msg.id, result: r });
      if (msg.method === "initialize") return result({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "big", version: "1.0.0" } });
      if (msg.method === "tools/list") return result({ tools: META });
      if (msg.method === "tools/call") return result(callMeta(msg.params.name, msg.params.arguments || {}));
      return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
    });
  });
  await new Promise((r) => mcpServer.listen(0, "127.0.0.1", r));
  mcpBase = `http://127.0.0.1:${mcpServer.address().port}`;
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "I am not sure." }), dataDir: await mkdtemp(path.join(tmpdir(), "mcp-large-")) });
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
const byFeature = (c) => c.tools.reduce((m, t) => ({ ...m, [t.feature]: (m[t.feature] || 0) + 1 }), {});

test("crawler stage 1 only counts: products › features with tool counts, no schemas fetched", async () => {
  calls.length = 0;
  const r = await crawl({ tools: META, roles: classifyTools(META).roles, callTool: async (n, a) => callMeta(n, a), stage: "catalog" });
  assert.equal(r.tools.length, 0);
  assert.deepEqual(Object.fromEntries(r.catalog.features.map((f) => [f.key, f.count])), { "CRM › Contacts": 42, "CRM › Deals": 30, "Books › Invoices": 160, "Books › Payments": 10 });
  assert.ok(!calls.some((x) => x.n === "get_tool_schema"), "no schemas in stage 1");
  assert.ok(r.catalog.features.every((f) => f.frames.length && f.names?.length === f.count), "frames + names kept for stage 2");
});

let conn;
test("large server: the sync stops after stage 1 and waits for the admin's choice (starter set suggested)", async () => {
  calls.length = 0;
  const created = (await admin("POST", "/onboarding/mcp", { name: "Big suite", serverUrl: `${mcpBase}/mcp` })).body;
  const c = (await admin("POST", `/onboarding/mcp/${created.id}/test`, {})).body;
  conn = c;
  assert.equal(c.status, "connected", c.lastError);
  assert.equal(c.style, "discovery");
  assert.equal(c.featuresPending, true);
  assert.equal(c.tools.length, 0, "nothing imported yet");
  assert.deepEqual(c.features.map((f) => [f.key, f.count]), [["CRM › Contacts", 42], ["CRM › Deals", 30], ["Books › Invoices", 160], ["Books › Payments", 10]]);
  const sug = c.features.filter((f) => f.suggested).map((f) => f.key);
  for (const k of ["CRM › Contacts", "Books › Invoices", "Books › Payments"]) assert.ok(sug.includes(k), `${k} suggested: ${sug}`);
  assert.ok(!calls.some((x) => x.n === "get_tool_schema"));
  // Unknown features are refused
  assert.equal((await admin("POST", `/onboarding/mcp/${c.id}/features`, { features: ["Nope › Nothing"] })).status, 422);
});

test("setup wizard: a server waiting for the feature choice can't be skipped silently", async () => {
  const r = await admin("POST", "/onboarding/mcp/done", {});
  assert.equal(r.status, 422);
  assert.match(r.body.error, /Big suite is connected, but nothing is imported yet.*starter set/);
});

test("stage 2: only the chosen features are imported, 150 per feature, then 'import the rest'", async () => {
  calls.length = 0;
  const c = (await admin("POST", `/onboarding/mcp/${conn.id}/features`, { features: ["CRM › Contacts", "Books › Invoices"] })).body;
  assert.equal(c.featuresPending, false);
  assert.deepEqual(byFeature(c), { "CRM › Contacts": 42, "Books › Invoices": 150 });
  assert.equal((await admin("POST", "/onboarding/mcp/done", {})).status, 200, "after the import the step can be finished");
  // Stage 1 lists each feature once (fresh counts); stage 2 reuses those names, and fetches schemas only for tools
  // of the chosen features
  const listed = calls.filter((x) => x.n === "list_tools").map((x) => x.a.feature_id).sort();
  assert.deepEqual(listed, ["contacts", "deals", "invoices", "payments"]);
  const schemaFor = calls.filter((x) => x.n === "get_tool_schema").flatMap((x) => x.a.tool_names);
  assert.ok(schemaFor.length && schemaFor.every((n) => /_(contacts|invoices)_/.test(n)), "schemas only for chosen features");
  const inv = c.features.find((f) => f.key === "Books › Invoices");
  assert.deepEqual([inv.count, inv.imported, inv.cut, inv.selected], [160, 150, true, true]);
  assert.equal(c.features.find((f) => f.key === "CRM › Deals").selected, false);
  assert.deepEqual(c.summary, { tools: 192, features: 2, approved: c.tools.filter((t) => t.enabled).length });
  // Discovered tools run through the executor with their product id
  const t = app.store.tenant(apiCo.tenantId).get("mcpTools", { connectionId: c.id, name: "books_list_invoices_0" });
  assert.deepEqual(t.via.extra, { product_id: "books" });
  // Import the rest of Invoices
  const all = (await admin("POST", `/onboarding/mcp/${conn.id}/features`, { features: ["CRM › Contacts", "Books › Invoices"], limits: { "Books › Invoices": 160 } })).body;
  assert.deepEqual(byFeature(all), { "CRM › Contacts": 42, "Books › Invoices": 160 });
  assert.equal(all.features.find((f) => f.key === "Books › Invoices").cut, false);
  conn = all;
});

test("bulk actions per group: turn off all, approve all Read (writes and flagged tools stay off)", async () => {
  const g = "CRM › Contacts", db = app.store.tenant(apiCo.tenantId);
  // One flagged read tool in the group
  const flagged = db.get("mcpTools", { connectionId: conn.id, name: "crm_list_contacts_0" });
  db.update("mcpTools", { id: flagged.id }, { suspicious: true, enabled: false });
  await app.store.flush();
  const off = (await admin("POST", `/onboarding/mcp/${conn.id}/tools/bulk`, { group: g, action: "turn_off" })).body;
  const inGroup = (c) => c.tools.filter((t) => t.feature === g);
  assert.ok(inGroup(off.connection).every((t) => !t.enabled));
  assert.ok(off.connection.tools.some((t) => t.feature === "Books › Invoices" && t.enabled), "other groups untouched");
  const on = (await admin("POST", `/onboarding/mcp/${conn.id}/tools/bulk`, { group: g, action: "approve_read" })).body;
  assert.equal(on.changed, 20);
  assert.equal(on.skipped, 1);
  for (const t of inGroup(on.connection)) assert.equal(t.enabled, t.riskLevel === "read" && t.name !== "crm_list_contacts_0", t.name);
  assert.equal(on.connection.tools.find((t) => t.name === "crm_update_contacts_1").reviewState, "new", "writes stay waiting for approval");
  assert.equal((await admin("POST", `/onboarding/mcp/${conn.id}/tools/bulk`, { group: g, action: "delete_all" })).status, 422);
  assert.equal((await admin("POST", `/onboarding/mcp/${conn.id}/tools/bulk`, { group: "Nope", action: "turn_off" })).status, 404);
});

test("choosing fewer features removes the others' tools", async () => {
  const c = (await admin("POST", `/onboarding/mcp/${conn.id}/features`, { features: ["Books › Payments"] })).body;
  assert.deepEqual(byFeature(c), { "Books › Payments": 10 });
  assert.equal(c.summary.features, 1);
  await admin("DELETE", `/onboarding/mcp/${conn.id}`);
});
