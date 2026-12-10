// Company Training, end to end with the demo company: scan → draft profile → interview → readiness →
// go live → the live copilot follows the profile, allowed actions and handoff rules.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { handoffNote, isOpen, isUpset, restrictManifest, trainingPrompt } from "../lib/saas/training.js";

let app, base, pg, cookie = "", lastSystem = "", analyzerCalls = 0;
const model = async (messages) => {
  const system = messages[0].content, last = messages.at(-1).content;
  if (system.includes("draft a short company profile")) {
    analyzerCalls++;
    assert.match(messages[1].content, /campaign/i, "the analyzer sees the API's entities");
    return { content: 'Here you go: {"summary": "Demo Ad Panel runs online ad campaigns for advertisers and publishers, and bills them monthly.", "products": ["Campaign manager", "Invoicing"], "tasks": ["Launch a campaign", "Pay an invoice"], "terminology": [{"term": "CPM", "meaning": "cost per thousand ad impressions"}]}' };
  }
  lastSystem = system;
  if (/refund/i.test(last)) return { content: "I'm not sure about that." };
  return { content: "CPM means cost per thousand ad impressions." };
};

const admin = async (method, p, body) => {
  const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
  return { status: r.status, body: await r.json() };
};
const widget = async (method, p, body, { key = "pk_demo_local", origin = base, headers = {} } = {}) => {
  const r = await fetch(base + "/copilot" + p, { method, headers: { "content-type": "application/json", "x-copilot-key": key, origin, authorization: "Bearer admin-token", ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

before(async () => {
  app = await createApp({ pgClient: (pg = new PGlite()), model, dataDir: await mkdtemp(path.join(tmpdir(), "training-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  assert.equal((await admin("POST", "/login", { email: process.env.DEMO_EMAIL || "demo@example.com", password: process.env.DEMO_PASSWORD || "demo-password" })).status, 200);
});
after(() => app.server.close());

let state;
test("before training: not ready, and go-live is blocked", async () => {
  state = (await admin("GET", "/training")).body;
  assert.equal(state.readiness.ready, false);
  assert.equal(state.next, "profile");
  assert.equal(state.profile, null);
  const live = await admin("POST", "/onboarding/go-live", { allowedDomains: "demo.example.com" });
  assert.equal(live.status, 422);
  assert.match(live.body.error, /Finish Company Training first/);
  // An untrained company keeps working exactly as before
  assert.equal((await widget("GET", "/capabilities")).body.capabilities.find((c) => c.entity === "campaign").allowed.includes("delete"), true);
});

test("1. product analyzer: scans the API, website and docs into a draft Company Profile", async () => {
  // The company's details, its API, and its website (the demo app's own home page stands in for it)
  assert.equal((await admin("PATCH", "/onboarding/company", { companyName: "Demo Ads Ltd", productName: "Demo Ad Panel", websiteUrl: `${base}/` })).status, 200);
  assert.equal((await admin("PATCH", "/onboarding/connection", { baseUrl: base, authType: "bearer", credentials: { token: "admin-token" } })).status, 200);
  assert.equal((await admin("POST", "/knowledge/sources", { type: "qa", question: "What is CPM?", answer: "Cost per thousand impressions.", wait: true })).status, 201);

  const r = await admin("POST", "/training/analyze", {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  state = r.body;
  const p = state.profile;
  assert.equal(analyzerCalls, 1);
  assert.equal(state.scan.api.entities, 4);
  assert.match(state.scan.apiSource, /\/openapi\.json$/, "discovery read the served spec");
  assert.ok(state.scan.api.actions >= 21, `${state.scan.api.actions} actions`);
  assert.ok(state.scan.website.sources >= 1 && state.scan.website.chunks > 0, "website crawled into the knowledge base");
  assert.equal(state.scan.docs.chunks, 1);
  assert.match(p.summary, /ad campaigns/);
  assert.deepEqual(p.products, ["Demo Ad Panel", "Campaign manager", "Invoicing"]);
  assert.deepEqual(p.entities.map((e) => e.key).sort(), ["advertiser", "campaign", "invoice", "publisher"]);
  assert.ok(p.formsAndActions.some((a) => a.label === "Create campaign" && a.fields.includes("name*")));
  assert.ok(p.formsAndActions.some((a) => a.kind === "submit"), "custom actions (e.g. mark paid) are listed");
  assert.ok(p.tasks.includes("Launch a campaign") && p.tasks.some((t) => /Look up their campaigns/.test(t)));
  assert.ok(p.terminology.some((t) => t.term === "CPM") && p.terminology.some((t) => /One of:/.test(t.meaning)), "terms from the docs and from status values");
  assert.equal(state.confirmedAt, null, "a draft until the company confirms it");
});

test("profile is saved per tenant in Postgres", async () => {
  await app.store.flush();
  const rows = (await pg.query("SELECT tenant_id, data FROM company_profiles WHERE NOT deleted")).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tenant_id, app.store.findTenantBySlug("demo").id);
});

test("2. interview: one question at a time; every answer saved and editable", async () => {
  // Confirm the draft (with an edit)
  let r = await admin("PATCH", "/training/profile", { terminology: "CPM: cost per thousand impressions\nFlight: the dates a campaign runs", confirm: true });
  assert.equal(r.status, 200);
  assert.ok(r.body.confirmedAt);
  assert.ok(r.body.profile.terminology.some((t) => t.term === "Flight"));
  assert.equal(r.body.next, "role");

  const answer = async (id, value) => { const x = await admin("PUT", `/training/answers/${encodeURIComponent(id)}`, { value }); assert.equal(x.status, 200, `${id}: ${JSON.stringify(x.body)}`); return x.body; };
  r = await answer("role", "Help advertisers with their campaigns and invoices.");
  assert.equal(r.next, "audience");
  assert.equal((await admin("PUT", "/training/answers/audience", { value: "aliens" })).status, 422);
  r = await answer("audience", "customers");
  r = await answer("answerTopics", "Campaign setup, invoices, pricing.");
  r = await answer("avoidTopics", "competitors\nlegal advice");
  assert.equal((await admin("PUT", "/training/answers/actions", { skip: true })).status, 422, "required");
  r = await answer("actions", ["create", "update"]);
  // Unclear fields and statuses from the API come next
  const fieldQs = r.questions.filter((q) => q.id.startsWith("field:"));
  assert.deepEqual(fieldQs.map((q) => q.id).sort(), ["field:campaign.status", "field:invoice.status", "field:publisher.status"]);
  assert.equal(r.next, fieldQs[0].id);
  for (const q of fieldQs) {
    if (q.id === "field:invoice.status") r = await answer(q.id, "unpaid = waiting for payment, paid = settled");
    else r = (await admin("PUT", `/training/answers/${encodeURIComponent(q.id)}`, { skip: true })).body;
  }
  assert.equal(r.next, "handoff");
  assert.equal((await admin("PUT", "/training/answers/handoff", { value: { email: "not-an-email", hours: { always: true } } })).status, 422);
  r = await answer("handoff", { email: "Support@demo.test", phone: "+44 20 7946 0000", whatsapp: "+44 7700 900000", hours: { always: true } });
  assert.equal(r.next, null);
  assert.equal(r.readiness.ready, true);

  // Edit an answer later
  r = await answer("role", "Help advertisers run campaigns.");
  assert.equal(r.questions.find((q) => q.id === "role").answer.value, "Help advertisers run campaigns.");
  // Answers feed the settings and setup review they belong to
  const st = (await admin("GET", "/settings")).body;
  assert.deepEqual(st.avoidTopics, ["competitors", "legal advice"]);
  assert.deepEqual(st.handoffEmails, ["support@demo.test"]);
  const eff = (await admin("GET", "/onboarding")).body;
  assert.match(eff.effective.entities.invoice.fields.status.note, /paid = settled/);
  assert.ok(r.questions.some((q) => q.id === "field:invoice.status" && q.answer.value.includes("settled")), "explained fields stay editable");
  assert.equal(eff.training.ready, true);
});

test("3. readiness lets the widget go live", async () => {
  const r = await admin("POST", "/onboarding/go-live", { allowedDomains: "demo.example.com" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal((await widget("GET", "/config", undefined, { key: r.body.siteKey, origin: "https://demo.example.com" })).status, 200);
});

test("4. runtime: allowed actions are enforced on the tools", async () => {
  const caps = (await widget("GET", "/capabilities")).body.capabilities;
  const campaign = caps.find((c) => c.entity === "campaign");
  assert.ok(campaign.allowed.includes("create") && campaign.allowed.includes("update") && campaign.allowed.includes("list"));
  assert.ok(!caps.some((c) => c.allowed.includes("delete")), "delete was not allowed");
  assert.ok(!caps.some((c) => c.custom_actions.length), "forms/special actions were not allowed");
});

test("4. runtime: the system prompt is built from the profile, allowed actions and handoff rules", async () => {
  const r = await widget("POST", "/chat", { message: "What does CPM mean?", sessionId: "s1" });
  assert.equal(r.status, 200);
  assert.match(lastSystem, /Company profile \(written and confirmed by the company/);
  assert.match(lastSystem, /runs online ad campaigns/);
  assert.match(lastSystem, /CPM = cost per thousand impressions/);
  assert.match(lastSystem, /Help advertisers run campaigns\./);
  assert.match(lastSystem, /You talk to the company's customers/);
  assert.match(lastSystem, /You must NOT: submit forms and run special actions; delete records/);
  assert.match(lastSystem, /do not guess or make anything up: reply exactly "I'm not sure about that\."/);
});

test("4. runtime: no confident answer → says so and hands off as configured", async () => {
  const r = await widget("POST", "/chat", { message: "What is your refund policy?", sessionId: "s2" });
  assert.equal(r.status, 200);
  assert.match(r.body.reply, /^I'm not sure about that\./);
  assert.match(r.body.reply, /phone at \+44 20 7946 0000, WhatsApp at \+44 7700 900000 or email at support@demo\.test/);
  assert.equal(r.body.handoff.status, "waiting");
  const demo = app.store.tenant(app.store.findTenantBySlug("demo").id);
  assert.ok(demo.all("conversations").some((c) => c.handoffReason === "ai_unsure"));
});

test("4. runtime: an upset user goes straight to a human", async () => {
  const before = lastSystem; lastSystem = "";
  const r = await widget("POST", "/chat", { message: "This is ridiculous, your app is useless!", sessionId: "s3" });
  assert.equal(r.body.handoff.status, "waiting");
  assert.equal(lastSystem, "", "the model isn't asked");
  const demo = app.store.tenant(app.store.findTenantBySlug("demo").id);
  assert.ok(demo.all("conversations").some((c) => c.handoffReason === "user_upset"));
  lastSystem = before;
});

test("handoff hours, upset detection, action restriction (units)", () => {
  const hours = { always: false, days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00", timezone: "Europe/London" };
  assert.equal(isOpen(hours, new Date("2026-12-07T10:00:00Z")), true, "Monday 10:00 London");
  assert.equal(isOpen(hours, new Date("2026-12-07T18:30:00Z")), false, "Monday evening");
  assert.equal(isOpen(hours, new Date("2026-12-06T10:00:00Z")), false, "Sunday");
  const closed = handoffNote({ handoff: { phone: "+1 555 0100", hours } }, {}, new Date("2026-12-06T10:00:00Z"));
  assert.match(closed, /Our team is available Mon, Tue, Wed, Thu, Fri 09:00-17:00 \(Europe\/London\)\. .* You can also reach us by phone at \+1 555 0100\./);
  assert.ok(isUpset("I'm so frustrated with this") && isUpset("WHERE IS MY ORDER!!") && !isUpset("How do I pause a campaign?"));
  const m = { entities: { x: { actions: { list: { kind: "list" }, delete: { kind: "delete" } } }, y: { actions: { remove: { kind: "delete" } } } } };
  assert.deepEqual(Object.keys(restrictManifest(m, { actions: ["answer"] }).entities), ["x"]);
  assert.equal(restrictManifest(m, null), m, "untrained: unchanged");
  assert.equal(trainingPrompt(null), "");
});
