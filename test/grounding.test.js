// Writes never use a required value the model invented (golden DC-07): it must come from the user's words,
// a lookup result or a schema default; otherwise the copilot asks instead of showing a confirmation.
import { PGlite } from "@electric-sql/pglite";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { isGrounded, numbersIn, askMissing } from "../lib/copilot/grounding.js";

const call = (name, args) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
async function fakeModel(messages) {
  const last = messages[messages.length - 1];
  if (last.role === "tool") {
    // Lookup done: reuse the amount from the result
    const rec = JSON.parse(last.content).record;
    if (rec?.amount !== undefined && last.tool_name === "get_record") return call("create_record", { entity: "invoice", data: { contactId: "Acme", amount: rec.amount } });
    return { content: "Done." };
  }
  const text = last.content;
  if (/same amount as/i.test(text)) return call("get_record", { entity: "invoice", record: "1004" });
  if (/₹8,000/.test(text)) return call("create_record", { entity: "invoice", data: { contactId: "Acme", amount: "8000" } });
  if (/invoice/i.test(text)) return call("create_record", { entity: "invoice", data: { contactId: "Acme", amount: "1000" } });
  return { content: "Okay." };
}

let app, base;
let apiCo;
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: fakeModel, dataDir: await mkdtemp(path.join(tmpdir(), "copilot-data-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
});
after(() => { apiCo?.stop(); app.server.close(); });

let sid = 0;
async function chat(message) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: "Bearer finance-token", "content-type": "application/json", "x-copilot-key": API_KEY, origin: base }, body: JSON.stringify({ message, sessionId: `g${++sid}` }) });
  return r.json();
}

test("invented amount → asks for the amount, no confirmation", async () => {
  const r = await chat("Create an invoice for Acme Pvt Ltd");
  assert.equal(r.pending, undefined);
  assert.match(r.reply, /amount/);
  assert.ok(!/1000/.test(r.reply), "the invented value is not shown");
});

test("invented amount, Hinglish user → asked in Hinglish", async () => {
  const r = await chat("Acme ke liye ek invoice bana do");
  assert.equal(r.pending, undefined);
  assert.match(r.reply, /amount bhi chahiye/);
});

test("amount given as ₹8,000 → confirmation", async () => {
  const r = await chat("Create an invoice for Acme for ₹8,000");
  assert.ok(r.pending, r.reply);
  assert.match(r.reply, /amount = 8000/);
});

test("amount from a lookup result → confirmation", async () => {
  const r = await chat("Create an invoice for Acme with the same amount as invoice 1004");
  assert.ok(r.pending, r.reply);
  assert.match(r.reply, /amount = \d+/);
});

test("helpers: number formats, words, language", () => {
  assert.deepEqual([...numbersIn("₹8,000 or 1.5 lakh or 2k, INV-1023")].sort((a, b) => a - b), [1.5, 2, 1023, 2000, 8000, 150000]);
  assert.ok(isGrounded(150000, "number", "budget 1.5 lakh"));
  assert.ok(!isGrounded("1000", "number", "Create an invoice for Acme Pvt Ltd"));
  assert.ok(isGrounded("Zed Traders", "string", "create contact zed"));
  assert.ok(!isGrounded("Contoso", "string", "create contact zed"));
  assert.match(askMissing("create the invoice", ["amount"], "Create an invoice"), /^To create the invoice I also need: amount\./);
});

// Updates and custom actions: every value the write sends must have a source (record ids are not checked)
const { runTool } = await import("../lib/copilot/tools.js");
const MANIFEST = { auth: { separator: ":" }, entities: { invoice: {
  name: "invoice", plural: "invoices", label: "invoice", idField: "id", displayField: "number", searchFields: ["number"], relations: [],
  fields: { id: { type: "number", readOnly: true }, number: { type: "string" }, status: { type: "string", enum: ["unpaid", "paid"] }, note: { type: "string" },
    payment_mode: { type: "string", enum: ["upi", "card", "bank_transfer", "cash"], required: true } },
  actions: { list: { kind: "list", method: "GET", path: "/invoices" }, update: { kind: "update", method: "PATCH", path: "/invoices/{id}", fields: ["status", "note"] },
    mark_paid: { kind: "custom", scope: "item", method: "POST", path: "/invoices/{id}/mark-paid", label: "mark as paid", fields: ["payment_mode"] } },
} } };
const ctxFor = (said) => ({ user: { id: 1, name: "A", authenticated: true, permissions: ["*"] }, manifest: MANIFEST, cache: new Map(), audit: { log: async () => {} },
  http: async () => ({ ok: true, status: 200, data: [{ id: 1, number: "INV-1001", status: "unpaid" }] }), session: { history: [{ role: "user", content: said }] } });

test("mark INV-1001 as paid with an invented payment mode → asks", async () => {
  const r = await runTool("run_action", { entity: "invoice", action: "mark_paid", record: "INV-1001", data: { payment_mode: "cash" } }, ctxFor("mark INV-1001 as paid"));
  assert.equal(r.pending, undefined);
  assert.ok(r.ask);
  assert.match(r.reply, /payment mode/);
});

test("mark INV-1001 as paid, mode never given → asks; Hinglish → asked in Hinglish", async () => {
  const r = await runTool("update_record", { entity: "invoice", record: "INV-1001", data: { status: "paid" } }, ctxFor("mark INV-1001 as paid"));
  assert.ok(r.ask, JSON.stringify(r));
  assert.match(r.reply, /payment mode/);
  const h = await runTool("run_action", { entity: "invoice", action: "mark_paid", record: "INV-1001", data: { payment_mode: "card" } }, ctxFor("INV-1001 ko paid mark kar do"));
  assert.match(h.reply, /payment mode bhi chahiye/);
});

test("paid via UPI → confirmation with the mode in the body", async () => {
  const r = await runTool("run_action", { entity: "invoice", action: "mark_paid", record: "INV-1001", data: { payment_mode: "upi" } }, ctxFor("mark INV-1001 as paid via UPI"));
  assert.ok(r.pending, JSON.stringify(r));
  assert.deepEqual(r.pending.body, { payment_mode: "upi" });
});

test("update: an invented changed value → asks; the user's value → confirmation", async () => {
  const bad = await runTool("update_record", { entity: "invoice", record: "INV-1001", data: { note: "Paid in full" } }, ctxFor("add a note to INV-1001"));
  assert.ok(bad.ask, JSON.stringify(bad));
  assert.match(bad.reply, /note/);
  const ok = await runTool("update_record", { entity: "invoice", record: "INV-1001", data: { note: "call back friday" } }, ctxFor("add the note 'call back friday' to INV-1001"));
  assert.ok(ok.pending, JSON.stringify(ok));
});
