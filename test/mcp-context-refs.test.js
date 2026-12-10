// Container params (path_variables / query_params) end to end: every inner field is classified on its own, the
// organization id comes from a context tool called once at sync (several orgs → the admin picks, then a re-check),
// the contact id from a contact search by name, and the end user is never asked for either.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";

let orgs = [{ organization_id: "ORG-1", name: "Main org" }];
const TOOLS = [
  { name: "list_organizations", description: "List the organizations of the current user", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "list_contacts", description: "List or search contacts", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { query_params: { type: "object", properties: { organization_id: { type: "string" }, search_text: { type: "string" } }, required: ["organization_id"] } }, required: ["query_params"] } },
  { name: "get_contact", description: "Get a contact", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {
      path_variables: { type: "object", properties: { contact_id: { type: "string" } }, required: ["contact_id"] },
      query_params: { type: "object", properties: { organization_id: { type: "string" } }, required: ["organization_id"] },
    }, required: ["path_variables", "query_params"] } },
  // The reference names another entity than the lister: customer_id is a contact's id
  { name: "list_invoices", description: "List invoices, optionally for one customer", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { query_params: { type: "object", properties: { organization_id: { type: "string" }, customer_id: { type: "string", description: "Contact id of the customer" }, status: { type: "string", enum: ["paid", "unpaid"] } }, required: ["organization_id"] } }, required: ["query_params"] } },
  // Decoy: has "customer" in its name but lists payments, never customers
  { name: "list_customer_payments", description: "List payments received from customers", annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: { query_params: { type: "object", properties: { organization_id: { type: "string" } }, required: ["organization_id"] } }, required: ["query_params"] } },
];
const CONTACTS = [{ contact_id: "C-7", contact_name: "Acme Corp" }, { contact_id: "C-8", contact_name: "Globex" }];
const calls = [];
function rpc(msg, res) {
  const json = (body) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const ok = (result) => json({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.method === "initialize") return ok({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "books", version: "1.0.0" } });
  if (msg.method === "tools/list") return ok({ tools: TOOLS });
  if (msg.method === "tools/call") {
    const { name, arguments: a = {} } = msg.params;
    calls.push({ name, args: a });
    const err = (text) => ok({ content: [{ type: "text", text }], isError: true });
    if (name === "list_organizations") return ok({ content: [{ type: "text", text: JSON.stringify({ organizations: orgs }) }] });
    if (!orgs.some((o) => o.organization_id === a.query_params?.organization_id)) return err("organization_id is required");
    if (name === "list_contacts") {
      const q = String(a.query_params.search_text || "").toLowerCase();
      return ok({ content: [{ type: "text", text: JSON.stringify({ contacts: CONTACTS.filter((c) => c.contact_name.toLowerCase().includes(q)) }) }] });
    }
    if (name === "get_contact") {
      const c = CONTACTS.find((x) => x.contact_id === a.path_variables?.contact_id);
      return c ? ok({ content: [{ type: "text", text: JSON.stringify({ contact: c }) }] }) : err("contact_id is required");
    }
    if (name === "list_invoices") return ok({ content: [{ type: "text", text: JSON.stringify({ invoices: [{ invoice_number: "INV-9", customer_id: a.query_params.customer_id }] }) }] });
    if (name === "list_customer_payments") return ok({ content: [{ type: "text", text: JSON.stringify({ payments: [] }) }] });
  }
  return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
}

let app, base, mcpServer, cookie = "";
const seen = [];
async function model(messages, tools = []) {
  const last = messages.at(-1);
  if (last.role === "tool") return { content: "Here is the contact." };
  const inv = tools.find((x) => x.function.name.endsWith("__list_invoices"));
  if (/unpaid invoices for/i.test(last.content) && inv) return { content: "", tool_calls: [{ id: "c2", function: { name: inv.function.name, arguments: { customer: "Globex", status: "unpaid" } } }] };
  const t = tools.find((x) => x.function.name.endsWith("__get_contact"));
  if (/show contact/i.test(last.content) && t) { seen.push(t); return { content: "", tool_calls: [{ id: "c1", function: { name: t.function.name, arguments: { contact: "Acme Corp" } } }] }; }
  return { content: "Okay." };
}

