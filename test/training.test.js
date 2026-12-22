// Company Training, end to end with a company on the OpenAPI mock: scan → draft profile → interview → readiness →
// go live → the live copilot follows the profile, allowed actions and handoff rules.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { handoffNote, isOpen, isUpset, restrictManifest, trainingPrompt } from "../lib/saas/training.js";
process.env.ALLOW_LOCAL_MCP = "true"; // the test sites run on 127.0.0.1 (the crawl's SSRF guard allows it only with this, never in production)

let app, base, pg, cookie = "", lastSystem = "", analyzerCalls = 0;
const model = async (messages) => {
  const system = messages[0].content, last = messages.at(-1).content;
  if (system.includes("draft a short company profile")) {
    analyzerCalls++;
    assert.match(messages[1].content, /invoice/i, "the analyzer sees the API's entities");
    return { content: 'Here you go: {"summary": "Books keeps customer contacts and bills them with monthly invoices.", "products": ["Contacts", "Invoicing"], "tasks": ["Add a contact", "Pay an invoice"], "terminology": [{"term": "GSTIN", "meaning": "GST identification number"}]}' };
  }
  lastSystem = system;
  if (/refund/i.test(last)) return { content: "I'm not sure about that." };
  return { content: "GSTIN means GST identification number." };
};

