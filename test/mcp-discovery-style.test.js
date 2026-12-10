// Server style + meta-tool detection + crawler robustness: a server with only meta-tools is "discovery", meta-tools
// + business tools is "hybrid"; neither ever lists its meta-tools as capabilities. The mock servers answer the
// discovery steps in text (markdown list, plain lines, JSON inside text), never structuredContent. Also: the admin's
// style override (Auto / Flat), Re-run discovery, and the clean-up of meta-tools stored by an older classification.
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
import { textList, resultData, crawl } from "../lib/mcp/crawler.js";

const obj = (properties = {}, required = []) => ({ type: "object", properties, required });
const text = (t) => ({ content: [{ type: "text", text: t }] });
const fail = (t) => ({ content: [{ type: "text", text: t }], isError: true });
const META = [
  { name: "listProducts", description: "Step 1 of the discovery workflow: lists the products you can use.", inputSchema: obj() },
  { name: "getFeatures", description: "Step 2: features of a product.", inputSchema: obj({ service_name: { type: "string", description: "Product name from listProducts" } }, ["service_name"]) },
  { name: "getSchema", description: "Step 3: returns the input schemas of a feature's tools.", inputSchema: obj({ service_name: { type: "string" }, feature: { type: "string" } }, ["service_name", "feature"]) },
  { name: "executeTool", description: "Step 4: run a tool.", inputSchema: obj({ service_name: { type: "string" }, tool_name: { type: "string" }, params: { type: "object" } }, ["service_name", "tool_name", "params"]) },
];
const META_NAMES = META.map((t) => t.name);
const BUSINESS = [
  { name: "create_note", description: "Create a note", inputSchema: obj({ text: { type: "string" } }, ["text"]), annotations: { readOnlyHint: false } },
  { name: "list_notes", description: "List notes", inputSchema: obj({}), annotations: { readOnlyHint: true } },
];
// Real tools behind the meta-tools, per product → feature
const REAL = {
  billing: {
    invoices: [
      { name: "list_invoices", description: "List invoices", input_schema: obj({ status: { type: "string" } }), annotations: { readOnlyHint: true } },
      { name: "create_invoice", description: "Create an invoice", input_schema: obj({ amount: { type: "number" } }, ["amount"]), annotations: { readOnlyHint: false } },
    ],
    customers: [{ name: "list_customers", description: "List customers", input_schema: obj({}), annotations: { readOnlyHint: true } }],
  },
  crm: { contacts: [{ name: "list_contacts", description: "List contacts", input_schema: obj({}), annotations: { readOnlyHint: true } }] },
};
const calls = [];
function callMeta(n, a) {
  calls.push({ n, a });
  // Markdown list with bold names and a header line
  if (n === "listProducts") return text("Available products:\n- **billing** — Billing and invoices\n- **crm** — Customer relationships");
  // Plain lines "name: description"
  if (n === "getFeatures") return REAL[a.service_name] ? text(Object.keys(REAL[a.service_name]).map((f) => `${f}: ${f} tools`).join("\n")) : fail("unknown service_name");
  // JSON inside text, in a fence
  if (n === "getSchema") { const list = REAL[a.service_name]?.[a.feature]; return list ? text(`Here are the tools:\n\`\`\`json\n${JSON.stringify({ tools: list })}\n\`\`\``) : fail("unknown feature"); }
  if (n === "executeTool") return a.service_name in REAL ? text(JSON.stringify({ ok: true, ran: a.tool_name })) : fail("service_name is required");
  if (n === "list_notes") return text("[]");
  return fail("unknown tool");
}
const SERVERS = { discovery: () => META, hybrid: () => [...META, ...BUSINESS] };

let mcpServer, mcpBase, app, base, cookie = "";
function rpc(style, msg, res) {
  const json = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const result = (r) => json({ jsonrpc: "2.0", id: msg.id, result: r });
  if (msg.method === "initialize") return result({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: style, version: "1.0.0" } });
  if (msg.method === "tools/list") return result({ tools: SERVERS[style]() });
  if (msg.method === "tools/call") return result(callMeta(msg.params.name, msg.params.arguments || {}));
  return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
}
// The model never helps: heuristics alone must classify and crawl
const model = async () => ({ content: "I am not sure." });

