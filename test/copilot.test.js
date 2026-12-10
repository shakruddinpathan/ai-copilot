// End-to-end through the HTTP server with a scripted model, so the server-side logic
// (resolution, value mapping, permissions, confirmation, audit) is tested deterministically.
import { PGlite } from "@electric-sql/pglite";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";

const call = (name, args) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
const SCRIPT = [
  [/is still not done/i, call("update_record", { entity: "invoice", record: "INV-1003", data: { ccContactIds: { add: "XYZ Traders" } } })],
  [/mark invoice 1001 as paid/i, call("update_record", { entity: "invoice", record: "1001", data: { status: "paid" } })],
  [/latest unpaid invoice/i, call("update_record", { entity: "invoices", record: "latest unpaid", data: { status: "Paid" } })],
  [/rename contact acme/i, call("update_record", { entity: "contact", record: "Acme Pvt Ltd", data: { name: "Acme Private Limited" } })],
  [/delete invoice inv-1002/i, call("delete_record", { entity: "invoice", record: "INV-1002" })],
  [/delete contact sharma/i, call("delete_record", { entity: "contact", record: "Sharma Traders" })],
  [/change ravi's phone/i, call("update_record", { entity: "contact", record: "Ravi", data: { phone: "9000000000" } })],
  [/void invoice inv-1003/i, call("update_record", { entity: "invoice", record: "INV-1003", data: { status: "void" } })],
  [/create an invoice of 500/i, call("create_record", { entity: "invoice", data: { amount: 500 } })],
  [/create a contact xyz traders and copy/i, call("create_record", { entity: "contact", data: { name: "XYZ Traders" } })],
  [/invoice of -5/i, call("create_record", { entity: "invoice", data: { contactId: "Acme", amount: "-5" } })],
  [/what can you do/i, call("get_capabilities", {})],
];
const lastPrompt = { text: "" };
async function fakeModel(messages) {
  lastPrompt.text = messages[0].content;
  const last = messages[messages.length - 1];
  if (last.role === "tool") return { content: "Here you go." };
  const hit = SCRIPT.find(([re]) => re.test(last.content));
  return hit ? hit[1] : { content: "Which record do you mean?" };
}

let app, base;
let apiCo;
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: fakeModel, dataDir: await mkdtemp(path.join(tmpdir(), "copilot-data-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
});
after(() => { apiCo?.stop(); app.server.close(); });

async function chat(token, message, extra = {}) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-copilot-key": API_KEY, origin: base }, body: JSON.stringify({ message, sessionId: "t", ...extra }) });
  return r.json();
}
const auditLog = () => app.store.tenant(apiCo.tenantId).all("auditLog");
const data = () => apiCo.mock.data();
const invoice = async (n) => data().invoices.find((i) => i.number === n);

