// End-to-end through the HTTP server with a scripted model, so the server-side logic
// (resolution, value mapping, permissions, confirmation, audit) is tested deterministically.
import { PGlite } from "@electric-sql/pglite";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp, DEMO_KEY } from "../server.js";

const call = (name, args) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
const SCRIPT = [
  [/is still not done/i, call("update_record", { entity: "campaign", record: "1", data: { publisherIds: { add: "XYZ Media" } } })],
  [/mark invoice 1023 as paid/i, call("update_record", { entity: "invoice", record: "1023", data: { status: "paid" } })],
  [/latest unpaid invoice/i, call("update_record", { entity: "invoices", record: "latest unpaid", data: { status: "Paid" } })],
  [/rename campaign summer sale/i, call("update_record", { entity: "campaign", record: "Summer Sale", data: { name: "Winter Sale" } })],
  [/delete publisher abc/i, call("delete_record", { entity: "publisher", record: "ABC" })],
  [/delete advertiser nykaa/i, call("delete_record", { entity: "advertiser", record: "Nykaa" })],
  [/pause the sale campaign/i, call("update_record", { entity: "campaign", record: "Sale", data: { status: "pause" } })],
  [/block publisher techblog/i, call("update_record", { entity: "publisher", record: "TechBlog", data: { status: "banned" } })],
  [/create a campaign diwali/i, call("create_record", { entity: "campaign", data: { name: "Diwali" } })],
  [/create a publisher xyz media and assign/i, call("create_record", { entity: "publisher", data: { name: "XYZ Media" } })],
  [/invoice of -5/i, call("create_record", { entity: "invoice", data: { advertiserId: "Acme", amount: "-5" } })],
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
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: fakeModel, dataDir: await mkdtemp(path.join(tmpdir(), "copilot-data-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
});
after(() => app.server.close());

async function chat(token, message, extra = {}) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-copilot-key": DEMO_KEY, origin: base }, body: JSON.stringify({ message, sessionId: "t", ...extra }) });
  return r.json();
}
const auditLog = () => app.store.tenant(app.demoTenant.id).all("auditLog");
const invoice = async (n) => (await (await fetch(`${base}/panel-data`)).json()).invoices.find((i) => i.number === n);