let apiCo;
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  mcpServer = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      if (req.method === "DELETE") { res.writeHead(204); return res.end(); }
      if (req.method !== "POST") { res.writeHead(405); return res.end(); }
      const msg = JSON.parse(b || "{}");
      if (!("id" in msg)) { res.writeHead(202); return res.end(); }
      rpc(req.url.split("/").pop(), msg, res);
    });
  });
  await new Promise((r) => mcpServer.listen(0, "127.0.0.1", r));
  mcpBase = `http://127.0.0.1:${mcpServer.address().port}`;
  app = await createApp({ pgClient: new PGlite(), model, dataDir: await mkdtemp(path.join(tmpdir(), "mcp-style-")) });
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
const db = () => app.store.tenant(apiCo.tenantId);
async function connect(style) {
  const conn = (await admin("POST", "/onboarding/mcp", { name: `${style}-${Date.now()}`, serverUrl: `${mcpBase}/mcp/${style}` })).body;
  const synced = (await admin("POST", `/onboarding/mcp/${conn.id}/test`, {})).body;
  assert.equal(synced.status, "connected", synced.lastError);
  return synced;
}
const DISCOVERED = ["create_invoice", "list_contacts", "list_customers", "list_invoices"];

test("classification: only meta-tools → discovery; meta-tools + business tools → hybrid; no executor → flat", () => {
  const d = classifyTools(META);
  assert.equal(d.style, "discovery");
  assert.deepEqual(d.roles, { listProducts: "catalog", getFeatures: "catalog", getSchema: "schema", executeTool: "executor" });
  const h = classifyTools([...META, ...BUSINESS]);
  assert.equal(h.style, "hybrid");
  assert.ok(!("create_note" in h.roles) && !("list_notes" in h.roles));
  // A shop's list_products without an executor is a normal tool
  const f = classifyTools([{ name: "list_products", description: "List products in the shop", inputSchema: obj() }, ...BUSINESS]);
  assert.equal(f.style, "flat");
  assert.deepEqual(f.roles, {});
  // A tool-name + params object is an executor even without run words; a business schema tool is not meta
  assert.equal(classifyTools([{ name: "proxy", description: "", inputSchema: obj({ tool_name: { type: "string" }, params: { type: "object" } }) }]).roles.proxy, "executor");
  assert.equal(classifyTools([...META, { name: "get_table_schema", description: "Columns of a table", inputSchema: obj({ table: { type: "string" } }) }]).roles.get_table_schema, undefined);
});

test("text results: markdown lists, plain lines, tables and JSON inside text are parsed", () => {
  assert.deepEqual(textList("Products:\n- **billing** — Billing\n* `crm`: CRM").items.map((i) => i.name), ["billing", "crm"]);
  assert.deepEqual(textList("invoices: Invoice tools\ncustomers: Customer tools").items.map((i) => i.name), ["invoices", "customers"]);
  assert.deepEqual(textList("Services: billing, crm, hr").items.map((i) => i.name), ["billing", "crm", "hr"]);
  assert.deepEqual(textList("| name | description |\n|---|---|\n| billing | Bills |\n| crm | CRM |").items.map((i) => i.name), ["billing", "crm"]);
  assert.deepEqual(textList("1. Billing (billing-v2) - Invoices").items[0], { name: "Billing", id: "billing-v2", description: "Invoices" });
  assert.equal(textList("No products found."), null);
  assert.equal(resultData(text('Result:\n```json\n{"tools":[{"name":"a"}]}\n```')).shape, "json-text");
  assert.equal(resultData({ content: [], structuredContent: { a: [1] } }).shape, "structured");
  assert.equal(resultData(text("- a\n- b")).shape, "text-list");
});

test("discovery server answering in text: crawled per product and feature; meta-tools never capabilities", async () => {
  calls.length = 0;
  const c = await connect("discovery");
  assert.equal(c.style, "discovery");
  assert.equal(c.crawl.status, "done");
  const names = c.tools.map((t) => t.name).sort();
  assert.deepEqual(names, DISCOVERED, "only the discovered real tools are offered for approval");
  assert.ok(!c.tools.some((t) => t.fields.some((f) => f.name === "service_name")), "never asks users for service_name");
  assert.deepEqual(c.metaTools.map((m) => m.name).sort(), [...META_NAMES].sort());
  const byName = Object.fromEntries(c.tools.map((t) => [t.name, t]));
  assert.deepEqual([byName.create_invoice.product, byName.create_invoice.group], ["billing", "invoices"]);
  assert.deepEqual([byName.list_contacts.product, byName.list_contacts.group], ["crm", "contacts"]);
  // getFeatures ran once per product, filled from listProducts' text
  assert.deepEqual(calls.filter((x) => x.n === "getFeatures").map((x) => x.a.service_name), ["billing", "crm"]);
  // Steps are logged with the result shape
  const shapes = Object.fromEntries(c.crawl.steps.filter((s) => s.tool).map((s) => [s.tool, s.shape]));
  assert.deepEqual(shapes, { listProducts: "text-list", getFeatures: "text-list", getSchema: "json-text" });
  // The executor gets the product: the self-check ran list_invoices through it
  assert.equal(byName.list_invoices.check?.status, "verified", JSON.stringify(byName.list_invoices.check));
  assert.ok(calls.some((x) => x.n === "executeTool" && x.a.tool_name === "list_invoices" && x.a.service_name === "billing"));
  // Not AI Actions either
  const acts = (await admin("GET", "/ai-actions")).body.actions.filter((a) => a.id.startsWith(`mcp:${c.id}:`)).map((a) => a.id.split(":").pop());
  assert.ok(!acts.some((n) => META_NAMES.includes(n)), acts.join(", "));
  // The health view carries the crawl log
  const health = (await admin("GET", "/onboarding/mcp/health")).body.find((h) => h.id === c.id);
  assert.ok(health.crawl.steps.length >= 6);
  await admin("DELETE", `/onboarding/mcp/${c.id}`);
});

