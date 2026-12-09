// Writes never use a required value the model invented (golden DC-07): it must come from the user's words,
// a lookup result or a schema default; otherwise the copilot asks instead of showing a confirmation.
import { PGlite } from "@electric-sql/pglite";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp, DEMO_KEY } from "../server.js";
import { isGrounded, numbersIn, askMissing } from "../lib/copilot/grounding.js";

const call = (name, args) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
async function fakeModel(messages) {
  const last = messages[messages.length - 1];
  if (last.role === "tool") {
    // Lookup done: reuse the amount from the result
    const rec = JSON.parse(last.content).record;
    if (rec?.amount !== undefined && last.tool_name === "get_record") return call("create_record", { entity: "invoice", data: { advertiserId: "Acme", amount: rec.amount } });
    return { content: "Done." };
  }
  const text = last.content;
  if (/same amount as/i.test(text)) return call("get_record", { entity: "invoice", record: "1023" });
  if (/₹8,000/.test(text)) return call("create_record", { entity: "invoice", data: { advertiserId: "Acme", amount: "8000" } });
  if (/invoice/i.test(text)) return call("create_record", { entity: "invoice", data: { advertiserId: "Acme", amount: "1000" } });
  return { content: "Okay." };
}

let app, base;
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model: fakeModel, dataDir: await mkdtemp(path.join(tmpdir(), "copilot-data-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0)}`;
});
after(() => app.server.close());

let sid = 0;
async function chat(message) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: "Bearer finance-token", "content-type": "application/json", "x-copilot-key": DEMO_KEY, origin: base }, body: JSON.stringify({ message, sessionId: `g${++sid}` }) });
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
  const r = await chat("Create an invoice for Acme with the same amount as invoice 1023");
  assert.ok(r.pending, r.reply);
  assert.match(r.reply, /amount = \d+/);
});

test("helpers: number formats, words, language", () => {
  assert.deepEqual([...numbersIn("₹8,000 or 1.5 lakh or 2k, INV-1023")].sort((a, b) => a - b), [1.5, 2, 1023, 2000, 8000, 150000]);
  assert.ok(isGrounded(150000, "number", "budget 1.5 lakh"));
  assert.ok(!isGrounded("1000", "number", "Create an invoice for Acme Pvt Ltd"));
  assert.ok(isGrounded("Zed Shoes", "string", "create advertiser zed"));
  assert.ok(!isGrounded("Contoso", "string", "create advertiser zed"));
  assert.match(askMissing("create the invoice", ["amount"], "Create an invoice"), /^To create the invoice I also need: amount\./);
});
