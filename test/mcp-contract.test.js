// Contract tests for the tool resolution layer: the same two requests ("Create a customer named X", "Show my
// invoices") must work against every server style, ask only for business fields, never show internal parameters
// (organization id, paging, wrapper objects, tool names) and confirm writes. Styles: flat, discovery
// (services → feature groups → tool names → schemas → executor), search + execute, executor with a nested "params"
// object, paginated tool lists, and an OpenAPI spec. Each MCP server needs an organization id that only its
// context tool returns. Real HTTP (JSON-RPC mock servers) + the real app + a scripted model.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { classifyTools } from "../lib/mcp/classify.js";
import { classifyParams } from "../lib/mcp/params.js";

const ORG = "ORG-42";
const INTERNAL = /organization|org_id|page|per_page|cursor|tool_name|service_id|group_id|^action$|^request$|^params$|^data$|^query$|^body$|arguments/i;

// ---- One business backend per server ----
const backends = {};
const fresh = () => ({ customers: [{ customer_id: "C-1", customer_name: "Old Co", email: "old@co.test" }], invoices: [{ invoice_id: "I-1", invoice_number: "INV-1", customer_name: "Old Co", total: 100 }], calls: [] });
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });
function business(style, name, a = {}) {
  const b = backends[style];
  b.calls.push({ name, args: a });
  if (/organization/.test(name)) return ok({ organizations: [{ organization_id: ORG, name: "Contract Co", is_default: true }] });
  if (a.organization_id !== ORG) return fail("organization_id is required");
  const v = (k) => a[k] ?? a.body?.[k] ?? a.data?.[k] ?? a.query?.[k] ?? a.query_params?.[k];
  if (name === "create_customer") {
    if (!v("customer_name")) return fail("customer_name is required");
    const c = { customer_id: `C-${b.customers.length + 1}`, customer_name: v("customer_name"), email: v("email") || null };
    b.customers.push(c);
    return ok({ customer: c });
  }
  if (name === "list_invoices") return ok({ invoices: b.invoices, page_context: { page: v("page") || 1, has_more_page: false } });
  if (name === "list_customers") { const q = String(v("search_text") || "").toLowerCase(); return ok({ customers: b.customers.filter((c) => c.customer_name.toLowerCase().includes(q)) }); }
  return fail("unknown tool");
}