test("hybrid server: crawled too; business tools + discovered tools listed, meta-tools internal", async () => {
  const c = await connect("hybrid");
  assert.equal(c.style, "hybrid");
  assert.equal(c.crawl.status, "done");
  assert.deepEqual(c.tools.map((t) => t.name).sort(), [...DISCOVERED, "create_note", "list_notes"].sort());
  for (const n of META_NAMES) assert.equal(db().get("mcpTools", { connectionId: c.id, name: n }).internal, true, n);
  await admin("DELETE", `/onboarding/mcp/${c.id}`);
});

test("style override (Flat → Auto) and Re-run discovery", async () => {
  const c = await connect("discovery");
  const flat = (await admin("PATCH", `/onboarding/mcp/${c.id}`, { style: "flat" })).body;
  assert.equal(flat.classification.source, "admin");
  const f = (await admin("POST", `/onboarding/mcp/${c.id}/discover`, {})).body;
  assert.equal(f.style, "flat");
  assert.equal(f.crawl, null);
  assert.deepEqual(f.tools.map((t) => t.name).sort(), [...META_NAMES].sort(), "flat: every server tool is a normal tool");
  await admin("PATCH", `/onboarding/mcp/${c.id}`, { style: "auto" });
  const a = (await admin("POST", `/onboarding/mcp/${c.id}/discover`, {})).body;
  assert.equal(a.style, "discovery");
  assert.equal(a.classification.source, "heuristic");
  assert.deepEqual(a.tools.map((t) => t.name).sort(), DISCOVERED);
  await admin("DELETE", `/onboarding/mcp/${c.id}`);
});

test("clean-up: meta-tools stored by an older classification leave the approval list", async () => {
  const c = await connect("hybrid");
  // As an older version saved it: the meta-tools as normal (approved) tools, a stale classification, no crawl
  for (const n of META_NAMES) { const t = db().get("mcpTools", { connectionId: c.id, name: n }); db().update("mcpTools", { id: t.id }, { internal: false, role: null, enabled: true, reviewState: "approved" }); }
  for (const t of db().all("mcpTools", { connectionId: c.id }).filter((x) => x.origin === "discovered")) db().remove("mcpTools", { id: t.id });
  db().update("mcpConnections", { id: c.id }, { style: "hybrid", crawl: null, needsResync: false, classification: { style: "hybrid", roles: {}, source: "llm", confirmed: false, hash: "old" } });
  await app.store.flush();
  const listed = (await admin("GET", "/onboarding/mcp")).body.find((x) => x.id === c.id);
  assert.deepEqual(listed.tools.map((t) => t.name).sort(), ["create_note", "list_notes"]);
  assert.equal(listed.needsResync, true, "flagged so the crawler runs at the next sync");
  for (const n of META_NAMES) { const t = db().get("mcpTools", { connectionId: c.id, name: n }); assert.equal(t.internal, true); assert.equal(t.enabled, false); }
  await admin("DELETE", `/onboarding/mcp/${c.id}`);
});

