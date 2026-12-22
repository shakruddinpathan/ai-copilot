// Admin tools for docs answers (docs/specs/docs-answers.md step 10): test questions (real docs path, nothing logged,
// owner only, capped per company), "Add answer" on unanswered questions (owner only, personal-data warning, "Answer
// added" / "Still unanswered"), and source cards with a plain failure reason instead of the raw error.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { withCheck } from "./helpers/check-model.js";
import { createApp } from "../server.js";
import { setSearchThresholds, failedReason, adminSource } from "../lib/saas/knowledge.js";
import { personalDataIn } from "../lib/saas/personal-data.js";
import { DEFAULT_LIMITS } from "../lib/saas/rate-limit.js";
setSearchThresholds({ minScore: 0.344, rankFloor: 0.02 });

const LIMITS = { chatPerClient: { limit: 1000, windowMs: 60_000 }, authPerIp: { limit: 1000, windowMs: 60_000 }, testQuestionPerHour: { limit: 6, windowMs: 3_600_000 }, testQuestionPerDay: { limit: 8, windowMs: 86_400_000 } };
let app, base, modelCalls = 0, reply = "", acme, agent, globex, key;
const client = () => {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json(), headers: r.headers };
  };
};
before(async () => {
  const model = async () => { modelCalls++; return { content: reply }; };
  const intentModel = async () => ({ content: JSON.stringify({ kind: "question", language: "en", is_action_request: false, best_capability_id: null, confidence: 0.9 }) });
  app = await createApp({ pgClient: newPg(), model: withCheck(model), intentModel, dataDir: await mkdtemp(path.join(tmpdir(), "kn-admin-")), rateLimits: LIMITS });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  acme = client(); agent = client(); globex = client();
  key = (await acme("POST", "/signup", { company: "Acme", email: "o@acme.test", password: "password-1" })).body.apiKey;
  await globex("POST", "/signup", { company: "Globex", email: "o@globex.test", password: "password-2" });
  await acme("PATCH", "/settings", { allowedDomains: "127.0.0.1" });
  await acme("POST", "/team", { email: "agent@acme.test", name: "Agent", password: "password-3" });
  assert.equal((await agent("POST", "/login", { email: "agent@acme.test", password: "password-3" })).status, 200);
  await acme("POST", "/knowledge/sources", { type: "qa", question: "Do you offer refunds?", answer: "Yes, full refunds within 30 days of purchase.", wait: true });
  await globex("POST", "/knowledge/sources", { type: "qa", question: "What is the Zephyr plan price?", answer: "The Zephyr plan costs 99 dollars.", wait: true });
});
after(() => app.server.close());
const tenantOf = async (c) => app.store.tenant((await c("GET", "/me")).body.tenant.id);
const chat = (message) => fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, "x-copilot-key": key }, body: JSON.stringify({ message, sessionId: Math.random().toString(36) }) }).then((r) => r.json());
const row = async (re) => (await acme("GET", "/analytics")).body.unansweredQuestions.find((q) => re.test(q.question));

test("personal data is spotted (email, phone, order/invoice number); ordinary questions are not", () => {
  for (const [t, kinds] of [["Why was asha@example.com charged?", ["email"]], ["Call me on +91 98765 43210", ["phone"]], ["mera number ९८७६५४३२१० hai", ["phone"]], ["Where is order 48213?", ["record"]],
    ["Status of INV-1001?", ["record"]], ["invoice no. 2024/113 is wrong", ["record"]], ["Order #5521 for a@b.co", ["email", "record"]]]) assert.deepEqual(personalDataIn(t), kinds, t);
  for (const t of ["Do you offer refunds?", "How do I create an invoice?", "Can I get a refund within 30 days?", "Is there an event on 2026-01-31?", "Is the plan ₹10,00,000 a year?", "How do I order 2 items?", "How do I add an invoice number?", "", null]) assert.deepEqual(personalDataIn(t), [], String(t));
});

test("default caps: 30 an hour and 100 a day per company", () => {
  assert.equal(DEFAULT_LIMITS.testQuestionPerHour.limit, 30); assert.equal(DEFAULT_LIMITS.testQuestionPerHour.windowMs, 3_600_000);
  assert.equal(DEFAULT_LIMITS.testQuestionPerDay.limit, 100); assert.equal(DEFAULT_LIMITS.testQuestionPerDay.windowMs, 86_400_000);
});