let apiCo;
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  mcpServer = http.createServer((req, res) => {
    if (req.method === "DELETE") { res.writeHead(204); return res.end(); }
    if (req.method !== "POST") { res.writeHead(405); return res.end(); }
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const msg = JSON.parse(b || "{}");
      if (!("id" in msg)) { res.writeHead(202); return res.end(); }
      rpc(msg, res);
    });
  });
  await new Promise((r) => mcpServer.listen(0, "127.0.0.1", r));
  app = await createApp({ pgClient: new PGlite(), model, dataDir: await mkdtemp(path.join(tmpdir(), "mcp-ctx-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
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
async function chat(message, session) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: "Bearer admin-token", "content-type": "application/json", "x-copilot-key": API_KEY, origin: base }, body: JSON.stringify({ message, sessionId: session }) });
  return r.json();
}
async function connect(name) {
  const conn = (await admin("POST", "/onboarding/mcp", { name, serverUrl: `http://127.0.0.1:${mcpServer.address().port}/mcp` })).body;
  const t = await admin("POST", `/onboarding/mcp/${conn.id}/test`, {});
  assert.equal(t.body.status, "connected", t.body.lastError);
  return t.body;
}
const toolOf = (conn, n) => conn.tools.find((t) => t.name === n);

test("containers: user is asked nothing; organization_id from context, contact_id from a contact search", async () => {
  orgs = [{ organization_id: "ORG-1", name: "Main org" }];
  const conn = await connect("Books");
  assert.equal(conn.context?.organization_id, "ORG-1");
  const get = toolOf(conn, "get_contact");
  assert.deepEqual(get.fields, [], "no business fields: nothing to ask users for");
  assert.deepEqual(get.lookups.map((l) => [l.entity, l.path]), [["contact", "path_variables.contact_id"]]);
  assert.ok(get.internalFields.some((f) => /query_params\.organization_id/.test(f.path || f.name || JSON.stringify(f))), JSON.stringify(get.internalFields));
  assert.ok(!JSON.stringify(get.fields).includes("path_variables"));
  assert.equal(toolOf(conn, "list_contacts").check?.status, "verified", JSON.stringify(toolOf(conn, "list_contacts").check));

  calls.length = 0;
  const r = await chat("show contact Acme Corp", "ctx1");
  const props = seen.at(-1).function.parameters.properties;
  assert.deepEqual(Object.keys(props), ["contact"], "the model sees the reference by name only");
  assert.ok(!r.ask, `asked the user: ${r.reply}`);
  const search = calls.find((c) => c.name === "list_contacts");
  assert.deepEqual(search.args, { query_params: { organization_id: "ORG-1", search_text: "Acme Corp" } });
  const done = calls.find((c) => c.name === "get_contact");
  assert.deepEqual(done.args, { path_variables: { contact_id: "C-7" }, query_params: { organization_id: "ORG-1" } });
});

test("several organizations: admin picks once, then the self-check re-runs and passes", async () => {
  orgs = [{ organization_id: "ORG-A", name: "Alpha" }, { organization_id: "ORG-B", name: "Beta" }];
  const conn = await connect("Books two");
  assert.equal(conn.context?.organization_id, undefined);
  const choice = conn.contextChoices?.find((c) => c.key === "organization_id");
  assert.ok(choice, JSON.stringify(conn.contextChoices));
  assert.deepEqual(choice.options.map((o) => o.value), ["ORG-A", "ORG-B"]);
  const check = toolOf(conn, "list_contacts").check;
  assert.equal(check?.status, "needs_attention");
  assert.match(JSON.stringify(check), /query_params\.organization_id/);

  assert.equal((await admin("PATCH", `/onboarding/mcp/${conn.id}`, { context: { organization_id: "ORG-B" } })).status, 200);
  const re = await admin("POST", `/onboarding/mcp/${conn.id}/recheck`, {});
  assert.equal(re.status, 200, JSON.stringify(re.body));
  assert.equal(toolOf(re.body, "list_contacts").check?.status, "verified", JSON.stringify(toolOf(re.body, "list_contacts").check));
  assert.ok(!(re.body.contextChoices || []).some((c) => c.key === "organization_id"));
});

test("a reference whose lister has another name: customer_id ('Contact id of the customer') found via list_contacts", async () => {
  orgs = [{ organization_id: "ORG-1", name: "Main org" }];
  const conn = await connect("Books three");
  assert.ok(toolOf(conn, "list_invoices").lookups.some((l) => l.entity === "customer"));
  calls.length = 0;
  const r = await chat("show unpaid invoices for Globex", "ctx3");
  assert.ok(!calls.some((c) => c.name === "list_customer_payments"), "the decoy is never used as the customer finder");
  assert.deepEqual(calls.find((c) => c.name === "list_contacts")?.args, { query_params: { organization_id: "ORG-1", search_text: "Globex" } });
  assert.deepEqual(calls.find((c) => c.name === "list_invoices")?.args, { query_params: { organization_id: "ORG-1", customer_id: "C-8", status: "unpaid" } }, r.reply);
});