test("mark invoice 1001 as paid -> finds INV-1001, uses mark_paid action, confirms, executes", async () => {
  const r = await chat("finance-token", "mark invoice 1001 as paid");
  assert.match(r.reply, /Mark paid: invoice "INV-1001" \(#1\)\?/);
  assert.equal((await invoice("INV-1001")).status, "unpaid", "nothing changes before confirmation");
  const done = await chat("finance-token", "yes");
  assert.match(done.reply, /mark paid/);
  const inv = await invoice("INV-1001");
  assert.equal(inv.status, "paid");
  assert.ok(inv.paidAt);
});

test("change the status of the latest unpaid invoice to paid -> INV-1004", async () => {
  const r = await chat("finance-token", "change the status of the latest unpaid invoice to paid");
  assert.match(r.reply, /INV-1004/);
  await chat("finance-token", "", { confirm: true });
  assert.equal((await invoice("INV-1004")).status, "paid");
});

test("rename contact Acme Pvt Ltd to Acme Private Limited shows a diff and updates after yes", async () => {
  const r = await chat("sales-token", "rename contact Acme Pvt Ltd to Acme Private Limited");
  assert.match(r.reply, /Update contact "Acme Pvt Ltd" \(#2\): name: "Acme Pvt Ltd" → "Acme Private Limited"/);
  await chat("sales-token", "yes");
  assert.equal(data().contacts.find((c) => c.id === 2).name, "Acme Private Limited");
});

test("delete invoice INV-1002 without delete permission is refused server-side and audited", async () => {
  const r = await chat("sales-token", "delete invoice INV-1002");
  assert.equal(r.reply, "You don't have permission to delete invoices. If you need this, ask an admin on your team to give you access.");
  assert.equal(r.pending, undefined);
  const log = auditLog();
  assert.ok(log.some((l) => l.action === "delete" && l.entity === "invoice" && l.status === "denied" && l.userName === "Meera"));
  assert.ok(log.some((l) => l.kind === "copilot" && l.tool && l.channel === "widget" && l.userName === "Meera"), "every tool call is audited");
});

test("what can you do? is filtered to the user's permissions", async () => {
  const r = await fetch(`${base}/copilot/capabilities`, { headers: { authorization: "Bearer viewer-token", "x-copilot-key": API_KEY, origin: base } });
  const { capabilities } = await r.json();
  for (const c of capabilities) assert.deepEqual(c.allowed, ["list", "read"]);
  await chat("viewer-token", "what can you do?");
  assert.match(lastPrompt.text, /invoice: can list, read; NOT allowed: create, update, delete, mark_paid/);
});

test("deletes need explicit confirmation", async () => {
  const r = await chat("admin-token", "delete contact Sharma Traders");
  assert.match(r.reply, /Delete contact "Sharma Traders" \(#1\)\? This cannot be undone/);
  const y = await chat("admin-token", "yes");
  assert.match(y.reply, /confirm delete/);
  const done = await chat("admin-token", "confirm delete");
  assert.match(done.reply, /Deleted contact "Sharma Traders"/);
});

test("ambiguous record -> one follow-up question, no guessing", async () => {
  const r = await chat("admin-token", "change ravi's phone to 9000000000");
  assert.match(r.reply, /Which one\?/);
  assert.equal(r.pending, undefined);
});

test("natural words map to enum values; missing required fields are asked for", async () => {
  const r = await chat("admin-token", "void invoice INV-1003");
  assert.match(r.reply, /status: "overdue" → "cancelled"/);
  await chat("admin-token", "no");
  const c = await chat("admin-token", "create an invoice of 500");
  assert.match(c.reply, /I also need: contact/);
});

test("invalid values are rejected before saving", async () => {
  const r = await chat("finance-token", "create an invoice of -5 for Acme");
  assert.equal(r.pending, undefined);
  assert.ok(r.actions.some((a) => !a.ok) && r.actions.every((a) => a.error === undefined), "end users don't get raw errors");
  assert.ok(auditLog().some((e) => /amount must be at least/.test(e.error || "")), "the detail is kept in the audit log");
});

test("multi-step: create a contact and copy them on an invoice", async () => {
  const a = await chat("admin-token", "create a contact XYZ Traders and copy them on invoice INV-1003");
  assert.match(a.reply, /Create contact with name = "XYZ Traders"/);
  const b = await chat("admin-token", "yes");
  assert.match(b.reply, /Created contact "XYZ Traders"/);
  assert.match(b.reply, /ccContactIds: \[\] → \[\d+\]/);
  await chat("admin-token", "yes");
  const xyz = data().contacts.find((p) => p.name === "XYZ Traders");
  assert.ok(data().invoices.find((c) => c.id === 3).ccContactIds.includes(xyz.id));
  const log = auditLog();
  assert.ok(log.filter((l) => l.status === "success").length >= 5);
});

test("multi-step via inverse relation: create contact with invoices -> follow-up update", async () => {
  SCRIPT.unshift([/create contact Omega with invoice/i, call("create_record", { entity: "contact", data: { name: "Omega", invoices: "INV-1003" } })]);
  const a = await chat("admin-token", "create contact Omega with invoice INV-1003");
  assert.match(a.reply, /Create contact with name = "Omega"\? Then I'll link it to invoice "INV-1003" \(#3\)/);
  const b = await chat("admin-token", "yes");
  assert.match(b.reply, /Next step: Update invoice "INV-1003" \(#3\): contactId/);
  await chat("admin-token", "yes");
  const omega = data().contacts.find((p) => p.name === "Omega");
  assert.equal(data().invoices.find((c) => c.id === 3).contactId, omega.id);
});
