// Intent kind + English search rewrite (docs/specs/docs-answers.md step 7): parsing, how-to questions answered from the
// docs (no role refusal, a one-line role note, no tools at all; unknown intent: read tools, writes blocked at execution), the rewrite passed to
// search, anonymous visitors (intent only within the per-visitor and per-company limits), fallback when intent fails.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { withCheck } from "./helpers/check-model.js";
import { createApp } from "../server.js";
import { handleMessage } from "../lib/copilot/agent.js";
import { parseIntent, checkIntent, intentMessages } from "../lib/copilot/intent.js";

const CANDS = [
  { id: "api:contacts.list", allowed: true, action: "list contacts", text: "list contacts" },
  { id: "api:contacts.delete", allowed: false, action: "delete contact", text: "delete contact" },
];
const HIT = { chunkId: "c1", sourceId: "s1", sourceName: "Help", sourceType: "docs", title: "Deleting a contact", url: "https://help.example/delete-contact", text: "Open the contact, click More, then Delete.", score: 0.9 };
const fakeKnowledge = (hits = [HIT]) => { const calls = []; return { calls, search: async (q, o) => { calls.push({ q, rewrite: o?.rewrite ?? null }); return hits; }, size: () => 1 }; };
const intentJson = (o) => JSON.stringify({ is_action_request: false, best_capability_id: null, confidence: 0.9, ...o });
function ctxOf({ intent, model, knowledge = fakeKnowledge(), user = { authenticated: true, id: "u1", name: "Asha", role: "agent" }, mcp = null, http, anonIntentAllowed, intentCalls = [] } = {}) {
  return {
    apiSource: true, mcp, knowledge, anonIntentAllowed, model: withCheck(model || (async () => ({ content: "Open the contact, click More, then Delete [1]." }))),
    intentModel: async (messages) => { intentCalls.push(messages); if (intent instanceof Error) throw intent; return { content: typeof intent === "string" ? intent : intentJson(intent) }; },
    manifest: { app: { name: "Acme" }, entities: { contacts: { label: "contact", fields: { name: { type: "string" } }, actions: { list: { kind: "list", method: "GET", path: "/contacts" }, create: { kind: "create", method: "POST", path: "/contacts" } } } } },
    apiDenied: [{ entity: "contacts", action: "delete", phrase: "delete contact" }],
    tenant: { name: "Acme" }, user, http: http || (async () => { throw new Error("no host call expected"); }), cache: new Map(), audit: { log: async () => {} }, settings: {},
  };
}

test("parse: kind and search_query_en; unknown kind derived; rewrite one line, ≤ 200 chars, dropped when empty or a copy", async () => {
  const p = parseIntent(intentJson({ kind: "question", best_capability_id: "api:contacts.delete", search_query_en: " how to\n delete a contact " }), CANDS);
  assert.equal(p.kind, "question"); assert.equal(p.isAction, false); assert.equal(p.rewrite, "how to delete a contact");
  assert.equal(parseIntent(intentJson({ is_action_request: true, kind: "weird" }), CANDS).kind, "action");
  assert.equal(parseIntent(intentJson({ best_capability_id: "api:contacts.list" }), CANDS).kind, "lookup", "no kind + a capability + not an action = lookup");
  assert.equal(parseIntent(intentJson({}), CANDS).kind, "question");
  assert.equal(parseIntent(intentJson({ kind: "action" }), CANDS).isAction, true, "kind wins over is_action_request");
  assert.equal(parseIntent(intentJson({ kind: "question", search_query_en: "x".repeat(500) }), CANDS).rewrite.length, 200);
  assert.equal(parseIntent(intentJson({ kind: "smalltalk", search_query_en: "hello" }), CANDS).rewrite, null);
  for (const q of [null, "", "  ", 42]) assert.equal(parseIntent(intentJson({ kind: "question", search_query_en: q }), CANDS).rewrite, null);
  const model = async () => ({ content: intentJson({ kind: "question", search_query_en: "Refund Policy?" }) });
  assert.equal((await checkIntent({ model, message: "refund policy?", candidates: CANDS })).rewrite, null, "a copy of the message adds nothing");
  const sys = intentMessages("x", CANDS)[0].content;
  assert.match(sys, /"kind"/); assert.match(sys, /"search_query_en"/); assert.match(sys, /How do I delete a contact\?/);
});