// ---- Root listers first, discovered values over schema examples, errors don't stop the crawl ----
// listTools needs service_name; its schema's default / example / description say "ZohoCRM", which this server
// doesn't have. Only getProducts (no parameters, described with the word "schema") tells the real names.
const REGISTRY = {
  ZohoBooks: [
    { name: "list_invoices", description: "List invoices", inputSchema: obj({ status: { type: "string" } }), annotations: { readOnlyHint: true } },
    { name: "create_invoice", description: "Create an invoice", inputSchema: obj({ amount: { type: "number" } }, ["amount"]) },
  ],
};
const SVC = { type: "string", description: "The service, e.g. ZohoCRM", default: "ZohoCRM", examples: ["ZohoCRM"] };
const registryTools = ({ products = true } = {}) => [
  ...(products ? [{ name: "getProducts", description: "Step 1: returns the available products and their schema info.", inputSchema: obj() }] : []),
  { name: "listTools", description: "Step 2: list the tools of a service.", inputSchema: obj({ query_params: obj({ service_name: SVC }, ["service_name"]) }, ["query_params"]) },
  { name: "getToolSchema", description: "Step 3: input schema of a tool.", inputSchema: obj({ service_name: { type: "string" }, tool_name: { type: "string" } }, ["service_name", "tool_name"]) },
  { name: "executeTool", description: "Step 4: run a tool.", inputSchema: obj({ service_name: { type: "string" }, tool_name: { type: "string" }, arguments: { type: "object" } }, ["service_name", "tool_name", "arguments"]) },
];
function registryServer(productList) {
  const log = [];
  const callTool = async (name, a) => {
    log.push({ name, a });
    const svc = a.query_params?.service_name ?? a.service_name;
    if (name === "getProducts") return { content: [{ type: "text", text: JSON.stringify(productList) }] };
    if (!(svc in REGISTRY)) return fail(`${svc} is not registered on this server`);
    if (name === "listTools") return { content: [{ type: "text", text: REGISTRY[svc].map((t) => `- ${t.name}: ${t.description}`).join("\n") }] };
    if (name === "getToolSchema") { const t = REGISTRY[svc].find((x) => x.name === a.tool_name); return t ? { content: [], structuredContent: t.inputSchema } : fail("unknown tool"); }
    return fail("unknown tool");
  };
  return { log, callTool };
}
// A model that guesses from the schema example (what caused the original bug)
const guessingModel = async (messages) => (/Fill the arguments/.test(messages[0].content) ? { content: '{"query_params":{"service_name":"ZohoCRM"}}' } : { content: "I am not sure." });
const crawlRegistry = async (productList, opts = {}) => {
  const tools = registryTools(opts), srv = registryServer(productList);
  const out = await crawl({ tools, roles: classifyTools(tools).roles, callTool: srv.callTool, model: guessingModel, context: opts.context || {} });
  return { ...out, log: srv.log };
};

test("root lister: a no-parameter tool listing products is a catalog, not a schema tool", () => {
  const { roles, style } = classifyTools(registryTools());
  assert.deepEqual(roles, { getProducts: "catalog", listTools: "lister", getToolSchema: "schema", executeTool: "executor" });
  assert.equal(style, "discovery");
});

test("crawl: listProducts first, its values fill service_name, never the schema example; errors don't stop it", async () => {
  // A retired product the server rejects, and the id / key field preferred over the display name
  const r = await crawlRegistry([{ key: "ZohoBooks", display_name: "Zoho Books" }, "Retired"]);
  assert.equal(r.log[0].name, "getProducts", "root lister runs first");
  assert.ok(!r.log.some((x) => JSON.stringify(x.a).includes("ZohoCRM")), `never guessed: ${JSON.stringify(r.log)}`);
  assert.deepEqual(r.log.filter((x) => x.name === "listTools").map((x) => x.a.query_params.service_name), ["ZohoBooks", "Retired"]);
  assert.ok(r.steps.some((s) => s.tool === "listTools" && /Retired is not registered/.test(s.result)), "the error is in the log");
  assert.deepEqual(r.tools.map((t) => t.name).sort(), ["create_invoice", "list_invoices"]);
  const t = r.tools.find((x) => x.name === "create_invoice");
  assert.equal(t.product, "Zoho Books");
  assert.deepEqual(t.via.extra, { service_name: "ZohoBooks" });
  assert.ok(!r.steps.some((s) => s.guessed), "nothing guessed");
});

test("crawl: a rejected id is retried in the entry's other format (id ↔ name)", async () => {
  const r = await crawlRegistry([{ key: "books", name: "ZohoBooks" }]);
  assert.deepEqual(r.log.filter((x) => x.name === "listTools").map((x) => x.a.query_params.service_name), ["books", "ZohoBooks"]);
  assert.deepEqual(r.tools.map((t) => t.name).sort(), ["create_invoice", "list_invoices"]);
});

test("crawl: examples only as a last resort (marked guessed); the admin's values win", async () => {
  const g = await crawlRegistry(null, { products: false });
  const guessedStep = g.steps.find((s) => s.tool === "listTools" && s.guessed);
  assert.ok(guessedStep, JSON.stringify(g.steps));
  assert.deepEqual(guessedStep.guessed, ["service_name"]);
  assert.equal(g.tools.length, 0);
  const o = await crawlRegistry([{ key: "Retired" }], { context: { service_name: "ZohoBooks" } });
  assert.ok(!o.log.some((x) => /Retired|ZohoCRM/.test(JSON.stringify(x.a))), JSON.stringify(o.log));
  assert.deepEqual(o.tools.map((t) => t.name).sort(), ["create_invoice", "list_invoices"]);
  assert.equal(o.tools[0].via.extra.service_name, "ZohoBooks");
});