const admin = async (method, p, body) => {
  const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
  return { status: r.status, body: await r.json() };
};
const widget = async (method, p, body, { key = API_KEY, origin = base, headers = {} } = {}) => {
  const r = await fetch(base + "/copilot" + p, { method, headers: { "content-type": "application/json", "x-copilot-key": key, origin, authorization: "Bearer admin-token", ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

let apiCo;
before(async () => {
  app = await createApp({ pgClient: (pg = newPg()), model, dataDir: await mkdtemp(path.join(tmpdir(), "training-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
  assert.equal((await admin("POST", "/login", { email: API_EMAIL, password: API_PASSWORD })).status, 200);
});
after(() => { apiCo?.stop(); app.server.close(); });

let state;
test("before training: not ready, and go-live is blocked", async () => {
  state = (await admin("GET", "/training")).body;
  assert.equal(state.readiness.ready, false);
  assert.equal(state.next, "profile");
  assert.equal(state.profile, null);
  const live = await admin("POST", "/onboarding/go-live", { allowedDomains: "books.example.com" });
  assert.equal(live.status, 422);
  assert.match(live.body.error, /Finish Company Training first/);
  // An untrained company keeps working exactly as before
  assert.equal((await widget("GET", "/capabilities")).body.capabilities.find((c) => c.entity === "contact").allowed.includes("delete"), true);
});

test("1. product analyzer: scans the API, website and docs into a draft Company Profile", async () => {
  // The company's details, its API (the mock serves its spec at /openapi.json), and its website (this app's home page stands in for it)
  assert.equal((await admin("PATCH", "/onboarding/company", { companyName: "Books Ltd", productName: "Books", websiteUrl: `${base}/` })).status, 200);
  assert.equal((await admin("PATCH", "/onboarding/connection", { baseUrl: apiCo.mock.url, authType: "bearer", credentials: { token: "admin-token" } })).status, 200);
  assert.equal((await admin("POST", "/knowledge/sources", { type: "qa", question: "What is GSTIN?", answer: "GST identification number.", wait: true })).status, 201);

  const r = await admin("POST", "/training/analyze", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  state = r.body;
  const p = state.profile;
  assert.equal(analyzerCalls, 1);
  assert.equal(state.scan.api.entities, 2);
  assert.match(state.scan.apiSource, /\/openapi\.json$/, "discovery read the served spec");
  assert.ok(state.scan.api.actions >= 11, `${state.scan.api.actions} actions`);
  assert.ok(state.scan.website.sources >= 1 && state.scan.website.chunks > 0, "website crawled into the knowledge base");
  assert.equal(state.scan.docs.chunks, 1);
  assert.match(p.summary, /monthly invoices/);
  assert.deepEqual(p.products, ["Books", "Contacts", "Invoicing"]);
  assert.deepEqual(p.entities.map((e) => e.key).sort(), ["contact", "invoice"]);
  assert.ok(p.formsAndActions.some((a) => a.label === "Create contact" && a.fields.includes("name*")));
  assert.ok(p.formsAndActions.some((a) => a.kind === "submit"), "custom actions (e.g. mark paid) are listed");
  assert.ok(p.tasks.includes("Add a contact") && p.tasks.some((t) => /Look up their invoices/.test(t)));
  assert.ok(p.terminology.some((t) => t.term === "GSTIN") && p.terminology.some((t) => /One of:/.test(t.meaning)), "terms from the docs and from status values");
  assert.equal(state.confirmedAt, null, "a draft until the company confirms it");
});

test("profile is saved per tenant in Postgres", async () => {
  await app.store.flush();
  const rows = (await pg.query("SELECT tenant_id, data FROM company_profiles WHERE NOT deleted")).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tenant_id, apiCo.tenantId);
});

test("2. interview: one question at a time; every answer saved and editable", async () => {
  // Confirm the draft (with an edit)
  let r = await admin("PATCH", "/training/profile", { terminology: "GSTIN: GST identification number\nDue date: the day an invoice must be paid", confirm: true });
  assert.equal(r.status, 200);
  assert.ok(r.body.confirmedAt);
  assert.ok(r.body.profile.terminology.some((t) => t.term === "Due date"));
  assert.equal(r.body.next, "role");

  const answer = async (id, value) => { const x = await admin("PUT", `/training/answers/${encodeURIComponent(id)}`, { value }); assert.equal(x.status, 200, `${id}: ${JSON.stringify(x.body)}`); return x.body; };
  r = await answer("role", "Help customers with their contacts and invoices.");
  assert.equal(r.next, "audience");
  assert.equal((await admin("PUT", "/training/answers/audience", { value: "aliens" })).status, 422);
  r = await answer("audience", "customers");
  r = await answer("answerTopics", "Invoices, contacts, pricing.");
  r = await answer("avoidTopics", "competitors\nlegal advice");
  assert.equal((await admin("PUT", "/training/answers/actions", { skip: true })).status, 422, "required");
  r = await answer("actions", ["create", "update"]);
  // Unclear fields and statuses from the API come next
  const fieldQs = r.questions.filter((q) => q.id.startsWith("field:"));
  assert.deepEqual(fieldQs.map((q) => q.id).sort(), ["field:invoice.status"]);
  assert.equal(r.next, fieldQs[0].id);
  for (const q of fieldQs) {
    if (q.id === "field:invoice.status") r = await answer(q.id, "unpaid = waiting for payment, paid = settled");
    else r = (await admin("PUT", `/training/answers/${encodeURIComponent(q.id)}`, { skip: true })).body;
  }
  assert.equal(r.next, "handoff");
  assert.equal((await admin("PUT", "/training/answers/handoff", { value: { email: "not-an-email", hours: { always: true } } })).status, 422);
  r = await answer("handoff", { email: "Support@books.test", phone: "+44 20 7946 0000", whatsapp: "+44 7700 900000", hours: { always: true } });
  assert.equal(r.next, null);
  assert.equal(r.readiness.ready, true);

  // Edit an answer later
  r = await answer("role", "Help customers pay invoices.");
  assert.equal(r.questions.find((q) => q.id === "role").answer.value, "Help customers pay invoices.");
  // Answers feed the settings and setup review they belong to
  const st = (await admin("GET", "/settings")).body;
  assert.deepEqual(st.avoidTopics, ["competitors", "legal advice"]);
  assert.deepEqual(st.handoffEmails, ["support@books.test"]);
  const eff = (await admin("GET", "/onboarding")).body;
  assert.match(eff.effective.entities.invoice.fields.status.note, /paid = settled/);
  assert.ok(r.questions.some((q) => q.id === "field:invoice.status" && q.answer.value.includes("settled")), "explained fields stay editable");
  assert.equal(eff.training.ready, true);
});

test("3. readiness lets the widget go live", async () => {
  const r = await admin("POST", "/onboarding/go-live", { allowedDomains: "books.example.com 127.0.0.1" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await widget("GET", "/config", undefined, { key: r.body.siteKey, origin: "https://books.example.com" })).status, 200);
});

test("4. runtime: allowed actions are enforced on the tools", async () => {
  const caps = (await widget("GET", "/capabilities")).body.capabilities;
  const contact = caps.find((c) => c.entity === "contact");
  assert.ok(contact.allowed.includes("create") && contact.allowed.includes("update") && contact.allowed.includes("list"));
  assert.ok(!caps.some((c) => c.allowed.includes("delete")), "delete was not allowed");
  assert.ok(!caps.some((c) => c.custom_actions.length), "forms/special actions were not allowed");
});

test("4. runtime: the system prompt is built from the profile, allowed actions and handoff rules", async () => {
  const r = await widget("POST", "/chat", { message: "Create a contact for GSTIN", sessionId: "s1" });
  assert.equal(r.status, 200);
  assert.match(lastSystem, /Company profile \(written and confirmed by the company/);
  assert.match(lastSystem, /bills them with monthly invoices/);
  assert.match(lastSystem, /GSTIN = GST identification number/);
  assert.match(lastSystem, /Help customers pay invoices\./);
  assert.match(lastSystem, /You talk to the company's customers/);
  assert.match(lastSystem, /You must NOT: submit forms and run special actions; delete records/);
  assert.match(lastSystem, /do not guess or make anything up: reply exactly "I'm not sure about that\."/);
});

test("4. runtime: nothing can do the request → says so and hands off as configured (contact details in the note)", async () => {
  // A request to act the AI isn't sure about (a question would only offer a person: docs-answers step 8)
  const r = await widget("POST", "/chat", { message: "Refund my last order", sessionId: "s2" });
  assert.equal(r.status, 200);
  assert.match(r.body.reply, /^Sorry, I can't do that here/);
  assert.match(r.body.reply, /phone at \+44 20 7946 0000, WhatsApp at \+44 7700 900000 or email at support@books\.test/);
  assert.equal(r.body.handoff.status, "waiting");
  const co = app.store.tenant(apiCo.tenantId);
  assert.ok(co.all("conversations").some((c) => c.handoffReason === "ai_cannot_do"));
});

test("4. runtime: an upset user goes straight to a human", async () => {
  const before = lastSystem; lastSystem = "";
  const r = await widget("POST", "/chat", { message: "This is ridiculous, your app is useless!", sessionId: "s3" });
  assert.equal(r.body.handoff.status, "waiting");
  assert.equal(lastSystem, "", "the model isn't asked");
  const co = app.store.tenant(apiCo.tenantId);
  assert.ok(co.all("conversations").some((c) => c.handoffReason === "user_upset"));
  lastSystem = before;
});

test("handoff hours, upset detection, action restriction (units)", () => {
  const hours = { always: false, days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00", timezone: "Europe/London" };
  assert.equal(isOpen(hours, new Date("2026-12-07T10:00:00Z")), true, "Monday 10:00 London");
  assert.equal(isOpen(hours, new Date("2026-12-07T18:30:00Z")), false, "Monday evening");
  assert.equal(isOpen(hours, new Date("2026-12-06T10:00:00Z")), false, "Sunday");
  const closed = handoffNote({ handoff: { phone: "+1 555 0100", hours } }, {}, new Date("2026-12-06T10:00:00Z"));
  assert.match(closed, /Our team is available Mon, Tue, Wed, Thu, Fri 09:00-17:00 \(Europe\/London\)\. .* You can also reach us by phone at \+1 555 0100\./);
  assert.ok(isUpset("I'm so frustrated with this") && isUpset("WHERE IS MY ORDER!!") && !isUpset("How do I pay an invoice?"));
  const m = { entities: { x: { actions: { list: { kind: "list" }, delete: { kind: "delete" } } }, y: { actions: { remove: { kind: "delete" } } } } };
  assert.deepEqual(Object.keys(restrictManifest(m, { actions: ["answer"] }).entities), ["x"]);
  assert.equal(restrictManifest(m, null), m, "untrained: unchanged");
  assert.equal(trainingPrompt(null), "");
});

test("analyzer re-syncs a company website source that failed (status \"failed\", not \"error\")", async () => {
  const tid = app.store.tenantIds().find((id) => app.store.tenant(id).all("knowledgeSources").some((s) => s.type === "website"));
  const db = app.store.tenant(tid);
  const site = db.all("knowledgeSources").find((s) => s.type === "website");
  db.update("knowledgeSources", { id: site.id }, { status: "failed", error: "HTTP 503", failures: 4, retryAt: null, failedPhase: "fetch" });
  const r = await admin("POST", "/training/analyze", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const after = db.get("knowledgeSources", { id: site.id });
  assert.equal(after.status, "ready", "a failed website is fetched again by the analyzer");
  assert.equal(after.failures, 0);
  assert.ok(r.body.scan.website.chunks > 0);
});
