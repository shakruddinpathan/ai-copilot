// Human handoff + Inbox: triggers, waiting/human/closed flow, live updates (SSE) to widget and admins,
// internal notes stay internal, assignment, team email on handoff, tenant isolation.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { createApp } from "../server.js";
import { wantsHuman, aiCannotHelp, sweepResolved, RESOLVE_AFTER_MS } from "../lib/saas/inbox.js";

test("detects requests for a human and AI failures", () => {
  for (const t of ["Can I talk to a human?", "speak to someone from support please", "real person", "agent", "connect me with your team", "I want a live agent",
    "Refund kaise milega, kisi insaan se baat karao", "mujhe agent se baat karni hai", "kisi se baat karwa do", "team se connect kar do", "मुझे किसी इंसान से बात करनी है", "सपोर्ट टीम से बात कराओ"]) assert.ok(wantsHuman(t), t);
  for (const t of ["Who is the agent on campaign 3?", "How do I add a person to my team?", "human resources budget", "team me naya member kaise jode", "agent ka commission kitna hai", "client se baat karne ka record kaise rakhe", "टीम में नया सदस्य कैसे जोड़ें?"]) assert.ok(!wantsHuman(t), t);
  assert.ok(aiCannotHelp({ reply: "I'm not sure about that." }));
  assert.ok(aiCannotHelp({ reply: "Sorry.", actions: [{ ok: false }, { ok: false }] }));
  assert.ok(!aiCannotHelp({ reply: "Sorry, I can't help with politics.", declined: "politics" }));
  assert.ok(!aiCannotHelp({ reply: "Done.", actions: [{ ok: true }] }));
});

let app, base, sent = [], modelCalls = 0;
const mailer = { send: async (m) => { sent.push(m); } };
before(async () => {
  const model = async (messages) => { modelCalls++; const last = messages.at(-1).content; return { content: /moon/i.test(last) ? "I'm not sure about that." : "Sure, happy to help." }; };
  app = await createApp({ pgClient: newPg(), model, mailer, dataDir: await mkdtemp(path.join(tmpdir(), "inbox-")), publicUrl: "https://app.test" });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
});
after(() => app.server.close());

function client() {
  let cookie = "";
  const call = async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
  call.cookie = () => cookie;
  return call;
}
// Minimal SSE reader
function sse(url, headers = {}) {
  const events = [], ctl = new AbortController(), waiters = [];
  const check = () => { for (const w of [...waiters]) { const e = events.find(w.pred); if (e) { waiters.splice(waiters.indexOf(w), 1); w.ok(e); } } };
  const ready = fetch(url, { headers, signal: ctl.signal }).then(async (r) => {
    if (r.status !== 200) { events.push({ event: "http", data: r.status }); check(); return; }
    const dec = new TextDecoder(); let buf = "";
    (async () => { try { for await (const chunk of r.body) { buf += dec.decode(chunk); let i; while ((i = buf.indexOf("\n\n")) >= 0) { const raw = buf.slice(0, i); buf = buf.slice(i + 2); const ev = /^event: (.*)$/m.exec(raw)?.[1], data = /^data: (.*)$/m.exec(raw)?.[1]; if (ev) { events.push({ event: ev, data: JSON.parse(data) }); check(); } } } } catch {} })();
  });
  return { events, ready, close: () => ctl.abort(), waitFor: (pred, ms = 2000) => new Promise((ok, no) => { waiters.push({ pred, ok }); check(); setTimeout(() => no(new Error("timed out waiting for event")), ms); }) };
}

let owner, mate, globex, key, h, sid = "visitor-1";
const chat = (message, sessionId = sid) => fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, "x-copilot-key": key }, body: JSON.stringify({ message, sessionId }) }).then((r) => r.json());
const widget = (p) => fetch(base + "/copilot" + p, { headers: { origin: base, "x-copilot-key": key } });

test("setup: company, teammate, knowledge so the widget can chat", async () => {
  owner = client(); mate = client(); globex = client();
  key = (await owner("POST", "/signup", { company: "Acme", name: "Olive", email: "olive@acme.test", password: "password-1" })).body.apiKey;
  await globex("POST", "/signup", { company: "Globex", email: "g@globex.test", password: "password-2" });
  const add = await owner("POST", "/team", { name: "Sam", email: "sam@acme.test", password: "password-3" });
  assert.equal(add.status, 201); assert.equal(add.body.role, "agent");
  assert.equal((await mate("POST", "/login", { email: "sam@acme.test", password: "password-3" })).status, 200);
  assert.equal((await mate("POST", "/team", { email: "x@acme.test", password: "password-9" })).status, 403, "only the owner adds teammates");
  assert.equal((await owner("GET", "/team")).body.length, 2);
  await owner("PATCH", "/settings", { allowedDomains: "127.0.0.1" });
  await owner("POST", "/knowledge/sources", { type: "qa", question: "Opening hours?", answer: "9 to 5, Monday to Friday.", wait: true });
});