// Business tool definitions; wrap: where the server puts the fields (flat, "body"/"query_params", "data"/"query")
const ORG_PARAM = { organization_id: { type: "string", description: "Organization ID" } };
function defs(wrap = "flat") {
  const inBody = (props, req) => (wrap === "flat" ? { properties: { ...ORG_PARAM, ...props }, required: ["organization_id", ...req] }
    : { properties: { ...ORG_PARAM, [wrap === "nested" ? "data" : "body"]: { type: "object", properties: props, required: req } }, required: ["organization_id", wrap === "nested" ? "data" : "body"] });
  const inQuery = (props) => ({ properties: { ...ORG_PARAM, [wrap === "nested" ? "query" : wrap === "flat" ? "_" : "query_params"]: { type: "object", properties: props } }, required: ["organization_id"] });
  const paging = { page: { type: "integer", default: 1 }, per_page: { type: "integer", default: 200 }, status: { type: "string", enum: ["draft", "sent", "paid"] } };
  return [
    { name: "get_organization", description: "Get the current organization", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
    { name: "create_customer", description: "Create a customer (contact)", annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: { type: "object", ...inBody({ customer_name: { type: "string", description: "Customer's display name" }, email: { type: "string" } }, ["customer_name"]) } },
    { name: "list_invoices", description: "List invoices", annotations: { readOnlyHint: true },
      inputSchema: wrap === "flat" ? { type: "object", properties: { ...ORG_PARAM, ...paging }, required: ["organization_id", "page"] } : { type: "object", ...inQuery(paging) } },
    { name: "list_customers", description: "List or search customers", annotations: { readOnlyHint: true },
      inputSchema: { type: "object", properties: { ...ORG_PARAM, search_text: { type: "string" } }, required: ["organization_id"] } },
  ];
}

// ---- Server styles ----
const STYLES = {
  // Plain tools
  flat: { tools: () => defs("flat"), call: (n, a) => business("flat", n, a) },
  // tools/list in pages of 10 (cursor), business tools on the last page
  paged: {
    tools: () => [...Array.from({ length: 24 }, (_, i) => ({ name: `report_${i}`, description: `Usage report ${i}`, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })), ...defs("body")],
    call: (n, a) => (/^report_/.test(n) ? ok({ rows: [] }) : business("paged", n, a)),
    pageSize: 10,
  },
  // services → feature groups → tool names → schemas → executor (nested request object)
  discovery: {
    tools: () => [
      { name: "list_services", description: "List the services you can use", inputSchema: { type: "object", properties: {} } },
      { name: "list_feature_groups", description: "Feature groups of a service", inputSchema: { type: "object", properties: { service_id: { type: "string" } }, required: ["service_id"] } },
      { name: "list_tools", description: "Tools in a feature group", inputSchema: { type: "object", properties: { service_id: { type: "string" }, group_id: { type: "string" } }, required: ["service_id", "group_id"] } },
      { name: "get_tool_schema", description: "Input schemas of tools", inputSchema: { type: "object", properties: { service_id: { type: "string" }, tool_names: { type: "array", items: { type: "string" } } }, required: ["service_id", "tool_names"] } },
      { name: "execute_tool", description: "Run a tool", inputSchema: { type: "object", properties: { request: { type: "object", properties: { service_id: { type: "string" }, tool_name: { type: "string" }, arguments: { type: "object" } }, required: ["service_id", "tool_name", "arguments"] } }, required: ["request"] } },
    ],
    call(n, a) {
      if (n === "list_services") return ok({ data: { services: [{ service_id: "billing", display_name: "Billing" }] } });
      if (n === "list_feature_groups") return a.service_id === "billing" ? ok({ groups: [{ group_id: "customers", name: "Customers" }, { group_id: "invoices", name: "Invoices" }] }) : fail("unknown service");
      const byGroup = { customers: ["get_organization", "create_customer", "list_customers"], invoices: ["list_invoices"] };
      if (n === "list_tools") return ok({ tools: (byGroup[a.group_id] || []).map((name) => ({ name, description: defs("body").find((d) => d.name === name).description })) });
      if (n === "get_tool_schema") return ok({ tools: defs("body").filter((d) => a.tool_names.includes(d.name)).map((d) => ({ name: d.name, description: d.description, input_schema: d.inputSchema, annotations: d.annotations })) });
      if (n === "execute_tool") return a.request?.service_id === "billing" ? business("discovery", a.request.tool_name, a.request.arguments) : fail("service_id is required");
      return fail("unknown tool");
    },
  },
  // One search tool returning full definitions + a generic runner ({ name, arguments })
  search: {
    tools: () => [
      { name: "search_tools", description: "Search the available tools", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
      { name: "call_tool", description: "Call a tool by name", inputSchema: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name", "arguments"] } },
    ],
    call(n, a) {
      if (n === "search_tools") return ok({ results: defs("body").filter((d) => !a.query || d.name.includes(a.query)) });
      if (n === "call_tool") return business("search", a.name, a.arguments);
      return fail("unknown tool");
    },
  },
  // Executor with a nested "params" object; business tools wrap their fields in data / query
  nested: {
    tools: () => [
      { name: "discover_actions", description: "List the actions this server can perform", inputSchema: { type: "object", properties: { cursor: { type: "string" } } } },
      { name: "perform_action", description: "Perform an action", inputSchema: { type: "object", properties: { action: { type: "string" }, params: { type: "object" }, dry_run: { type: "boolean" } }, required: ["action", "params"] } },
    ],
    call(n, a) {
      // Two pages of actions (cursor)
      const all = defs("nested").map((d) => ({ action: d.name, description: d.description, parameters: d.inputSchema, annotations: d.annotations }));
      if (n === "discover_actions") return a.cursor === "p2" ? ok({ actions: all.slice(2) }) : ok({ actions: all.slice(0, 2), next_cursor: "p2" });
      if (n === "perform_action") return business("nested", a.action, a.params);
      return fail("unknown tool");
    },
  },
};

// ---- JSON-RPC over HTTP: one path per style (/mcp/<style>) ----
let mcpServer, mcpBase;
function rpc(style, msg, res) {
  const json = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const result = (r) => json({ jsonrpc: "2.0", id: msg.id, result: r });
  const s = STYLES[style];
  if (msg.method === "initialize") return result({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: style, version: "1.0.0" } });
  if (msg.method === "tools/list") {
    const all = s.tools(), size = s.pageSize || all.length, from = Number(msg.params?.cursor || 0);
    return result({ tools: all.slice(from, from + size), ...(from + size < all.length && { nextCursor: String(from + size) }) });
  }
  if (msg.method === "tools/call") return result(s.call(msg.params.name, msg.params.arguments || {}));
  return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
}

// ---- OpenAPI host (for the OpenAPI style) ----
const host = { customers: [], calls: [] };
const SPEC = {
  openapi: "3.0.0", info: { title: "Contract Host", version: "1" },
  paths: {
    "/me": { get: { operationId: "getMe", responses: { 200: { description: "me" } } } },
    "/customers": {
      get: { operationId: "listCustomers", summary: "List customers", responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Customer" } } } } } } },
      post: { operationId: "createCustomer", summary: "Create a customer", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/CustomerInput" } } } }, responses: { 201: { description: "created" } } },
    },
    "/invoices": { get: { operationId: "listInvoices", summary: "List invoices", responses: { 200: { description: "ok", content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Invoice" } } } } } } } },
  },
  components: { schemas: {
    Customer: { type: "object", properties: { id: { type: "integer" }, name: { type: "string" }, email: { type: "string" } } },
    CustomerInput: { type: "object", required: ["name"], properties: { name: { type: "string" }, email: { type: "string" } } },
    Invoice: { type: "object", properties: { id: { type: "integer" }, number: { type: "string" }, total: { type: "number" } } },
  } },
};
function hostApi(req, res, body) {
  const send = (code, v) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
  const p = req.url.replace(/^\/host/, "").split("?")[0];
  host.calls.push(`${req.method} ${p}`);
  if (p === "/me") return send(200, { id: 1, name: "Ann", role: "admin" });
  if (p === "/customers" && req.method === "GET") return send(200, host.customers);
  if (p === "/customers" && req.method === "POST") { const c = { id: host.customers.length + 1, ...JSON.parse(body || "{}") }; host.customers.push(c); return send(201, c); }
  if (p === "/invoices") return send(200, [{ id: 1, number: "INV-1", total: 100 }]);
  return send(404, { error: "not found" });
}

// ---- Scripted model: picks the capability by its words, fills only required business fields ----
let active = null, seenTools = [], lastToolContent = "";
const NAME = "Acme Test";
async function model(messages, tools = []) {
  const sys = String(messages[0]?.content || "");
  if (/You classify the tools|Fill the arguments of a tool call/.test(sys)) return { content: "I am not sure." }; // unhelpful: heuristics must do
  seenTools.push(tools);
  const last = messages.at(-1);
  if (last.role === "tool") { lastToolContent = last.content; return { content: "Here you go." }; }
  const said = messages.filter((m) => m.role === "user").map((m) => m.content).reverse().find((u) => /create a customer|show my invoices/i.test(u)) || "";
  const create = /create a customer/i.test(said);
  const mcp = tools.filter((t) => active && t.function.name.startsWith(`${active}__`));
  if (mcp.length) {
    const t = mcp.find((x) => (create ? /create.*customer/ : /list.*invoice/).test(x.function.name));
    if (!t) return { content: `NO TOOL for ${active}` };
    const p = t.function.parameters, args = {};
    for (const k of p.required || []) if (p.properties[k]?.type === "string") args[k] = NAME;
    return { content: "", tool_calls: [{ id: "c1", function: { name: t.function.name, arguments: args } }] };
  }
  if (tools.some((t) => t.function.name === "create_record")) {
    return { content: "", tool_calls: [{ id: "c1", function: create ? { name: "create_record", arguments: { entity: "customer", data: { name: NAME } } } : { name: "search_records", arguments: { entity: "invoice" } } }] };
  }
  return { content: "Okay." };
}

let app, base, cookie = "";
let apiCo;
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  mcpServer = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      if (req.url.startsWith("/host")) return hostApi(req, res, b);
      if (req.method === "DELETE") { res.writeHead(204); return res.end(); }
      if (req.method !== "POST") { res.writeHead(405); return res.end(); }
      const msg = JSON.parse(b || "{}");
      if (!("id" in msg)) { res.writeHead(202); return res.end(); }
      rpc(req.url.split("/").pop(), msg, res);
    });
  });
  await new Promise((r) => mcpServer.listen(0, "127.0.0.1", r));
  mcpBase = `http://127.0.0.1:${mcpServer.address().port}`;
  app = await createApp({ pgClient: new PGlite(), model, dataDir: await mkdtemp(path.join(tmpdir(), "mcp-contract-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
  assert.equal((await admin("POST", "/login", { email: API_EMAIL, password: API_PASSWORD })).status, 200);
});
after(() => { apiCo?.stop(); app.server.close(); mcpServer.close(); });

async function admin(method, p, body, jar = { get: () => cookie, set: (c) => { cookie = c; } }) {
  const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(jar.get() && { cookie: jar.get() }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) jar.set(r.headers.get("set-cookie").split(";")[0]);
  return { status: r.status, body: await r.json() };
}
let sid = 0;
async function chat(message, { session, confirm } = {}) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: "Bearer admin-token", "content-type": "application/json", "x-copilot-key": API_KEY, origin: base }, body: JSON.stringify({ message, sessionId: session, ...(confirm !== undefined && { confirm }) }) });
  return r.json();
}
// "Do you mean an invoice in Billing or an invoice in Books API?" → answer with the service
async function ask(message, session) {
  const r = await chat(message, { session });
  const m = /^Do you mean .* in (.+?) or /.exec(r.reply || "");
  return m ? chat(m[1], { session }) : r;
}
const db = () => app.store.tenant(apiCo.tenantId);
const mcpDefs = () => (seenTools.at(-1) || []).filter((t) => t.function.name.includes("__"));

// Connect one style, sync it, approve its create_customer (writes start off), run both requests, disconnect
async function contract(style) {
  backends[style] = fresh();
  active = style;
  const conn = (await admin("POST", "/onboarding/mcp", { name: style, serverUrl: `${mcpBase}/mcp/${style}` })).body;
  const synced = await admin("POST", `/onboarding/mcp/${conn.id}/test`, {});
  assert.equal(synced.body.status, "connected", `${style}: ${synced.body.lastError}`);
  const c = synced.body;
  // Meta-tools are internal: not listed for approval; the real capabilities are
  const names = c.tools.map((t) => t.name).sort();
  for (const n of ["create_customer", "list_invoices", "list_customers", "get_organization"]) assert.ok(names.includes(n), `${style}: ${n} in ${names.join(", ")}`);
  assert.ok(!names.some((n) => /^(list_services|list_feature_groups|list_tools|get_tool_schema|execute_tool|search_tools|call_tool|discover_actions|perform_action)$/.test(n)), `${style}: no meta-tools for approval`);
  // Context: the organization id came from the context tool
  assert.equal(c.context.organization_id, ORG, `${style}: context`);
  // Self-check: reads verified with auto-filled arguments, writes never run
  const byName = Object.fromEntries(c.tools.map((t) => [t.name, t]));
  assert.equal(byName.list_invoices.check?.status, "verified", `${style}: ${JSON.stringify(byName.list_invoices.check)}`);
  assert.equal(byName.create_customer.check?.status, "not_run");
  assert.ok(!backends[style].calls.some((x) => x.name === "create_customer"), "writes are never self-checked");
  // Admin approves the write (grouped by source / product in AI Actions)
  const acts = (await admin("GET", "/ai-actions")).body.actions.filter((a) => a.id.startsWith(`mcp:${conn.id}:`));
  assert.ok(!acts.some((a) => /execute_tool|call_tool|perform_action|list_tools|search_tools/.test(a.id)), "meta-tools are not AI Actions");
  assert.equal((await admin("PATCH", "/ai-actions", { ids: [`mcp:${conn.id}:create_customer`], enabled: true })).status, 200);

  // "Create a customer named X": the model sees business fields only, confirmation first, then the real call
  const s1 = `${style}-create-${++sid}`;
  const card = await ask(`Create a customer named ${NAME}`, s1);
  const sent = mcpDefs().filter((t) => t.function.name.startsWith(`${style}__`));
  assert.ok(sent.length, `${style}: tools sent`);
  for (const t of sent) {
    const keys = Object.keys(t.function.parameters.properties || {});
    assert.ok(!keys.some((k) => INTERNAL.test(k)), `${style}: ${t.function.name} shows only business fields: ${keys.join(", ")}`);
    assert.ok(!/execute_tool|call_tool|perform_action|list_tools|search_tools|get_tool_schema|discover_actions/.test(t.function.name), "meta-tools are never sent");
  }
  assert.ok(card.pending, `${style}: a write waits for confirmation: ${card.reply}`);
  assert.match(card.pending.summary, new RegExp(NAME));
  assert.ok(!/ORG-42|organization/i.test(card.reply), `${style}: the card never shows internal values: ${card.reply}`);
  assert.ok(!backends[style].calls.some((x) => x.name === "create_customer"), "nothing runs before Confirm");
  const done = await chat("yes", { session: s1, confirm: true });
  assert.match(done.reply, /^Done/, `${style}: ${done.reply}`);
  assert.ok(backends[style].customers.some((x) => x.customer_name === NAME), `${style}: customer created`);
  assert.ok(backends[style].calls.filter((x) => x.name === "create_customer").every((x) => x.args.organization_id === ORG), "org id auto-filled");

  // "Show my invoices": a read, no question about technical values, the result reaches the model
  const before = backends[style].calls.length;
  const r = await ask("Show my invoices", `${style}-list-${++sid}`);
  assert.equal(r.reply, "Here you go.", `${style}: ${r.reply}`);
  assert.match(lastToolContent, /INV-1/);
  const listCall = backends[style].calls.slice(before).find((x) => x.name === "list_invoices");
  assert.equal(listCall?.args.organization_id, ORG);
  assert.ok(!/organization|page|cursor/i.test(r.reply));
  await admin("DELETE", `/onboarding/mcp/${conn.id}`);
  return c;
}

test("classification: executor = tool-name parameter + arguments object; lister / schema / catalog; flat otherwise", () => {
  assert.equal(classifyTools(STYLES.flat.tools()).style, "flat");
  const d = classifyTools(STYLES.discovery.tools());
  assert.equal(d.style, "discovery");
  assert.deepEqual(d.roles, { list_services: "catalog", list_feature_groups: "catalog", list_tools: "lister", get_tool_schema: "schema", execute_tool: "executor" });
  assert.equal(classifyTools(STYLES.search.tools()).style, "discovery");
  assert.equal(classifyTools(STYLES.nested.tools()).roles.perform_action, "executor");
  assert.equal(classifyTools([...STYLES.search.tools(), ...defs()]).style, "hybrid");
});

test("parameters: business / reference / internal", () => {
  const f = Object.fromEntries(classifyParams({ type: "object", required: ["organization_id", "body"], properties: { organization_id: { type: "string" }, body: { type: "object", required: ["customer_name"], properties: { customer_name: { type: "string" }, currency_id: { type: "string" }, is_portal_enabled: { type: "boolean" }, kind: { type: "string", enum: ["business"] } } }, query_params: { type: "object", properties: { page: { type: "integer" } } } } }, { toolName: "create_customer" }).map((x) => [x.path.join("."), x]));
  assert.equal(f.organization_id.kind, "internal");
  assert.equal(f["body.customer_name"].kind, "business");
  assert.equal(f["body.customer_name"].arg, "customer_name");
  assert.equal(f["body.currency_id"].kind, "reference");
  assert.equal(f["body.currency_id"].arg, "currency");
  assert.equal(f["body.is_portal_enabled"].kind, "internal");
  assert.deepEqual(f["body.kind"].fill, { value: "business" });
  assert.equal(f["query_params.page"].kind, "internal");
});

for (const style of ["flat", "paged", "discovery", "search", "nested"]) {
  test(`contract (${style}): create a customer + show my invoices`, async () => { await contract(style); });
}

test("discovery: crawl steps are logged (no secrets), catalog kept, executor gets the service id", async () => {
  backends.discovery = fresh();
  const conn = (await admin("POST", "/onboarding/mcp", { name: "disc2", serverUrl: `${mcpBase}/mcp/discovery` })).body;
  await admin("POST", `/onboarding/mcp/${conn.id}/test`, {});
  const st = (await admin("GET", `/onboarding/mcp/${conn.id}/crawl`)).body;
  assert.equal(st.style, "discovery");
  assert.equal(st.crawl.status, "done");
  assert.equal(st.found, 4);
  assert.deepEqual(st.crawl.steps.map((s) => s.tool), ["list_services", "list_feature_groups", "list_tools", "list_tools", "get_tool_schema", "get_tool_schema"]);
  assert.ok(st.crawl.steps.every((s) => typeof s.result === "string" && s.ms >= 0));
  const row = db().get("mcpConnections", { id: conn.id });
  assert.deepEqual(row.catalog.products, [{ name: "Billing", groups: ["Customers", "Invoices"] }]);
  const t = db().get("mcpTools", { connectionId: conn.id, name: "create_customer" });
  assert.deepEqual(t.via, { tool: "execute_tool", toolPath: ["request", "tool_name"], argsPath: ["request", "arguments"], extra: { "request.service_id": "billing" } });
  assert.equal(t.product, "Billing");
  assert.equal(t.group, "Customers");
  // The style was decided by heuristics (the model gave no usable answer); the admin can confirm or override it
  assert.equal(st.style, row.classification.style);
  const confirmed = await admin("PATCH", `/onboarding/mcp/${conn.id}`, { confirmStyle: true });
  assert.equal(confirmed.body.classification.confirmed, true);
  await admin("DELETE", `/onboarding/mcp/${conn.id}`);
});

test("re-sync: added / removed / changed capabilities; changed ones are off until approved again", async () => {
  backends.discovery = fresh();
  const conn = (await admin("POST", "/onboarding/mcp", { name: "disc3", serverUrl: `${mcpBase}/mcp/discovery` })).body;
  await admin("POST", `/onboarding/mcp/${conn.id}/test`, {});
  await admin("PATCH", "/ai-actions", { ids: [`mcp:${conn.id}:create_customer`, `mcp:${conn.id}:list_invoices`], enabled: true });
  // Next sync: list_customers is gone, get_invoice_pdf is new, create_customer has a new field
  const original = STYLES.discovery.call;
  const PDF = { name: "get_invoice_pdf", description: "Get an invoice PDF", input_schema: { type: "object", properties: { organization_id: { type: "string" }, invoice_id: { type: "string" } }, required: ["organization_id", "invoice_id"] }, annotations: { readOnlyHint: true } };
  STYLES.discovery.call = (n, a) => {
    if (n === "list_tools") {
      const r = JSON.parse(original(n, a).content[0].text);
      r.tools = r.tools.filter((t) => t.name !== "list_customers");
      if (a.group_id === "invoices") r.tools.push({ name: "get_invoice_pdf", description: PDF.description });
      return ok(r);
    }
    if (n === "get_tool_schema") {
      const r = JSON.parse(original(n, a).content[0].text);
      for (const t of r.tools) if (t.name === "create_customer") t.input_schema.properties.body.properties.notes = { type: "string" };
      if (a.tool_names.includes("get_invoice_pdf")) r.tools.push(PDF);
      return ok(r);
    }
    return original(n, a);
  };
  try {
    const r = await admin("POST", `/onboarding/mcp/${conn.id}/test`, {});
    assert.deepEqual(r.body.lastSyncDiff.added, ["get_invoice_pdf"]);
    assert.deepEqual(r.body.lastSyncDiff.removed, ["list_customers"]);
    assert.deepEqual(r.body.lastSyncDiff.changed.map((c) => c.name), ["create_customer"]);
    const t = r.body.tools.find((x) => x.name === "create_customer");
    assert.equal(t.enabled, false);
    assert.equal(t.reviewState, "changed");
    assert.equal(r.body.tools.find((x) => x.name === "list_invoices").enabled, true, "unchanged ones stay approved");
    // The new read needs an invoice from the user: not self-checked, with the reason shown
    assert.equal(r.body.tools.find((x) => x.name === "get_invoice_pdf").check.status, "skipped");
    assert.match(r.body.tools.find((x) => x.name === "get_invoice_pdf").check.reason, /invoice/);
  } finally { STYLES.discovery.call = original; await admin("DELETE", `/onboarding/mcp/${conn.id}`); }
});

test("references: looked up by name; several matches → the user picks by name, never by id", async () => {
  backends.flat = fresh();
  backends.flat.customers.push({ customer_id: "C-8", customer_name: "Acme", email: "a@acme.test" }, { customer_id: "C-9", customer_name: "Acme", email: "b@acme.test" });
  active = "flat";
  const conn = (await admin("POST", "/onboarding/mcp", { name: "flat", serverUrl: `${mcpBase}/mcp/flat` })).body;
  const orig = STYLES.flat.tools;
  STYLES.flat.tools = () => [...orig(), { name: "create_invoice", description: "Create an invoice for a customer", annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: { type: "object", properties: { organization_id: { type: "string" }, customer_id: { type: "string" }, total: { type: "number" } }, required: ["organization_id", "customer_id", "total"] } }];
  try {
    await admin("POST", `/onboarding/mcp/${conn.id}/test`, {});
    await admin("PATCH", "/ai-actions", { ids: [`mcp:${conn.id}:create_invoice`], enabled: true });
    const t = db().get("mcpTools", { connectionId: conn.id, name: "create_invoice" });
    const rt = (await import("../lib/copilot/mcp-runtime.js")).createMcpRuntime({ db: db(), tenant: { name: "Demo", plan: "pro" }, user: { id: 1, authenticated: true, role: "admin" }, service: (await import("../lib/mcp/service.js")).createMcpService(db()) });
    await rt.select("create invoice for Acme");
    const alias = rt.defs().map((d) => d.function.name).find((n) => n.endsWith("create_invoice"));
    const def = rt.defs().find((d) => d.function.name === alias);
    assert.deepEqual(Object.keys(def.function.parameters.properties).sort(), ["customer", "total"], "the model gives the customer by name");
    const session = { history: [{ role: "user", content: "create an invoice for Acme" }] };
    // Missing business field → asked in plain words (never the org id)
    const asked = await rt.run(alias, { customer: "Acme" }, session);
    assert.match(asked.reply, /I also need: total/);
    const invented = await rt.run(alias, { customer: "Acme", total: 50 }, session);
    assert.match(invented.reply, /I also need: total/, "a total the user never gave is not used");
    session.history.push({ role: "user", content: "total 50" });
    const pick = await rt.run(alias, { customer: "Acme", total: 50 }, session);
    assert.ok(pick.ask, pick.reply);
    assert.match(pick.reply, /2 customers called "Acme".*a@acme\.test.*b@acme\.test.*Which one/);
    assert.ok(!/C-8|C-9/.test(pick.reply), "ids are never shown");
    const card = await rt.run(alias, { customer: "Acme (b@acme.test)", total: 50 }, session);
    assert.ok(card.pending, JSON.stringify(card));
    assert.deepEqual(card.pending.args, { organization_id: ORG, customer_id: "C-9", total: 50 });
    assert.ok(!/C-9|ORG/.test(card.pending.summary));
    const none = await rt.run(alias, { customer: "Nobody Inc", total: 5 }, { history: [{ role: "user", content: "invoice Nobody Inc for 5" }] });
    assert.match(none.reply, /couldn't find a customer called "Nobody Inc"/);
    assert.equal(t.params.find((f) => f.key === "customer_id").kind, "reference");
  } finally { STYLES.flat.tools = orig; await admin("DELETE", `/onboarding/mcp/${conn.id}`); }
});

test("contract (openapi): create a customer + show my invoices through the API spec", async () => {
  let c2 = "";
  const jar = { get: () => c2, set: (c) => { c2 = c; } };
  const acme = (m, p, b) => admin(m, p, b, jar);
  assert.equal((await acme("POST", "/signup", { company: "Contract Co", name: "Ann", email: "ann@contract.test", password: "password-1" })).status, 201);
  assert.equal((await acme("PATCH", "/onboarding/company", { companyName: "Contract Co", productName: "Books", websiteUrl: "https://contract.test", description: "Invoices" })).status, 200);
  assert.equal((await acme("PATCH", "/onboarding/connection", { baseUrl: `${mcpBase}/host`, authType: "none", specText: JSON.stringify(SPEC), specName: "openapi.json" })).status, 200);
  const d = await acme("POST", "/onboarding/discover", {});
  assert.ok(d.body.manifest.entities.customer && d.body.manifest.entities.invoice, JSON.stringify(Object.keys(d.body.manifest?.entities || {})));
  assert.equal((await acme("PUT", "/onboarding/permissions", { mode: "roles", meEndpoint: "/me", roleField: "role", roles: { admin: ["customer:list", "customer:create", "invoice:list"] } })).status, 200);
  await acme("PATCH", "/ai-actions", { ids: ["openapi:customer.create"], enabled: true });
  active = null;
  const card = await acme("POST", "/onboarding/playground", { message: `Create a customer named ${NAME}`, asRole: "admin" });
  assert.ok(card.body.pending, JSON.stringify(card.body));
  assert.ok(!host.calls.includes("POST /customers"), "nothing runs before the user confirms");
  const done = await acme("POST", "/onboarding/playground", { message: "yes", asRole: "admin" });
  assert.equal(done.status, 200);
  assert.ok(host.customers.some((x) => x.name === NAME), JSON.stringify(done.body));
  const list = await acme("POST", "/onboarding/playground", { message: "Show my invoices", asRole: "admin" });
  assert.equal(list.body.reply, "Here you go.");
  assert.ok(host.calls.includes("GET /invoices"));
  assert.match(lastToolContent, /INV-1/);
});
