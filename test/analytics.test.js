// Analytics: range parsing, resolution/handoff rates, actions, most asked + unanswered questions, API + tenant isolation.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { createApp } from "../server.js";
import { parseRange, compute, normalizeQuestion } from "../lib/saas/analytics.js";

test("parses date ranges", () => {
  const now = Date.parse("2026-03-10T15:00:00Z");
  assert.deepEqual(parseRange({}, now).from, "2026-02-09");
  assert.equal(parseRange({}, now).days, 30);
  assert.equal(parseRange({ from: "2026-03-01", to: "2026-03-01" }, now).days, 1);
  assert.throws(() => parseRange({ from: "2026-03-05", to: "2026-03-01" }), /on or before/);
  assert.throws(() => parseRange({ from: "03/01/2026" }), /Dates must look like/);
  assert.throws(() => parseRange({ from: "2024-01-01", to: "2026-01-01" }), /at most/);
  assert.equal(normalizeQuestion("  How do I RESET my password?! "), "how do i reset my password");
});

let app, base;
before(async () => {
  const model = async (messages) => ({ content: /moon|refund/i.test(messages.at(-1).content) ? "I'm not sure about that." : "Sure, happy to help." });
  app = await createApp({ pgClient: newPg(), model, dataDir: await mkdtemp(path.join(tmpdir(), "analytics-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
});
after(() => app.server.close());

function client() {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
}

test("reports conversations, rates, actions and questions for the tenant only", async () => {
  const owner = client(), other = client();
  const key = (await owner("POST", "/signup", { company: "Acme", email: "a@acme.test", password: "password-1" })).body.apiKey;
  await other("POST", "/signup", { company: "Globex", email: "g@globex.test", password: "password-2" });
  await owner("PATCH", "/settings", { allowedDomains: "127.0.0.1" });
  await owner("POST", "/knowledge/sources", { type: "qa", question: "Opening hours?", answer: "9 to 5.", wait: true });
  const chat = (message, sessionId) => fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, "x-copilot-key": key }, body: JSON.stringify({ message, sessionId }) }).then((r) => r.json());

  await chat("What are your opening hours?", "s1");
  await chat("thanks!", "s1");                              // AI resolved
  await chat("what are your opening hours", "s2");          // same question, different wording
  await chat("Can I talk to a human?", "s3");               // handoff, user asked
  await chat("How do I get a refund?", "s4");               // AI unsure about a question -> unanswered, a person offered (not handed off)
  await chat("hello", "s5");                                // small talk, not a question

  const me = (await owner("GET", "/me")).body;
  const db = app.store.tenant(me.tenant.id);
  db.insert("auditLog", { time: new Date().toISOString(), kind: "copilot", action: "create", entity: "invoices", status: "success" });
  db.insert("auditLog", { time: new Date().toISOString(), kind: "copilot", action: "create", entity: "invoices", status: "failed" });
  db.insert("auditLog", { time: new Date().toISOString(), kind: "copilot", channel: "playground", action: "create", entity: "invoices", status: "success" });

  const r = await owner("GET", "/analytics");
  assert.equal(r.status, 200);
  const s = r.body.summary;
  assert.equal(s.conversations, 5);
  assert.equal(s.aiResolved, 1); assert.equal(s.aiResolutionRate, 20);
  assert.equal(s.handoffs, 1); assert.equal(s.handoffRate, 20);
  assert.equal(s.actions, 1, "only successful real-user actions count");
  assert.equal(r.body.daily.length, 30);
  assert.equal(r.body.daily.at(-1).conversations, 5);
  assert.equal(r.body.topQuestions[0].count, 2);
  assert.match(r.body.topQuestions[0].question, /opening hours/i);
  assert.ok(!r.body.topQuestions.some((q) => /hello|human|thanks/i.test(q.question)), "small talk is not a question");
  assert.deepEqual(r.body.unansweredQuestions.map((q) => q.question), ["How do I get a refund?"]);
  assert.deepEqual(r.body.handoffReasons.map((x) => x.reason).sort(), ["user_asked"]);
  assert.deepEqual(r.body.topActions, [{ action: "create invoices", count: 1 }]);

  const past = await owner("GET", "/analytics?from=2025-01-01&to=2025-01-31");
  assert.equal(past.body.summary.conversations, 0);
  assert.equal(past.body.summary.aiResolutionRate, 0);
  assert.equal((await owner("GET", "/analytics?from=2025-02-01&to=2025-01-01")).status, 422);

  const g = (await other("GET", "/analytics")).body.summary;
  assert.equal(g.conversations, 0); assert.equal(g.questions, 0);
  assert.equal((await fetch(base + "/admin/api/analytics")).status, 401);
});

test("compute falls back to reply text for logs without the unanswered flag", async () => {
  const owner = client();
  await owner("POST", "/signup", { company: "Initech", email: "i@initech.test", password: "password-3" });
  const db = app.store.tenant((await owner("GET", "/me")).body.tenant.id);
  db.insert("chatLogs", { sessionId: "x", role: "user", text: "Do you ship to Mars?" });
  db.insert("chatLogs", { sessionId: "x", role: "assistant", text: "I don't know that." });
  assert.equal(compute(db).unansweredQuestions[0].question, "Do you ship to Mars?");
});
