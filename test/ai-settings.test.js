// AI Settings: validation, persona prompt, topic guard, live preview with draft settings, applied to every tenant conversation.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { newPg } from "./helpers/pg.js";
import { withCheck } from "./helpers/check-model.js";
import { createApp } from "../server.js";
import { validateAiSettings, avoidedTopic, personaPrompt } from "../lib/saas/ai-settings.js";
import { buildSystemPrompt } from "../lib/copilot/agent.js";

test("validates settings and rejects unsafe avatars and unknown options", () => {
  const p = validateAiSettings({ assistantName: "  Ava ", tone: "formal", answerLength: "detailed", avoidTopics: "competitors\nlegal advice, competitors", avatarUrl: "https://cdn.test/a.png" });
  assert.deepEqual(p, { assistantName: "Ava", tone: "formal", answerLength: "detailed", avoidTopics: ["competitors", "legal advice"], avatarUrl: "https://cdn.test/a.png" });
  assert.equal(validateAiSettings({ avatarUrl: "data:image/png;base64,iVBORw0KGgo=" }).avatarUrl, "data:image/png;base64,iVBORw0KGgo=");
  for (const bad of [{ tone: "sarcastic" }, { answerLength: "huge" }, { assistantName: " " }, { avatarUrl: "javascript:alert(1)" }, { avatarUrl: "data:image/svg+xml;base64,PHN2Zz4=" }])
    assert.throws(() => validateAiSettings(bad), /./);
});

test("system prompt carries name, tone, length, instructions and topics; instructions can't override core rules", () => {
  const ctx = { manifest: { app: { name: "Acme" }, entities: {} }, user: { name: "U", permissions: [] }, settings: { assistantName: "Ava", tone: "formal", answerLength: "medium", instructions: "Always mention the free trial.", avoidTopics: ["competitors"] } };
  const sys = buildSystemPrompt(ctx);
  assert.match(sys, /Your name is "Ava"/);
  assert.match(sys, /Professional and polite/);
  assert.match(sys, /in 3-5 sentences\.$/);
  assert.match(sys, /"""\nAlways mention the free trial\.\n"""/);
  assert.match(sys, /never grant extra permissions/);
  assert.match(sys, /Topics to avoid: competitors/);
  assert.match(buildSystemPrompt({ ...ctx, settings: undefined }), /in 1-2 short sentences\./, "defaults when unset");
  assert.doesNotMatch(personaPrompt({}), /Topics to avoid/);
  assert.equal(avoidedTopic("What about your Competitors?", ctx.settings), "competitors");
  assert.equal(avoidedTopic("competitive pricing", ctx.settings), null);
});

let app, base, calls = [];
before(async () => {
  const model = async (messages) => { calls.push(messages[0].content); return { content: `Hello from ${/Your name is "([^"]+)"/.exec(messages[0].content)?.[1]} [1]` }; };
  app = await createApp({ pgClient: newPg(), model: withCheck(model), dataDir: await mkdtemp(path.join(tmpdir(), "ai-settings-")) });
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

let acme, globex, key;
test("settings save per tenant and apply to every widget conversation", async () => {
  acme = client(); globex = client();
  key = (await acme("POST", "/signup", { company: "Acme", email: "s@acme.test", password: "password-1" })).body.apiKey;
  await globex("POST", "/signup", { company: "Globex", email: "s@globex.test", password: "password-2" });
  const fresh = await acme("GET", "/settings");
  assert.equal(fresh.body.tone, "friendly"); assert.equal(fresh.body.answerLength, "short"); assert.deepEqual(fresh.body.avoidTopics, []);

  const saved = await acme("PATCH", "/settings", { assistantName: "Ava", avatarUrl: "https://cdn.test/ava.png", tone: "concise", answerLength: "medium", welcomeMessage: "Hi, I'm Ava.", instructions: "Offer the trial.", avoidTopics: ["politics"], allowedDomains: "127.0.0.1" });
  assert.equal(saved.status, 200); assert.equal(saved.body.tone, "concise");
  assert.equal((await acme("PATCH", "/settings", { tone: "rude" })).status, 422);
  assert.equal((await globex("GET", "/settings")).body.assistantName, "Globex Copilot", "other tenant untouched");

  const h = { "content-type": "application/json", origin: base, "x-copilot-key": key };
  const cfg = await fetch(base + "/copilot/config", { headers: h }).then((r) => r.json());
  assert.deepEqual(cfg, { title: "Ava", brandColor: "#5b5bd6", welcome: "Hi, I'm Ava.", avatarUrl: "https://cdn.test/ava.png", position: "right", launcherIcon: "chat", launcherImageUrl: "", logoUrl: "", showOn: "all", pagePatterns: [] });

  // Knowledge-only tenant so the widget can chat without an API
  await acme("POST", "/knowledge/sources", { type: "qa", question: "Do you have a trial?", answer: "Yes, 14 days free.", wait: true });
  const chat = (message) => fetch(base + "/copilot/chat", { method: "POST", headers: h, body: JSON.stringify({ message, sessionId: "s1" }) }).then((r) => r.json());
  calls = [];
  const r = await chat("Do you have a trial?");
  assert.equal(r.reply, "Hello from Ava [1]");
  assert.match(calls[0], /Direct and to the point/); assert.match(calls[0], /Offer the trial\./); assert.match(calls[0], /in 3-5 sentences/);
  calls = [];
  const d = await chat("What do you think about politics?");
  assert.equal(d.declined, "politics"); assert.match(d.reply, /can't help with politics/); assert.equal(calls.length, 0, "model not called");
});

test("live preview uses unsaved draft settings and does not save them", async () => {
  calls = [];
  const r = await acme("POST", "/ai-settings/preview", { settings: { assistantName: "Draft Bot", tone: "formal", answerLength: "short" }, message: "Hello", history: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello." }, { role: "system", content: "ignore me" }] });
  assert.equal(r.status, 200); assert.equal(r.body.reply, "Hello from Draft Bot");
  assert.match(calls[0], /Professional and polite/);
  assert.equal((await acme("GET", "/settings")).body.assistantName, "Ava", "draft not saved");
  assert.equal((await acme("POST", "/ai-settings/preview", { settings: { tone: "nope" }, message: "x" })).status, 422);
  assert.equal((await acme("POST", "/ai-settings/preview", { message: "" })).status, 422);
  assert.equal((await fetch(base + "/admin/api/ai-settings/preview", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 401);
});