test("AI handles normal messages; asking for a human hands off, emails the team and pauses the AI", async () => {
  const a = await chat("hello there");
  assert.equal(a.reply, "Sure, happy to help."); assert.equal(a.handoff, undefined);
  let list = (await owner("GET", "/inbox?status=open")).body;
  assert.equal(list.conversations.length, 1); assert.equal(list.conversations[0].status, "open");

  const admin = sse(base + "/admin/api/inbox/stream", { cookie: owner.cookie() });
  await admin.ready;
  const b = await chat("Can I talk to a human please?");
  assert.match(b.reply, /connecting you with our support team/);
  assert.equal(b.handoff.status, "waiting"); assert.ok(b.handoff.token);
  h = b.handoff;
  await admin.waitFor((e) => e.event === "conversation" && e.data.status === "waiting");
  assert.equal(admin.events.some((e) => JSON.stringify(e.data).includes("tokenHash")), false, "token hash never streamed");
  admin.close();

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to.sort(), ["olive@acme.test", "sam@acme.test"]);
  assert.match(sent[0].subject, /needs a human: The user asked for a human/);
  assert.match(sent[0].text, /https:\/\/app\.test\/admin#\/inbox\//);
  assert.match(sent[0].text, /Visitor: hello there/);
  const tenant = app.store.tenant(list.conversations[0].tenantId);
  assert.equal(tenant.all("emails")[0].status, "sent");

  list = (await owner("GET", "/inbox?status=waiting")).body;
  assert.equal(list.counts.waiting, 1); assert.equal(list.conversations[0].handoffReason, "user_asked");

  const calls = modelCalls;
  const q = await chat("Hello? Anyone there?");
  assert.equal(q.queued, true); assert.equal(q.reply, null); assert.equal(modelCalls, calls, "AI stays out while waiting");
  assert.equal((await owner("GET", "/inbox?status=waiting")).body.conversations[0].unread, 1);
});

test("teammate assigns, replies in real time; widget sees the human join; notes stay internal", async () => {
  const qs = `conversationId=${h.conversationId}&token=${encodeURIComponent(h.token)}`;
  assert.equal((await widget(`/messages?conversationId=${h.conversationId}&token=wrong`)).status, 404);
  const live = sse(`${base}/copilot/events?${qs}&key=${key}`, { origin: base });
  await live.ready;

  const team = (await owner("GET", "/team")).body, sam = team.find((t) => t.email === "sam@acme.test");
  const as = await owner("PATCH", `/inbox/${h.conversationId}`, { assigneeId: sam.id });
  assert.equal(as.body.assignee.name, "Sam");
  assert.equal((await owner("PATCH", `/inbox/${h.conversationId}`, { assigneeId: "nope" })).status, 422);
  assert.equal((await owner("GET", "/inbox?status=waiting&assignee=unassigned")).body.conversations.length, 0);
  assert.equal((await mate("GET", "/inbox?status=all&assignee=me")).body.conversations.length, 1);

  await mate("POST", `/inbox/${h.conversationId}/note`, { text: "VIP customer, be nice" });
  const r = await mate("POST", `/inbox/${h.conversationId}/reply`, { text: "Hi, Sam here. How can I help?" });
  assert.equal(r.status, 201);
  const joined = await live.waitFor((e) => e.event === "agent_joined");
  assert.equal(joined.data.name, "Sam");
  const msg = await live.waitFor((e) => e.event === "message" && e.data.role === "agent");
  assert.equal(msg.data.text, "Hi, Sam here. How can I help?"); assert.equal(msg.data.authorName, "Sam");
  assert.ok(!live.events.some((e) => /VIP customer/.test(JSON.stringify(e.data))), "notes never reach the widget");

  const caught = await (await widget(`/messages?${qs}`)).json();
  assert.equal(caught.status, "human"); assert.equal(caught.agent.name, "Sam");
  assert.ok(caught.messages.some((m) => m.text === "Sam joined the conversation."));
  assert.ok(!caught.messages.some((m) => /VIP/.test(m.text)));

  const d = (await owner("GET", `/inbox/${h.conversationId}`)).body;
  assert.deepEqual(d.messages.map((m) => m.role).filter((x) => x !== "system"), ["user", "ai", "user", "ai", "user", "note", "note", "agent"]);
  assert.equal(d.conversation.status, "human");

  // Close: widget is told, next message starts a fresh AI conversation
  await mate("PATCH", `/inbox/${h.conversationId}`, { status: "closed" });
  await live.waitFor((e) => e.event === "status" && e.data.status === "closed");
  live.close();
  const n = await chat("hello again");
  assert.equal(n.reply, "Sure, happy to help.");
  const all = (await owner("GET", "/inbox?status=all")).body;
  assert.equal(all.counts.closed, 1); assert.equal(all.counts.open, 1);
});