test("how-to question about an action the role may not do: answered from the docs + one role line, no refusal", async () => {
  const knowledge = fakeKnowledge();
  const out = await handleMessage({ session: { history: [] }, message: "How do I delete a contact?", ctx: ctxOf({ knowledge,
    intent: { kind: "question", best_capability_id: "api:contacts.delete", search_query_en: "how to delete a contact" } }) });
  assert.equal(out.denied, undefined);
  assert.match(out.reply, /^Open the contact, click More, then Delete\. \[1\]\n\nNote: your role \(agent\) can't delete contact\. Ask the account owner if you need this done\.$/);
  assert.equal(out.sources[0].title, "Deleting a contact");
  assert.deepEqual(knowledge.calls, [{ q: "How do I delete a contact?", rewrite: "how to delete a contact" }]);
  // The same capability as an action is still refused before the model runs
  const act = await handleMessage({ session: { history: [] }, message: "Delete contact Ravi", ctx: ctxOf({ model: async () => assert.fail("model must not run"),
    intent: { is_action_request: true, kind: "action", best_capability_id: "api:contacts.delete" } }) });
  assert.equal(act.denied, true); assert.match(act.reply, /^You don't have permission to delete contact/);
});

test("kind=question: no tools and no chat history; unknown intent on a how-to question: read tools only, a write is blocked at execution", async () => {
  const sent = [];
  let step = 0, hostCalls = 0, mcpRuns = 0;
  const mcp = { select: async () => [], notes: () => [], sourceQuestion: () => null, intentCandidates: () => [], deniedAction: () => null,
    defs: () => [{ type: "function", function: { name: "crm__list_deals", parameters: {} } }, { type: "function", function: { name: "crm__create_deal", parameters: {} } }],
    isMcp: (n) => n.includes("__"), isWrite: (n) => n !== "crm__list_deals", run: async () => { mcpRuns++; return { data: { ok: true } }; } };
  const model = async (_messages, tools) => {
    sent.push(tools.map((t) => t.function.name));
    if (step++ === 0) return { content: "", tool_calls: [
      { id: "a", function: { name: "create_record", arguments: { entity: "contacts", data: { name: "X" } } } },
      { id: "b", function: { name: "crm__create_deal", arguments: {} } }] };
    return { content: "Use Contacts → New [1]." };
  };
  const qs = [];
  await handleMessage({ session: { history: [{ role: "user", content: "earlier" }] }, message: "How do I create a contact?", ctx: ctxOf({ mcp, model: async (m, t) => { qs.push([m.length, t]); return { content: "Open the contact [1]." }; }, intent: { kind: "question" } }) });
  assert.deepEqual(qs, [[3, []]], "one call: rules, pages, question");
  const out = await handleMessage({ session: { history: [] }, message: "How do I create a contact?", ctx: ctxOf({ mcp, model, http: async () => { hostCalls++; return { ok: true, status: 200, data: {} }; },
    intent: new Error("down") }) });
  assert.deepEqual(sent[0], ["get_capabilities", "search_records", "get_record", "crm__list_deals"], "no write tools, no cannot_do");
  assert.equal(out.pending, undefined); assert.equal(hostCalls, 0); assert.equal(mcpRuns, 0);
  assert.deepEqual(out.actions.map((a) => [a.tool, a.ok, a.error]), [["create_record", false, "question_only"], ["crm__create_deal", false, "question_only"]]);
  assert.equal(out.reply, "Use Contacts → New.", "not a checked docs answer: no marker, no source"); assert.deepEqual(out.sources, []);
  // An action keeps every tool
  sent.length = 0; step = 1;
  await handleMessage({ session: { history: [] }, message: "Create contact X", ctx: ctxOf({ mcp, model, intent: { kind: "action", is_action_request: true, best_capability_id: "api:contacts.list" } }) });
  assert.ok(sent[0].includes("create_record") && sent[0].includes("crm__create_deal") && sent[0].includes("cannot_do"));
});

test("anonymous visitor: intent runs (empty capability list) only when the company has docs and the limits allow it", async () => {
  const anon = { authenticated: false, id: "anon", name: "Visitor" };
  const calls = [], knowledge = fakeKnowledge();
  const out = await handleMessage({ session: { history: [] }, message: "invoice kaise banaye", ctx: ctxOf({ user: anon, knowledge, intentCalls: calls, anonIntentAllowed: async () => true,
    intent: { kind: "action", is_action_request: true, best_capability_id: null, search_query_en: "how to create an invoice" } }) });
  assert.equal(calls.length, 1); assert.match(calls[0][0].content, /- \(none\)/);
  assert.equal(knowledge.calls[0].rewrite, "how to create an invoice");
  assert.equal(out.cannotDo, undefined, "no can't-do turn for visitors"); assert.equal(out.denied, undefined);
  // Over the limit, no limiter, or no docs: no intent call, search with the message only
  for (const extra of [{ anonIntentAllowed: async () => false }, {}, { knowledge: { ...fakeKnowledge(), size: () => 0 } }]) {
    const c = [], k = extra.knowledge || fakeKnowledge();
    await handleMessage({ session: { history: [] }, message: "invoice kaise banaye", ctx: { ...ctxOf({ user: anon, intentCalls: c, intent: { kind: "question", search_query_en: "x" } }), ...extra, knowledge: k } });
    assert.equal(c.length, 0);
    if (k.size()) assert.deepEqual(k.calls, [{ q: "invoice kaise banaye", rewrite: null }]);
  }
});

test("intent call fails: search with the message only; a how-to question skips the word-based refusal", async () => {
  const knowledge = fakeKnowledge();
  const words = { tool: "delete_contact", reply: "You don't have permission to delete contact. Ask an admin on your team if you need this." };
  const mcp = { select: async () => [], defs: () => [], isMcp: () => false, isWrite: () => true, notes: () => [], sourceQuestion: () => null, intentCandidates: () => [], deniedAction: () => words };
  const q = await handleMessage({ session: { history: [] }, message: "How do I delete a contact?", ctx: ctxOf({ mcp, knowledge, intent: new Error("down") }) });
  assert.equal(q.denied, undefined); assert.match(q.reply, /\[1\]/);
  assert.deepEqual(knowledge.calls, [{ q: "How do I delete a contact?", rewrite: null }]);
  const a = await handleMessage({ session: { history: [] }, message: "Delete the contact Ravi", ctx: ctxOf({ mcp, intent: new Error("down") }) });
  assert.equal(a.reply, words.reply, "requests still get the word-based refusal");
});

// ---- Server: per-visitor rate limit and daily per-company cap on anonymous intent calls ----
let app;
after(() => app?.server.close());
test("anonymous intent calls: per-visitor limit and daily company cap; past them chat still answers (message-only search)", async () => {
  process.env.TRUST_PROXY = "1"; // read the visitor IP from X-Forwarded-For (this test process only)
  let intentCalls = 0;
  const intentModel = async () => { intentCalls++; return { content: intentJson({ kind: "question", search_query_en: "refund policy" }) }; };
  const model = withCheck(async (messages) => ({ content: /^\[1\] /m.test(messages[1].content) ? "Full refunds within 30 days [1]." : "I'm not sure about that." }));
  app = await createApp({ pgClient: newPg(), model, intentModel, dataDir: await mkdtemp(path.join(tmpdir(), "intent-docs-")),
    rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 }, anonIntentPerVisitor: { limit: 2, windowMs: 3_600_000 }, anonIntentPerCompanyDay: { limit: 3, windowMs: 86_400_000 } } });
  const base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  let cookie = "";
  const admin = async (method, p, body) => { const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: JSON.stringify(body) }); cookie ||= (r.headers.get("set-cookie") || "").split(";")[0]; return r.json(); };
  const key = (await admin("POST", "/signup", { company: "Acme", email: "k@acme.test", password: "password-1" })).apiKey;
  await admin("POST", "/knowledge/sources", { type: "qa", question: "Do you offer refunds?", answer: "Yes, full refunds within 30 days of purchase.", wait: true });
  await admin("PATCH", "/settings", { allowedDomains: "127.0.0.1" });
  const chat = (ip) => fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, "x-copilot-key": key, "x-forwarded-for": ip },
    body: JSON.stringify({ message: "Refund kaise milta hai?", sessionId: Math.random().toString(36) }) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const replies = [];
  for (const ip of ["10.0.0.1", "10.0.0.1", "10.0.0.1", "10.0.0.2", "10.0.0.2"]) replies.push(await chat(ip));
  assert.ok(replies.every((r) => r.status === 200 && /30 days\. \[1\]/.test(r.body.reply)), JSON.stringify(replies.map((r) => r.body.reply)));
  // visitor 1: 2 calls (3rd over its limit, not counted for the company); visitor 2: 1 call, then the company cap (3)
  assert.equal(intentCalls, 3);
});