test("owner only: an agent gets 403 for test questions and Add answer, and nothing is run or saved", async () => {
  const db = await tenantOf(acme), sources = db.all("knowledgeSources").length, calls = modelCalls;
  const t = await agent("POST", "/knowledge/test", { question: "Do you offer refunds?" });
  assert.equal(t.status, 403); assert.match(t.body.error, /owner/);
  const a = await agent("POST", "/analytics/answers", { key: "a".repeat(64), question: "Q?", answer: "A." });
  assert.equal(a.status, 403); assert.match(a.body.error, /owner/);
  assert.equal(modelCalls, calls); assert.equal(db.all("knowledgeSources").length, sources);
  assert.equal((await client()("POST", "/knowledge/test", { question: "x" })).status, 401);
});

test("test question: covered → hits with scores + answer + sources; uncovered → not found with no model call; nothing logged; tenant only; capped", async () => {
  const db = await tenantOf(acme), count = () => ["chatLogs", "conversations", "messages", "chatSessions", "emails"].map((t) => db.all(t).length), before = count();
  assert.equal((await acme("POST", "/knowledge/test", { question: "  " })).status, 422, "not counted against the cap");
  reply = "Full refunds within 30 days of purchase [1].";
  const r = (await acme("POST", "/knowledge/test", { question: "Do you offer refunds?" })).body;
  assert.equal(r.answer.reply, "Full refunds within 30 days of purchase. [1]"); assert.equal(r.answer.checkFailed, false); assert.deepEqual(r.answer.sources.map((s) => [s.n, s.title]), [[1, "Do you offer refunds?"]]); assert.equal(r.answer.notFound, null);
  assert.equal(r.intent.kind, "question"); assert.equal(typeof r.thresholds.similarity, "number");
  assert.equal(r.hits[0].n, 1); assert.ok(["similarity", "keyword"].includes(r.hits[0].passedBy));
  for (const f of ["similarity", "rank", "coverage", "fused"]) assert.equal(typeof r.hits[0][f], "number", f);
  let calls = modelCalls;
  const off = (await acme("POST", "/knowledge/test", { question: "What is the weather on Mars?" })).body; // nothing passes even the low floor
  assert.equal(off.answer.notFound, "no_docs_answer"); assert.deepEqual(off.hits, []); assert.equal(modelCalls, calls, "no model call");
  reply = "I'm not sure about that."; // the check finds no answer on the pages it gets
  const n = (await acme("POST", "/knowledge/test", { question: "What is the Zephyr plan price?" })).body; // another company's document
  assert.equal(n.answer.notFound, "no_docs_answer"); assert.match(n.answer.reply, /couldn't find that in Acme's help docs/);
  assert.ok(n.nearMisses.length <= 3 && n.nearMisses.every((h) => h.missReason)); assert.doesNotMatch(JSON.stringify(n), /99 dollars/);
  assert.deepEqual(count(), before, "no log, conversation, session or email rows");
  // Only the admin API's general audit row (who called the route, field names), without the question
  const audit = db.all("auditLog").filter((x) => x.action === "POST /knowledge/test");
  assert.ok(audit.length && audit.every((x) => x.actorEmail && !/Zephyr|refunds/.test(JSON.stringify(x))));
  // 3 used; the hourly cap (6) then answers 429 for this company only
  for (let i = 0; i < 3; i++) assert.equal((await acme("POST", "/knowledge/test", { question: "Do you offer refunds?" })).status, 200);
  const over = await acme("POST", "/knowledge/test", { question: "Do you offer refunds?" });
  assert.equal(over.status, 429); assert.match(over.body.error, /hour/); assert.ok(over.headers.get("retry-after"));
  assert.equal((await globex("POST", "/knowledge/test", { question: "What is the Zephyr plan price?" })).status, 200, "another company is not affected");
});

