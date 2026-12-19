// Strict "no answer found" (docs/specs/docs-answers.md step 8, unit test 5): a docs question with no gated hit gets a
// fixed reply in the user's language (en / hi / hinglish) with no chat-model call, and a handoff OFFER (never started);
// a docs reply without a valid citation is replaced (logged replaced_no_citation); replies without sources carry no
// [n] markers; analytics counts both; intent failure falls back to the "not sure" check for questions only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { createApp } from "../server.js";
import { handleMessage } from "../lib/copilot/agent.js";
import { parseIntent, intentMessages } from "../lib/copilot/intent.js";
import { setSearchThresholds } from "../lib/saas/knowledge.js";
setSearchThresholds({ minScore: 0.344, rankFloor: 0.02 });

const EN = "I couldn't find that in Acme's help docs. Want me to connect you with the team?";
const HI = "मुझे यह Acme के हेल्प डॉक्स में नहीं मिला। क्या मैं आपको टीम से जोड़ दूँ?";
const HINGLISH = "Mujhe yeh Acme ke help docs mein nahi mila. Kya main aapko team se connect kar doon?";

// message → intent reply (missing = the intent call fails)
const INTENTS = {
  "Do you integrate with Tally?": { kind: "question", language: "en" },
  "क्या आप टैली के साथ काम करते हैं?": { kind: "question", language: "hi", search_query_en: "Do you work with Tally?" },
  "Tally ke saath integration milta hai kya?": { kind: "question", language: "hinglish", search_query_en: "Is there a Tally integration?" },
  "Do you offer refunds?": { kind: "question", language: "en" },
  "Can I get my refunds?": { kind: "question", language: "en" },
  "show my invoices": { kind: "lookup", language: "en" },
  "What can you do?": { kind: "smalltalk", language: "en" },
  "Do you have a mobile app?": { kind: "lookup", language: "en" },
  "Export all my invoices to Excel": { kind: "action", is_action_request: true, language: "en" },
};
let app, base, admin, key, modelCalls = 0, reply = "";
before(async () => {
  const model = async () => { modelCalls++; return { content: reply }; };
  const intentModel = async (messages) => {
    const m = messages[1].content.split("Latest message: ")[1];
    if (!INTENTS[m]) throw new Error("intent down");
    return { content: JSON.stringify({ is_action_request: false, best_capability_id: null, confidence: 0.9, ...INTENTS[m] }) };
  };
  app = await createApp({ pgClient: newPg(), model, intentModel, dataDir: await mkdtemp(path.join(tmpdir(), "not-found-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  let cookie = "";
  admin = async (method, p, body) => { const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body && JSON.stringify(body) }); cookie ||= (r.headers.get("set-cookie") || "").split(";")[0]; return r.json(); };
  key = (await admin("POST", "/signup", { company: "Acme", email: "k@acme.test", password: "password-1" })).apiKey;
  await admin("POST", "/knowledge/sources", { type: "qa", question: "Do you offer refunds?", answer: "Yes, full refunds within 30 days of purchase.", wait: true });
  await admin("PATCH", "/settings", { allowedDomains: "127.0.0.1" });
});
after(() => app.server.close());
const chat = (message) => fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, "x-copilot-key": key },
  body: JSON.stringify({ message, sessionId: Math.random().toString(36) }) }).then((r) => r.json());
const lastLog = () => app.store.tenant(app.store.tenantIds()[0]).all("chatLogs").filter((l) => l.role === "assistant").at(-1);
const conversations = () => app.store.tenant(app.store.tenantIds()[0]).all("conversations");

test("intent language: en / hi / hinglish parsed; anything else → null (guessed from the script and words)", () => {
  for (const l of ["en", "hi", "hinglish"]) assert.equal(parseIntent(JSON.stringify({ is_action_request: false, language: l }), []).language, l);
  assert.equal(parseIntent(JSON.stringify({ is_action_request: false, language: "fr" }), []).language, null);
});

