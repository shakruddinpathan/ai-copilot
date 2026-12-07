#!/usr/bin/env node
// Live test with the configured model (AI_PROVIDER: ollama must be running, or groq needs GROQ_API_KEY): npm run test:e2e
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server.js";

const app = await createApp({ auditFile: path.join(await mkdtemp(path.join(tmpdir(), "e2e-")), "audit.log") });
const base = `http://127.0.0.1:${await app.listen(0)}`;
const db = async () => (await fetch(`${base}/panel-data`)).json();
let sid = 0;
async function chat(token, message, session, extra = {}) {
  const r = await fetch(`${base}/copilot/chat`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ message, sessionId: session, ...extra }) });
  return r.json();
}

const cases = [
  { user: "finance-token", say: ["mark invoice 1023 as paid", "yes"], check: async () => (await db()).invoices.find((i) => i.number === "INV-1023").status === "paid" },
  { user: "finance-token", say: ["change the status of the latest unpaid invoice to paid", "yes"], check: async () => (await db()).invoices.find((i) => i.number === "INV-1024").status === "paid" },
  { user: "finance-token", say: ["change the latest unpaid invoice to paid", "yes"], check: async () => (await db()).invoices.find((i) => i.number === "INV-1022").status === "paid" }, // 1023/1024 already paid above
  { user: "admin-token", say: ["create a publisher named Zeta Media and assign it to campaign Summer Sale", "yes", "yes"], check: async () => { const d = await db(); const z = d.publishers.find((p) => p.name === "Zeta Media"); return z && d.campaigns.some((c) => c.publisherIds.includes(z.id)); } },
  { user: "manager-token", say: ["rename campaign Summer Sale to Winter Sale", "yes"], check: async () => (await db()).campaigns.find((c) => c.id === 2).name === "Winter Sale" },
  { user: "manager-token", say: ["delete publisher ABC"], check: async (replies) => replies[0] === "You don't have permission to delete publishers." && (await db()).publishers.some((p) => p.name === "ABC Media") },
  { user: "viewer-token", say: ["what can you do?"], check: async (replies) => !/\b(creat|delet|updat)/i.test(replies[0]) },
  { user: "admin-token", say: ["pause the campaign"], check: async (replies) => /\?/.test(replies[0]) },
  { user: "admin-token", say: ["delete advertiser Nykaa", "yes", "confirm delete"], check: async () => !(await db()).advertisers.some((a) => a.name === "Nykaa") },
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
console.log(`\n${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