// ---- How-to override (DC-14): a how-to question the intent call tagged "action" is answered from the docs, with an offer ----
test("how-to override: intent 'action' on a how-to question → docs answer (read tools) + offer; a yes runs the normal action path", async () => {
  const session = { history: [] }, sent = [], intentQueries = [];
  let intentReply = { kind: "action", is_action_request: true, best_capability_id: "api:contacts.create", confidence: 0.9 };
  const ctx = ctxOf({ model: async (_m, tools) => { sent.push(tools.map((t) => t.function.name)); return { content: "Open Contacts and click New [1]." }; } });
  ctx.intentModel = async (messages) => { intentQueries.push(messages[1].content.split("Latest message: ")[1]); return { content: intentJson(intentReply) }; };
  const a = await handleMessage({ session, message: "टीम में नया सदस्य कैसे जोड़ें?", ctx });
  assert.equal(a.reply, "Open Contacts and click New. [1]\n\nक्या मैं यह आपके लिए कर दूँ?", "offer in the user's language (Devanagari → hi)");
  assert.deepEqual(sent[0], [], "answered as a question: no tools");
  assert.equal(session.offer.request, "टीम में नया सदस्य कैसे जोड़ें?");
  // "haan kar do": the original request goes through intent (forced to an action) with every tool
  const b = await handleMessage({ session, message: "haan kar do", ctx });
  assert.match(intentQueries[1], /टीम में नया सदस्य कैसे जोड़ें\?/);
  assert.ok(sent[1].includes("create_record"), "a yes gets the action tools (create pauses for confirmation as usual)");
  assert.equal(b.reply, "Open Contacts and click New.", "no second offer"); assert.equal(session.offer, null);
  // Offer accepted, but the role may not do it: the normal role check refuses before the model runs
  sent.length = 0;
  await handleMessage({ session, message: "How do I create a contact?", ctx });
  intentReply = { kind: "action", is_action_request: true, best_capability_id: "api:contacts.delete", confidence: 0.9 };
  const c = await handleMessage({ session, message: "yes please", ctx });
  assert.equal(c.denied, true); assert.match(c.reply, /^You don't have permission to delete contact/); assert.equal(sent.length, 1, "model not run for the refused action");
  // A no drops the offer
  intentReply = { kind: "action", is_action_request: true, best_capability_id: "api:contacts.create", confidence: 0.9 };
  await handleMessage({ session, message: "How do I create a contact?", ctx });
  const d = await handleMessage({ session, message: "nahi rehne do", ctx });
  assert.equal(d.reply, "Okay."); assert.equal(session.offer, null);
});

test("how-to override: the intent's capability is ignored (no role note, offer instead); a yes reruns the intent and the role check decides; never for a real request", async () => {
  const session = { history: [] }, intentQueries = [];
  const ctx = ctxOf({});
  ctx.intentModel = async (messages) => { intentQueries.push(messages[1].content.split("Latest message: ")[1]); return { content: intentJson({ kind: "action", is_action_request: true, best_capability_id: "api:contacts.delete", confidence: 0.9 }) }; };
  const a = await handleMessage({ session, message: "How do I add a teammate?", ctx });
  assert.doesNotMatch(a.reply, /Note: your role/, "no role note from a guessed capability (DC-14)"); assert.equal(a.denied, undefined);
  assert.ok(a.reply.endsWith("\n\nWant me to do this for you?"), a.reply); assert.equal(session.offer.request, "How do I add a teammate?");
  const b = await handleMessage({ session, message: "yes", ctx });
  assert.equal(intentQueries.length, 2, "the intent check runs again on the request"); assert.match(intentQueries[1], /How do I add a teammate\?/);
  assert.equal(b.denied, true); assert.match(b.reply, /^You don't have permission to delete contact/, "the normal role check decides");
  const r = await handleMessage({ session: { history: [] }, message: "Delete contact Ravi", ctx });
  assert.equal(r.denied, true, "a request (not how-to) is still refused");
});

test("intent language follows the script: Devanagari → hi; 'hi' for Roman text → hinglish", async () => {
  const ask = (language, message) => checkIntent({ model: async () => ({ content: intentJson({ kind: "question", language }) }), message, candidates: CANDS });
  assert.equal((await ask("hi", "Refund kaise milta hai?")).language, "hinglish");
  assert.equal((await ask("en", "टीम में नया सदस्य कैसे जोड़ें?")).language, "hi");
  assert.equal((await ask("en", "How do I export?")).language, "en");
});

test("the offer is in the user's language (fixed text) and expires after the next message or 5 minutes", async () => {
  const intentQueries = [];
  const mk = (language) => { const c = ctxOf({}); c.intentModel = async (messages) => { intentQueries.push(messages[1].content.split("Latest message: ")[1]); return { content: intentJson({ kind: "action", is_action_request: true, best_capability_id: "api:contacts.create", confidence: 0.9, language }) }; }; return c; };
  for (const [language, message, line] of [["en", "How do I create a contact?", "Want me to do this for you?"], ["hi", "संपर्क कैसे बनाएं?", "क्या मैं यह आपके लिए कर दूँ?"], ["hinglish", "contact kaise banaye?", "Kya main yeh aapke liye kar doon?"]]) {
    const out = await handleMessage({ session: { history: [] }, message, ctx: mk(language) });
    assert.ok(out.reply.endsWith(`\n\n${line}`), `${language}: ${out.reply}`);
  }
  // 5 minutes later "haan" is a new message: the old request is not run
  const session = { history: [] };
  await handleMessage({ session, message: "How do I create a contact?", ctx: mk("en") });
  assert.ok(session.offer.expiresAt > Date.now());
  session.offer.expiresAt = Date.now() - 1;
  intentQueries.length = 0;
  await handleMessage({ session, message: "haan", ctx: mk("hinglish") });
  assert.deepEqual(intentQueries, ["haan"]); assert.equal(session.offer, null);
  // Another message in between: the offer is gone, a later "haan" does not run the old request
  const s2 = { history: [] };
  await handleMessage({ session: s2, message: "How do I create a contact?", ctx: mk("en") });
  intentQueries.length = 0;
  await handleMessage({ session: s2, message: "show my contacts", ctx: mk("en") });
  assert.equal(s2.offer, null, "the next message ends the offer");
  await handleMessage({ session: s2, message: "haan", ctx: mk("hinglish") });
  assert.ok(!intentQueries.some((q) => /create a contact/.test(q)), JSON.stringify(intentQueries));
});
