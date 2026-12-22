// Postgres storage (used on Vercel): two app instances share one database, like two serverless function
// instances. Uses PGlite (Postgres in-process) so no server is needed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { withCheck } from "./helpers/check-model.js";
import { createApp } from "../server.js";
import { createPgStore } from "../lib/saas/pg-store.js";

let pg, A, B, baseA, baseB;
const model = withCheck(async (messages) => ({ content: /refund/i.test(messages.at(-1).content) ? "I'm not sure about that." : "Sure, happy to help [1]." }));
before(async () => {
  pg = newPg();
  const opts = async () => ({ model, pgClient: pg, multiInstance: true, dataDir: await mkdtemp(path.join(tmpdir(), "pg-")) });
  A = await createApp(await opts()); B = await createApp(await opts());
  baseA = `http://127.0.0.1:${await A.listen(0, "127.0.0.1")}`; baseB = `http://127.0.0.1:${await B.listen(0, "127.0.0.1")}`;
});
after(async () => { A.server.close(); B.server.close(); await pg.close(); });

function client(base) {
  let cookie = "";
  const call = async (method, p, body) => {
    const r = await fetch(base() + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
  call.cookie = () => cookie;
  call.on = (b) => { base = b; return call; };
  return call;
}

test("store: rows, updates and deletes reach other instances; data survives a cold start", async () => {
  const s1 = await createPgStore(pg), s2 = await createPgStore(pg);
  const t = s1.createTenant({ name: "Acme", slug: "acme-pg" });
  const row = s1.tenant(t.id).insert("settings", { brandColor: "#111111" });
  await s1.flush();
  await s2.pull();
  assert.equal(s2.tenant(t.id).get("settings").brandColor, "#111111");
  s2.tenant(t.id).update("settings", { id: row.id }, { brandColor: "#222222" });
  await s2.flush(); await s1.pull();
  assert.equal(s1.tenant(t.id).get("settings").brandColor, "#222222");
  s1.tenant(t.id).remove("settings", { id: row.id });
  await s1.flush(); await s2.pull();
  assert.equal(s2.tenant(t.id).get("settings"), null);
  const cold = await createPgStore(pg);
  assert.ok(cold.findTenantBySlug("acme-pg"));
  assert.equal(cold.tenant(t.id).get("settings"), null);
});

test("store: remove + re-insert with the same unique key in one flush (new id, same capability_id)", async () => {
  const s = await createPgStore(pg);
  const t = s.createTenant({ name: "Reinsert", slug: "reinsert-pg" });
  const db = s.tenant(t.id);
  const old = db.insert("aiActionSettings", { capabilityId: "openapi:invoice.create", enabled: false });
  await s.flush();
  db.remove("aiActionSettings");
  const fresh = db.insert("aiActionSettings", { capabilityId: "openapi:invoice.create", enabled: true });
  assert.notEqual(fresh.id, old.id);
  await s.flush(); // used to fail: ai_action_settings_capability unique index
  const cold = await createPgStore(pg);
  const rows = cold.tenant(t.id).all("aiActionSettings");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, fresh.id);
  assert.equal(rows[0].enabled, true);
});

test("admin login, chat sessions and handoff work across instances", async () => {
  let base = () => baseA;
  const admin = client(() => base());
  const signup = await admin("POST", "/signup", { company: "Initech", email: "o@initech.test", password: "password-1" });
  assert.equal(signup.status, 201);
  const key = signup.body.apiKey;
  base = () => baseB; // the next request lands on another instance
  assert.equal((await admin("GET", "/me")).body.tenant.name, "Initech", "session cookie works on B");
  await admin("PATCH", "/settings", { allowedDomains: "127.0.0.1" });
  const src = await admin("POST", "/knowledge/sources", { type: "qa", question: "Opening hours?", answer: "9 to 5.", wait: true });
  assert.equal(src.body.status, "ready");

  const chat = (b, message) => fetch(b + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: b, "x-copilot-key": key }, body: JSON.stringify({ message, sessionId: "s1" }) }).then((r) => r.json());
  assert.equal((await chat(baseA, "What are your opening hours?")).reply, "Sure, happy to help. [1]", "A sees B's settings and knowledge");

  // Live inbox on B (polling stream) sees a handoff that happens on A
  const ctl = new AbortController();
  const stream = await fetch(baseB + "/admin/api/inbox/stream", { headers: { cookie: admin.cookie() }, signal: ctl.signal });
  const reader = stream.body.getReader();
  const h = await chat(baseA, "Refund my last order");
  assert.equal(h.handoff.status, "waiting");
  let text = "";
  const deadline = Date.now() + 8000;
  while (!/"status":"waiting"/.test(text) && Date.now() < deadline) text += new TextDecoder().decode((await reader.read()).value);
  ctl.abort();
  assert.match(text, /event: conversation/);
  assert.match(text, /"status":"waiting"/);

  const list = (await admin("GET", "/inbox?status=waiting")).body;
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].handoffReason, "ai_unsure");
  // The visitor (on A) follows the conversation with the handoff token; a teammate replies on B
  await admin("POST", `/inbox/${h.handoff.conversationId}/reply`, { text: "Hi, Sam here." });
  const msgs = await fetch(`${baseA}/copilot/messages?conversationId=${h.handoff.conversationId}&token=${encodeURIComponent(h.handoff.token)}&key=${key}`, { headers: { origin: baseA } }).then((r) => r.json());
  assert.equal(msgs.status, "human");
  assert.ok(msgs.messages.some((m) => m.text === "Hi, Sam here."));

  // Logging out on A ends the session everywhere
  base = () => baseA;
  await admin("POST", "/logout", {});
  base = () => baseB;
  assert.equal((await admin("GET", "/me")).status, 401);
});