test("Add answer: reworded question saved, the chat then answers from it; the row says Answer added, then Still unanswered", async () => {
  await chat("Do you integrate with Tally?");
  const q = await row(/Tally/);
  assert.equal(q.state, "open"); assert.equal(q.reason, "no_docs_answer"); assert.deepEqual(q.personal, []);
  assert.equal((await acme("POST", "/analytics/answers", { key: "nope", question: "Q?", answer: "A." })).status, 422);
  assert.equal((await acme("POST", "/analytics/answers", { key: q.key, question: "Q?", answer: " " })).status, 422);
  const add = await acme("POST", "/analytics/answers", { key: q.key, question: "Do you integrate with Tally accounting software?", answer: "Yes, Tally sync is under Settings, Integrations.", wait: true });
  assert.equal(add.status, 201); assert.equal(add.body.status, "ready");
  const after = await row(/Tally/);
  assert.equal(after.state, "answered", "matched although the question was reworded"); assert.ok(after.answerAddedAt);
  reply = "Yes, Tally sync is under Settings, Integrations [1].";
  const c = await chat("Do you integrate with Tally?");
  assert.equal(c.reply, "Yes, Tally sync is under Settings, Integrations. [1]"); assert.equal(c.sources[0].sourceType, "qa");
  assert.equal((await row(/Tally/)).state, "answered", "answered now, so not a new miss");
  // Missed again after the Q&A was added
  reply = "Our partners take care of many things.";
  await chat("do you integrate with tally");
  const still = await row(/tally/i);
  assert.equal(still.state, "still"); assert.equal(still.reason, "answer_not_verified"); assert.equal(still.count, 2);
  // A new answer after that miss
  await acme("POST", "/analytics/answers", { key: still.key, question: "Tally integration?", answer: "Yes, see Settings, Integrations.", wait: true });
  assert.equal((await row(/tally/i)).state, "answered");
});

test("Add answer warns about personal data until acknowledged; the original wording is not copied into the Q&A", async () => {
  await chat("Why is order 48213 for asha@example.com late?");
  const q = await row(/48213/);
  assert.deepEqual(q.personal, ["email", "record"]);
  const db = await tenantOf(acme), n = db.all("knowledgeSources").length;
  const w = await acme("POST", "/analytics/answers", { key: q.key, question: q.question, answer: "Orders take 5 days." });
  assert.equal(w.status, 409); assert.match(w.body.error, /email address and an order or invoice number.*other customers/); assert.deepEqual(w.body.personalData, { question: ["email", "record"], answer: [] });
  assert.equal(db.all("knowledgeSources").length, n, "not saved");
  assert.equal((await acme("POST", "/analytics/answers", { key: q.key, question: "Why is my order late?", answer: "Orders take 5 days.", wait: true })).status, 201, "reworded: no warning");
  assert.doesNotMatch(JSON.stringify(db.all("knowledgeSources")), /48213|asha@/);
  assert.equal((await row(/48213/)).state, "answered");
  // Kept on purpose (e.g. the company's public address)
  assert.equal((await acme("POST", "/analytics/answers", { key: q.key, question: "How do I reach support?", answer: "Mail help@acme.test.", acknowledgePersonalData: true, wait: true })).status, 201);
  // The open Q&A route can't claim a row
  await acme("POST", "/knowledge/sources", { type: "qa", question: "Other?", answer: "Other.", answersKey: q.key, wait: true });
  assert.ok(!db.all("knowledgeSources", { question: "Other?" })[0].answersKey);
});

test("source card: a plain failure reason, never the raw error; queued; the embedder and whether it is current", async () => {
  const db = await tenantOf(acme), raw = "connect ECONNREFUSED 10.0.0.5:5432 key sk-123";
  const f = (o) => failedReason({ status: "failed", error: raw, ...o });
  assert.match(f({ failedPhase: "index", errorCode: "rate_limited" }), /busy or out of quota/);
  assert.match(f({ failedPhase: "fetch", errorCode: "robots" }), /robots\.txt/); assert.match(f({ failedPhase: "fetch", errorCode: "no_pages" }), /No readable pages/);
  assert.match(f({ failedPhase: "fetch", errorCode: "unreachable_site" }), /couldn't be reached/); assert.match(f({ failedPhase: "fetch" }), /^Indexing failed\. Try Re-sync/);
  assert.equal(failedReason({ status: "ready" }), null); assert.equal(adminSource(null), null);
  const bad = db.insert("knowledgeSources", { type: "website", name: "Site", urls: ["https://x.test/"], status: "failed", error: raw, errorCode: "ECONNREFUSED", failedPhase: "fetch", failures: 4, retryAt: null });
  const res = await acme("GET", "/knowledge");
  assert.doesNotMatch(JSON.stringify(res.body), /ECONNREFUSED|sk-123/);
  const s = res.body.sources.find((x) => x.id === bad.id), ok = res.body.sources.find((x) => x.name === "Do you offer refunds?");
  assert.match(s.failedReason, /^Indexing failed/); assert.equal(s.embedderCurrent, null);
  assert.equal(ok.embedderId, res.body.embedModel); assert.equal(ok.embedderCurrent, true);
});
