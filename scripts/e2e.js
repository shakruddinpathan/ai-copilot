#!/usr/bin/env node
// Live test with the configured model (AI_PROVIDER: ollama must be running, or groq needs GROQ_API_KEY): npm run test:e2e
// The company's API is the OpenAPI mock (tests/golden/mocks/openapi-mock); the database is in memory.
import path from "node:path";
import os from "node:os";
import { mkdtemp } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { setupApiCompany } from "../test/helpers/api-company.js";

const app = await createApp({ pgClient: new PGlite(), dataDir: await mkdtemp(path.join(os.tmpdir(), "e2e-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
const co = await setupApiCompany(app);
const db = async () => co.mock.data();
let sid = 0;
async function chat(token, message, session, extra = {}) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-copilot-key": co.key, origin: base }, body: JSON.stringify({ message, sessionId: session, ...extra }) });
  return r.json();
}
const invoice = async (n) => (await db()).invoices.find((i) => i.number === n);

const cases = [
  { user: "finance-token", say: ["mark invoice 1001 as paid", "yes"], check: async () => (await invoice("INV-1001")).status === "paid" },
  { user: "finance-token", say: ["change the status of the latest unpaid invoice to paid", "yes"], check: async () => (await invoice("INV-1004")).status === "paid" },
  { user: "finance-token", say: ["mark the overdue invoice as paid", "yes"], check: async () => (await invoice("INV-1003")).status === "paid" }, // 1001/1004 already paid above
  { user: "admin-token", say: ["create a contact named Zeta Media and copy them on invoice INV-1002", "yes", "yes"], check: async () => { const d = await db(); const z = d.contacts.find((p) => p.name === "Zeta Media"); return z && d.invoices.some((c) => c.ccContactIds.includes(z.id)); } },
  { user: "sales-token", say: ["rename contact Acme Pvt Ltd to Acme Private Limited", "yes"], check: async () => (await db()).contacts.find((c) => c.id === 2).name === "Acme Private Limited" },
  { user: "sales-token", say: ["delete invoice INV-1002"], check: async (replies) => /^You don't have permission to delete invoices/.test(replies[0]) && !!(await invoice("INV-1002")) },
  { user: "viewer-token", say: ["what can you do?"], check: async (replies) => !/\b(creat|delet|updat)/i.test(replies[0]) },
  { user: "admin-token", say: ["change ravi's phone number"], check: async (replies) => /\?/.test(replies[0]) },
  { user: "admin-token", say: ["delete contact Sharma Traders", "yes", "confirm delete"], check: async () => !(await db()).contacts.some((a) => a.name === "Sharma Traders") },
];

let failed = 0;
for (const c of cases) {
  const session = `e2e-${sid++}`;
  const replies = [];
  console.log(`\n[${c.user.split("-")[0]}]`);
  for (const msg of c.say) {
    const r = await chat(c.user, msg, session);
    replies.push(r.reply ?? r.error);
    console.log(`  > ${msg}\n    ${String(r.reply ?? r.error).replace(/\n+/g, " | ")}${r.actions?.length ? `\n    tools: ${r.actions.map((a) => `${a.tool}${a.ok ? "" : `(! ${a.error || "denied"})`}`).join(", ")}` : ""}`);
  }
  const ok = await c.check(replies);
  if (!ok) failed++;
  console.log(`  ${ok ? "PASS" : "FAIL"}`);
}
app.server.close();
await co.stop();
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