test("no gated hit: fixed reply in the user's language, no model call, handoff offered but never started, logged", async () => {
  for (const [message, text] of [["Do you integrate with Tally?", EN], ["क्या आप टैली के साथ काम करते हैं?", HI], ["Tally ke saath integration milta hai kya?", HINGLISH]]) {
    const calls = modelCalls;
    const r = await chat(message);
    assert.equal(r.reply, text, message);
    assert.equal(modelCalls, calls, "no chat-model call");
    assert.equal(r.handoffOffered, true); assert.equal(r.handoff, undefined); assert.deepEqual(r.sources, []);
    assert.deepEqual([lastLog().unanswered, lastLog().reason], [true, "no_docs_answer"]);
  }
  assert.ok(conversations().every((c) => !c.handoffAt && c.status !== "waiting"), "no conversation was handed off");
});

test("hits but the reply cites nothing valid: replaced by the fixed reply, logged replaced_no_citation", async () => {
  // Not supported by the hit (a faithful uncited reply is repaired instead: see the overlap test below)
  reply = "Refunds are handled by our billing team as fast as possible.";
  const r = await chat("Do you offer refunds?");
  assert.equal(r.reply, EN); assert.equal(r.handoffOffered, true); assert.deepEqual(r.sources, []);
  assert.deepEqual([lastLog().unanswered, lastLog().reason], [true, "replaced_no_citation"]);
  reply = "Refunds are handled by our billing team as fast as possible [9].";
  assert.equal((await chat("Do you offer refunds?")).reply, EN, "an out-of-range number is no citation");
});

test("markers: a valid citation stays, an invalid number is removed; replies without sources carry none", async () => {
  reply = "Full refunds within 30 days [1] [7].";
  const r = await chat("Can I get my refunds?");
  assert.equal(r.reply, "Full refunds within 30 days [1]."); assert.equal(r.sources.length, 1); assert.equal(r.handoffOffered, undefined);
  reply = "You have no invoices yet [2].";
  const l = await chat("show my invoices");
  assert.equal(l.reply, "You have no invoices yet."); assert.deepEqual(l.sources, []);
});

test("smalltalk ('What can you do?') is answered by the model, never the not-found reply", async () => {
  reply = "I can answer questions about Acme.";
  const calls = modelCalls;
  const r = await chat("What can you do?");
  assert.equal(r.reply, "I can answer questions about Acme."); assert.equal(modelCalls, calls + 1); assert.equal(r.handoffOffered, undefined);
});

test("intent call fails: a 'not sure' answer to a question → not-found reply (language guessed) + offer, no automatic handoff", async () => {
  reply = "I'm not sure about that.";
  const r = await chat("What is the weather on Mars?");
  assert.equal(r.reply, EN); assert.equal(r.handoffOffered, true); assert.equal(r.handoff, undefined);
  assert.equal((await chat("Mars par mausam kaisa hai?")).reply, HINGLISH);
  assert.equal((await chat("मंगल पर मौसम कैसा है?")).reply, HI);
  assert.equal(lastLog().reason, "no_docs_answer");
});

test("analytics counts docs not-found replies and replaced replies", async () => {
  const s = (await admin("GET", "/analytics")).summary;
  assert.equal(s.docsNotFound, 6); assert.equal(s.repliesReplaced, 2);
});

test("handoff turned off: the fixed reply has no offer sentence and no button", async () => {
  await admin("PATCH", "/settings", { handoffEnabled: false });
  const r = await chat("Do you integrate with Tally?");
  assert.equal(r.reply, "I couldn't find that in Acme's help docs."); assert.equal(r.handoffOffered, undefined);
  await admin("PATCH", "/settings", { handoffEnabled: true });
});

test("a docs question answered with a tool's result keeps the reply (citations only apply to the docs part)", async () => {
  const HIT = { chunkId: "c1", sourceId: "s1", sourceName: "Help", sourceType: "docs", title: "Plans", text: "Plans are listed under Billing.", score: 0.9 };
  let step = 0;
  const ctx = { apiSource: true, knowledge: { search: async () => [HIT], size: () => 1 },
    model: async () => (step++ ? { content: "You can create invoices and contacts." } : { content: "", tool_calls: [{ id: "a", function: { name: "get_capabilities", arguments: {} } }] }),
    intentModel: async () => ({ content: JSON.stringify({ kind: "question", language: "en", is_action_request: false, best_capability_id: null, confidence: 0.9 }) }),
    manifest: { app: { name: "Acme" }, entities: {} }, tenant: { name: "Acme" }, user: { authenticated: true, id: "u1", name: "Asha" }, cache: new Map(), audit: { log: async () => {} }, settings: {} };
  const out = await handleMessage({ session: { history: [] }, message: "Which records can I create?", ctx });
  assert.equal(out.reply, "You can create invoices and contacts."); assert.equal(out.notFound, undefined);
});

