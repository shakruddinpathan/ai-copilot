// AI Actions screen: every capability (API + MCP) grouped by module with enabled / confirmation / roles switches,
// risk defaults, locked confirmation for destructive and unknown, bulk actions, audit of every change, and the
// chat runtime following the switches (disabled and role-limited actions vanish, confirmation on/off).
import { PGlite } from "@electric-sql/pglite";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { createMemoryStore } from "../lib/saas/store.js";
import { listActions, applyAiActions, updateActions, bulk } from "../lib/saas/ai-actions.js";

const call = (name, args) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
const SCRIPT = [
  [/Result of the lookup/i, { content: "You have 4 invoices." }],
  [/show my invoices/i, call("search_records", { entity: "invoice" })],
  [/create contact zed/i, call("create_record", { entity: "contact", data: { name: "Zed Traders", email: "hi@zed.io" } })],
  [/create an invoice of 500 for acme/i, call("create_record", { entity: "invoice", data: { contactId: "Acme", amount: 500 } })],
  [/delete contact ravi kumar/i, call("delete_record", { entity: "contact", record: "Ravi Kumar" })],
];
async function fakeModel(messages) {
  const last = messages.at(-1);
  if (last.role === "tool") return { content: `Tool said: ${last.content}` };
  return SCRIPT.find(([re]) => re.test(last.content))?.[1] || { content: "Okay." };
}

let app, base, cookie = "";
let apiCo;
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: fakeModel, dataDir: await mkdtemp(path.join(tmpdir(), "ai-actions-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
  assert.equal((await admin("POST", "/login", { email: API_EMAIL, password: API_PASSWORD })).status, 200);
});
after(() => { apiCo?.stop(); app.server.close(); });

async function admin(method, p, body) {
  const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
  return { status: r.status, body: await r.json() };
}
let sid = 0;
async function chat(token, message, sessionId = `s${++sid}`) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-copilot-key": API_KEY, origin: base }, body: JSON.stringify({ message, sessionId }) });
  return r.json();
}
const panel = async () => apiCo.mock.data();
const find = (view, id) => view.actions.find((a) => a.id === id);

test("lists every capability grouped by module, with risk, source, roles and the switches", async () => {
  const r = await admin("GET", "/ai-actions");
  assert.equal(r.status, 200);
  const v = r.body;
  assert.ok(v.modules.includes("Invoices") && v.modules.includes("Contacts"));
  assert.deepEqual(v.roles.sort(), ["admin", "finance", "sales", "viewer"]);
  const list = find(v, "openapi:invoice.list"), del = find(v, "openapi:contact.delete");
  assert.deepEqual([list.source, list.module, list.risk, list.enabled, list.requiresConfirmation, list.confirmationLocked], ["openapi", "Invoices", "read", true, false, false]);
  assert.deepEqual([del.risk, del.requiresConfirmation, del.confirmationLocked], ["destructive", true, true]);
  assert.ok(v.actions.every((a) => Array.isArray(a.allowedRoles) && a.sourceRef));
});

test("changes are validated (locked confirmation, bad roles, unknown ids) and all or nothing", async () => {
  let r = await admin("PATCH", "/ai-actions", { ids: ["openapi:contact.delete"], requiresConfirmation: false });
  assert.equal(r.status, 422);
  assert.match(r.body.error, /always asks/);
  r = await admin("PATCH", "/ai-actions", { ids: ["openapi:contact.create", "openapi:contact.delete"], requiresConfirmation: false });
  assert.equal(r.status, 422);
  assert.equal(find((await admin("GET", "/ai-actions")).body, "openapi:contact.create").requiresConfirmation, true, "nothing changed");
  assert.equal((await admin("PATCH", "/ai-actions", { ids: ["openapi:nope.list"], enabled: true })).status, 404);
  assert.equal((await admin("PATCH", "/ai-actions", { ids: ["openapi:invoice.list"], allowedRoles: ["<script>"] })).status, 422);
  assert.equal((await admin("PATCH", "/ai-actions", { ids: ["openapi:invoice.list"] })).status, 422);
});