test("mark invoice 1023 as paid -> finds INV-1023, uses mark_paid action, confirms, executes", async () => {
  const r = await chat("finance-token", "mark invoice 1023 as paid");
  assert.match(r.reply, /Mark paid: invoice "INV-1023" \(#3\)\?/);
  assert.equal((await invoice("INV-1023")).status, "unpaid", "nothing changes before confirmation");
  const done = await chat("finance-token", "yes");
  assert.match(done.reply, /mark paid/);
  const inv = await invoice("INV-1023");
  assert.equal(inv.status, "paid");
  assert.ok(inv.paidAt);
});

test("change the status of the latest unpaid invoice to paid -> INV-1024", async () => {
  const r = await chat("finance-token", "change the status of the latest unpaid invoice to paid");
  assert.match(r.reply, /INV-1024/);
  await chat("finance-token", "", { confirm: true });
  assert.equal((await invoice("INV-1024")).status, "paid");
});

test("rename campaign Summer Sale to Winter Sale shows a diff and updates after yes", async () => {
  const r = await chat("manager-token", "rename campaign Summer Sale to Winter Sale");
  assert.match(r.reply, /Update campaign "Summer Sale" \(#2\): name: "Summer Sale" → "Winter Sale"/);
  await chat("manager-token", "yes");
  const db = await (await fetch(`${base}/panel-data`)).json();
  assert.equal(db.campaigns.find((c) => c.id === 2).name, "Winter Sale");
});

test("delete publisher ABC without delete permission is refused server-side and audited", async () => {
  const r = await chat("manager-token", "delete publisher ABC");
  assert.equal(r.reply, "You don't have permission to delete publishers. If you need this, ask an admin on your team to give you access.");
  assert.equal(r.pending, undefined);
  const log = auditLog();
  assert.ok(log.some((l) => l.action === "delete" && l.entity === "publisher" && l.status === "denied" && l.userName === "Meera"));
  assert.ok(log.some((l) => l.kind === "copilot" && l.tool && l.channel === "widget" && l.userName === "Meera"), "every tool call is audited");
});

test("what can you do? is filtered to the user's permissions", async () => {
  const r = await fetch(`${base}/copilot/capabilities`, { headers: { authorization: "Bearer viewer-token", "x-copilot-key": DEMO_KEY, origin: base } });
  const { capabilities } = await r.json();
  for (const c of capabilities) assert.deepEqual(c.allowed, ["list", "read"]);
  await chat("viewer-token", "what can you do?");
  assert.match(lastPrompt.text, /invoice: can list, read; NOT allowed: create, update, delete, mark_paid/);
});

test("deletes need explicit confirmation", async () => {
  const r = await chat("admin-token", "delete advertiser Nykaa");
  assert.match(r.reply, /Delete advertiser "Nykaa" \(#2\)\? This cannot be undone/);
  const y = await chat("admin-token", "yes");
  assert.match(y.reply, /confirm delete/);
  const done = await chat("admin-token", "confirm delete");
  assert.match(done.reply, /Deleted advertiser "Nykaa"/);
});

test("ambiguous record -> one follow-up question, no guessing", async () => {
  const r = await chat("admin-token", "pause the sale campaign");
  assert.match(r.reply, /Which one\?/);
  assert.equal(r.pending, undefined);
});

test("natural words map to enum values; missing required fields are asked for", async () => {
  const r = await chat("admin-token", "block publisher TechBlog");
  assert.match(r.reply, /status: "approved" → "blocked"/);
  await chat("admin-token", "no");
  const c = await chat("admin-token", "create a campaign Diwali");
  assert.match(c.reply, /I also need: advertiser/);
});

test("invalid values are rejected before saving", async () => {
  const r = await chat("finance-token", "create an invoice of -5 for Acme");
  assert.equal(r.pending, undefined);
  assert.ok(r.actions.some((a) => !a.ok) && r.actions.every((a) => a.error === undefined), "end users don't get raw errors");
  assert.ok(auditLog().some((e) => /amount must be at least/.test(e.error || "")), "the detail is kept in the audit log");
});

test("multi-step: create a publisher and assign it to a campaign", async () => {
  const a = await chat("admin-token", "create a publisher XYZ Media and assign it to campaign Winter Sale");
  assert.match(a.reply, /Create publisher with name = "XYZ Media"/);
  const b = await chat("admin-token", "yes");
  assert.match(b.reply, /Created publisher "XYZ Media"/);
  assert.match(b.reply, /publisherIds: \[1\] → \[1, \d+\]/);
  await chat("admin-token", "yes");
  const db = await (await fetch(`${base}/panel-data`)).json();
  const xyz = db.publishers.find((p) => p.name === "XYZ Media");
  assert.ok(db.campaigns.find((c) => c.id === 1).publisherIds.includes(xyz.id));
  const log = auditLog();
  assert.ok(log.filter((l) => l.status === "success").length >= 5);
});

test("multi-step via inverse relation: create publisher with campaigns -> follow-up update", async () => {
  SCRIPT.unshift([/create publisher Omega with campaign/i, call("create_record", { entity: "publisher", data: { name: "Omega", campaigns: "Winter Sale #1" } })]);
  const a = await chat("admin-token", "create publisher Omega with campaign 1");
  assert.match(a.reply, /Create publisher with name = "Omega"\? Then I'll link it to campaign "Winter Sale" \(#1\)/);
  const b = await chat("admin-token", "yes");
  assert.match(b.reply, /Next step: Update campaign "Winter Sale" \(#1\): publisherIds/);
  await chat("admin-token", "yes");
  const db = await (await fetch(`${base}/panel-data`)).json();
  const omega = db.publishers.find((p) => p.name === "Omega");
  assert.ok(db.campaigns.find((c) => c.id === 1).publisherIds.includes(omega.id));
});