// ---- DC-17 fixes: "Do you / Does it / Can I / Is there" about the product is a question; "not sure" never hands off by itself ----
test("intent prompt: product questions ('Do you…', 'Does it…', 'Can I…', 'Is there…') are kind question, not lookup", () => {
  const sys = intentMessages("Do you integrate with Tally?", [])[0].content;
  assert.match(sys, /"lookup" = .*the user's OWN records/);
  for (const w of ["Do you", "Does it", "Can I", "Is there"]) assert.ok(sys.includes(`"${w}`), w);
});

test("'not sure' to a non-action message with no tool run → not-found reply + offer whatever the kind (lookup too); actions still hand off", async () => {
  reply = "I'm not sure about that.";
  const calls = modelCalls;
  const r = await chat("Do you have a mobile app?");
  assert.equal(modelCalls, calls + 1, "a lookup runs the model");
  assert.equal(r.reply, EN); assert.equal(r.handoffOffered, true); assert.equal(r.handoff, undefined);
  assert.deepEqual([lastLog().unanswered, lastLog().reason], [true, "no_docs_answer"]);
  const act = await chat("Export all my invoices to Excel");
  assert.match(act.reply, /^I'm not sure about that\./); assert.equal(act.handoff?.status, "waiting", "a request to act still hands off (ai_unsure)");
});

// ---- DC-19 fix: a faithful answer that forgot [n] gets the citation (strict word overlap), anything else is replaced ----
test("uncited reply copied from one dominant hit gets [n] (cited_by_overlap); a number or name not in the hit → replaced", async () => {
  reply = "Yes, we give full refunds within 30 days of purchase.";
  const r = await chat("Do you offer refunds?");
  assert.equal(r.reply, "Yes, we give full refunds within 30 days of purchase. [1]"); assert.equal(r.sources.length, 1); assert.equal(r.handoffOffered, undefined);
  assert.equal(lastLog().citation, "cited_by_overlap"); assert.equal(lastLog().unanswered, false);
  for (const wrong of ["Yes, we give full refunds within 60 days of purchase.", "Yes, Stripe gives full refunds within 30 days of purchase."]) {
    reply = wrong;
    const x = await chat("Do you offer refunds?");
    assert.equal(x.reply, EN, wrong); assert.equal(lastLog().reason, "replaced_no_citation");
  }
  reply = "Our office dogs are friendly and love long walks.";
  assert.equal((await chat("Do you offer refunds?")).reply, EN, "little overlap with any hit → replaced");
  const s = (await admin("GET", "/analytics")).summary;
  assert.equal(s.citedByOverlap, 1);
});

test("overlap repair needs one clearly dominant hit: two equally matching hits → replaced", async () => {
  const H = (id, title) => ({ chunkId: id, sourceId: id, sourceName: "Help", sourceType: "docs", title, text: "Open Invoices and click New invoice, then Save.", score: 0.9 });
  const ctx = { apiSource: true, knowledge: { search: async () => [H("a", "Creating an invoice"), H("b", "Invoices")], size: () => 1 },
    model: async () => ({ content: "Open Invoices and click New invoice, then Save." }),
    intentModel: async () => ({ content: JSON.stringify({ kind: "question", language: "en", is_action_request: false, best_capability_id: null, confidence: 0.9 }) }),
    manifest: { app: { name: "Acme" }, entities: {} }, tenant: { name: "Acme" }, user: { authenticated: true, id: "u1", name: "Asha" }, cache: new Map(), audit: { log: async () => {} }, settings: {} };
  const out = await handleMessage({ session: { history: [] }, message: "How do I create an invoice?", ctx });
  assert.deepEqual(out.notFound, { reason: "replaced_no_citation" });
});