test("every change is audited: who, what (from → to), when", async () => {
  const r = await admin("PATCH", "/ai-actions", { ids: ["openapi:invoice.create"], allowedRoles: ["finance"] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.changed, [{ id: "openapi:invoice.create", label: r.body.changed[0].label, changes: { allowedRoles: { from: [], to: ["finance"] } } }]);
  assert.deepEqual(find(r.body, "openapi:invoice.create").allowedRoles, ["finance"]);
  const h = (await admin("GET", "/ai-actions/history")).body;
  assert.equal(h[0].target, "openapi:invoice.create");
  assert.equal(h[0].actorEmail, API_EMAIL);
  assert.deepEqual(h[0].changes, { allowedRoles: { from: [], to: ["finance"] } });
  assert.ok(Date.parse(h[0].time));
  // A no-op change writes nothing
  const again = await admin("PATCH", "/ai-actions", { ids: ["openapi:invoice.create"], allowedRoles: ["finance"] });
  assert.deepEqual(again.body.changed, []);
  assert.equal((await admin("GET", "/ai-actions/history")).body.length, h.length);
});

test("runtime: an action limited to other roles is invisible to this user", async () => {
  const before = (await panel()).invoices.length;
  const r = await chat("admin-token", "create an invoice of 500 for Acme");
  assert.equal(r.pending, undefined);
  assert.match(r.reply, /cannot be created|Unknown entity/);
  assert.equal((await panel()).invoices.length, before);
  const m = await chat("finance-token", "create an invoice of 500 for Acme");
  assert.ok(m.pending || /need|which/i.test(m.reply), "the allowed role still gets the action");
});

test("runtime: confirmation off runs a write at once; confirmation on a read asks first", async () => {
  assert.equal((await admin("PATCH", "/ai-actions", { ids: ["openapi:contact.create"], requiresConfirmation: false })).status, 200);
  const r = await chat("admin-token", "create contact zed");
  assert.equal(r.pending, undefined);
  assert.ok((await panel()).contacts.some((a) => a.name === "Zed Traders"), "created without a confirmation step");
  assert.ok(app.store.tenant(apiCo.tenantId).all("auditLog").some((a) => a.action === "create" && a.entity === "contact" && a.status === "success"), "still audited");

  await admin("PATCH", "/ai-actions", { ids: ["openapi:invoice.list"], requiresConfirmation: true });
  const ask = await chat("admin-token", "show my invoices", "read-1");
  assert.match(ask.reply, /Look up invoices\?/);
  assert.deepEqual(ask.pending, { summary: "Look up invoices?", destructive: false }, "the widget only sees the summary");
  const done = await chat("admin-token", "yes", "read-1");
  assert.equal(done.reply, "You have 4 invoices.");
});

test("bulk: disable all destructive, enable all read", async () => {
  await admin("PATCH", "/ai-actions", { ids: ["openapi:invoice.list", "openapi:contact.list"], enabled: false });
  let r = await admin("POST", "/ai-actions/bulk", { op: "disable-destructive" });
  assert.equal(r.status, 200);
  assert.ok(r.body.actions.filter((a) => a.risk === "destructive").every((a) => !a.enabled));
  assert.ok(r.body.changed.length >= 1);
  const del = await chat("admin-token", "delete contact ravi kumar");
  assert.equal(del.pending, undefined, "disabled: the delete is never offered");
  r = await admin("POST", "/ai-actions/bulk", { op: "enable-read" });
  assert.ok(r.body.actions.filter((a) => a.risk === "read").every((a) => a.enabled));
  assert.deepEqual(r.body.changed.map((c) => c.id).sort(), ["openapi:contact.list", "openapi:invoice.list"]);
  assert.equal((await admin("POST", "/ai-actions/bulk", { op: "nope" })).status, 422);
});

// ---- Defaults and MCP tools (unit) ----
test("defaults by risk; MCP tools share the switches; flagged tools need acknowledgement", () => {
  const store = createMemoryStore({}, () => {});
  const db = store.tenant(store.createTenant({ name: "U", slug: `u-${Math.random()}` }).id);
  const manifest = { auth: { roles: { agent: [], lead: [] } }, entities: { ticket: { label: "Ticket", plural: "tickets", fields: {}, actions: {
    list: { kind: "list", method: "GET", path: "/t" }, create: { kind: "create", method: "POST", path: "/t" }, delete: { kind: "delete", method: "DELETE", path: "/t/{id}" } } } } };
  const conn = db.insert("mcpConnections", { name: "Helpdesk", status: "connected" });
  db.insert("mcpTools", { connectionId: conn.id, name: "close_ticket", riskLevel: "write", enabled: false, requiresConfirmation: true, capability: { kind: "custom", verb: "close", words: ["ticket"] } });
  db.insert("mcpTools", { connectionId: conn.id, name: "zap", riskLevel: "unknown", enabled: false, requiresConfirmation: true, suspicious: true, flags: ["hidden-tag"], capability: { kind: "custom", verb: "zap", words: [] } });
  const v = listActions(db, manifest);
  const s = (id) => { const a = find(v, id); return [a.enabled, a.requiresConfirmation, a.confirmationLocked]; };
  assert.deepEqual(s("openapi:ticket.list"), [true, false, false], "read: on, no confirmation");
  assert.deepEqual(s("openapi:ticket.create"), [false, true, false], "write: off, confirmation on (can be turned off)");
  assert.deepEqual(s("openapi:ticket.delete"), [false, true, true], "destructive: off, confirmation locked");
  assert.deepEqual(s(`mcp:${conn.id}:zap`), [false, true, true], "unknown / flagged: locked");
  const close = find(v, `mcp:${conn.id}:close_ticket`);
  assert.deepEqual([close.source, close.module], ["mcp", "Tickets"]);
  assert.equal(find(v, `mcp:${conn.id}:zap`).module, "Helpdesk", "unmatched MCP tools are grouped under their server");

  const actor = { adminId: "a1", email: "boss@u.test" };
  updateActions(db, manifest, [close.id], { enabled: true, allowedRoles: ["lead"] }, actor);
  const t = db.get("mcpTools", { name: "close_ticket" });
  assert.deepEqual([t.enabled, t.allowedRoles, t.settingsUpdatedBy, t.reviewState], [true, ["lead"], "boss@u.test", "approved"]);
  assert.throws(() => updateActions(db, manifest, [`mcp:${conn.id}:zap`], { enabled: true }, actor), /instructions to the AI/);
  updateActions(db, manifest, [`mcp:${conn.id}:zap`], { enabled: true, acknowledgeWarning: true }, actor);
  assert.equal(bulk(db, manifest, "disable-destructive", actor).changed.map((c) => c.id).includes(`mcp:${conn.id}:zap`), true, "unknown counts as destructive");
  assert.ok(db.all("auditLog", { kind: "ai-action" }).every((a) => a.actorEmail === "boss@u.test"));

  // Runtime manifest: off and role-limited actions removed; confirm flags set
  updateActions(db, manifest, ["openapi:ticket.create"], { enabled: true, requiresConfirmation: false, allowedRoles: ["lead"] }, actor);
  const forAgent = applyAiActions(manifest, db, { role: "agent", authenticated: true }), forLead = applyAiActions(manifest, db, { role: "lead", authenticated: true });
  assert.deepEqual(Object.keys(forAgent.entities.ticket.actions), ["list"]);
  assert.deepEqual(Object.keys(forLead.entities.ticket.actions), ["list", "create"]);
  assert.equal(forLead.entities.ticket.actions.create.confirm, false);
  assert.equal(forLead.entities.ticket.actions.list.confirm, false);
  assert.deepEqual(Object.keys(applyAiActions(manifest, db, null, { ignoreRoles: true }).entities.ticket.actions), ["list", "create"], "the admin preview ignores roles");
});