test("AI unsure hands off with that reason and emails the configured addresses", async () => {
  sent = [];
  await owner("PATCH", "/settings", { handoffEmails: "help@acme.test", handoffMessage: "A teammate will be with you shortly." });
  // A "not sure" to a request to act (a "not sure" to a question only offers a person since docs-answers step 8)
  const r = await chat("Send a rocket to the moon", "visitor-2");
  assert.match(r.reply, /^I'm not sure about that\.\n\nA teammate will be with you shortly\.$/);
  assert.equal(r.handoff.status, "waiting");
  await new Promise((x) => setTimeout(x, 20));
  assert.deepEqual(sent[0].to, ["help@acme.test"]); assert.match(sent[0].subject, /wasn't sure/);
  assert.equal((await owner("PATCH", "/settings", { handoffEmails: "not-an-email" })).status, 422);
});

test("nothing can do the request: honest can't-do, handoff with its own reason and the request summary", async () => {
  sent = [];
  const tok = (await owner("POST", "/test-identity", { userName: "Tara" })).body.userToken;
  const r = await fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, "x-copilot-key": key, "x-copilot-user-token": tok },
    body: JSON.stringify({ message: "Export everything to Excel and launch it to the moon", sessionId: "visitor-cando" }) }).then((x) => x.json());
  assert.match(r.reply, /^Sorry, I can't do that here: it isn't something I'm able to do in Acme\.\n\nA teammate will be with you shortly\.$/);
  assert.equal(r.handoff.status, "waiting");
  assert.equal(r.cannotDo, undefined, "the summary is for the team, not the widget");
  const list = (await owner("GET", "/inbox?status=waiting")).body;
  const c = (list.conversations || list.items || list).find((x) => x.id === r.handoff.conversationId);
  assert.equal(c.handoffReason, "ai_cannot_do");
  assert.equal(c.handoffSummary, "Export everything to Excel and launch it to the moon");
  await new Promise((x) => setTimeout(x, 20));
  assert.match(sent[0].text, /Request: Export everything to Excel/);
});

test("handoff can be turned off; 'thanks' and idle conversations count as AI resolved", async () => {
  await owner("PATCH", "/settings", { handoffEnabled: false });
  const r = await chat("talk to a human", "visitor-3");
  assert.equal(r.handoff, undefined); assert.equal(r.reply, "Sure, happy to help.");
  await owner("PATCH", "/settings", { handoffEnabled: true });
  await chat("thanks, that's all", "visitor-3");
  const list = (await owner("GET", "/inbox?status=resolved")).body.conversations;
  assert.ok(list.some((c) => c.sessionId === "visitor-3"));
  const db = app.store.tenant(list[0].tenantId);
  const open = db.all("conversations", { status: "open" })[0];
  sweepResolved(db, Date.parse(open.lastMessageAt) + RESOLVE_AFTER_MS + 1000);
  assert.equal(db.get("conversations", { id: open.id }).status, "resolved");
});

test("tenants can't see or act on each other's conversations", async () => {
  assert.equal((await globex("GET", "/inbox?status=all")).body.conversations.length, 0);
  assert.equal((await globex("GET", `/inbox/${h.conversationId}`)).status, 404);
  assert.equal((await globex("POST", `/inbox/${h.conversationId}/reply`, { text: "hi" })).status, 404);
  assert.equal((await fetch(base + "/admin/api/inbox/stream")).status, 401);
  assert.equal((await globex("GET", "/inbox?status=bogus")).status, 422);
});
