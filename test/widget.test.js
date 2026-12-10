// Widget settings + identity verification: appearance/page rules validation, HMAC-verified users act with their
// role's permissions, bad signatures are rejected, anonymous visitors never get tools or actions.
import { PGlite } from "@electric-sql/pglite";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { validateWidgetSettings, widgetVisible, signIdentity, rotateIdentitySecret } from "../lib/saas/widget.js";

test("validates appearance and page rules", () => {
  assert.deepEqual(validateWidgetSettings({ position: "left", launcherIcon: "help", showOn: "only", pagePatterns: "pricing\n/docs/*, https://x.test/app/*" }),
    { position: "left", launcherIcon: "help", showOn: "only", pagePatterns: ["/pricing", "/docs/*", "/app/*"] });
  for (const bad of [{ position: "top" }, { launcherIcon: "rocket" }, { launcherIcon: "custom", launcherImageUrl: "" }, { logoUrl: "javascript:alert(1)" }, { showOn: "only", pagePatterns: [] }, { identityDefaultRole: "boss" }])
    assert.throws(() => validateWidgetSettings(bad, ["admin"]), /./, JSON.stringify(bad));
  assert.equal(validateWidgetSettings({ identityDefaultRole: "admin" }, ["admin"]).identityDefaultRole, "admin");
  const rules = { showOn: "only", pagePatterns: ["/pricing", "/docs/*"] };
  assert.ok(widgetVisible("/docs/getting-started", rules)); assert.ok(widgetVisible("/pricing/", rules)); assert.ok(!widgetVisible("/blog", rules));
  assert.ok(!widgetVisible("/docs/a", { showOn: "except", pagePatterns: ["/docs/*"] })); assert.ok(widgetVisible("/anything", {}));
});

let app, base, coDb, seen = [];
const toolCall = (name, args) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
let apiCo;
before(async () => {
  const model = async (messages, tools) => {
    const last = messages.at(-1);
    seen.push({ tools: tools.length, system: messages[0].content });
    if (last.role === "tool") return { content: "Here you go." };
    if (/sneaky/.test(last.content)) return { content: '{"name": "search_records", "arguments": {"entity": "invoice"}}' }; // tool call printed as text
    if (tools.length && /list invoices/.test(last.content)) return toolCall("search_records", { entity: "invoice" });
    if (tools.length && /create invoice/.test(last.content)) return toolCall("create_record", { entity: "invoice", data: { name: "X" } });
    return { content: "I can only answer questions right now." };
  };
  app = await createApp({ pgClient: new PGlite(), model, dataDir: await mkdtemp(path.join(tmpdir(), "widget-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
  coDb = app.store.tenant(apiCo.tenantId);
});
after(() => { apiCo?.stop(); app.server.close(); });

const ident = (u) => Buffer.from(JSON.stringify(u)).toString("base64");
const chat = (message, headers = {}, sessionId = String(Math.random())) =>
  fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, "x-copilot-key": API_KEY, ...headers }, body: JSON.stringify({ message, sessionId }) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));

test("anonymous visitors get no tools, and a tool call the model prints anyway is refused", async () => {
  seen = [];
  const a = await chat("list invoices");
  assert.equal(a.status, 200);
  assert.equal(seen[0].tools, 0, "no tools offered");
  assert.match(seen[0].system, /NOT signed in/);
  assert.doesNotMatch(seen[0].system, /invoice: can/);
  const b = await chat("sneaky");
  assert.match(b.body.reply, /sign in/i);
  assert.ok(b.body.actions.every((x) => !x.ok));
  const caps = await fetch(base + "/copilot/capabilities", { headers: { origin: base, "x-copilot-key": API_KEY } }).then((r) => r.json());
  assert.deepEqual(caps.capabilities, []); assert.equal(caps.user.authenticated, false);
});

let secret;
test("a correctly signed user is identified and acts with their role's permissions", async () => {
  secret = rotateIdentitySecret(coDb);
  const user = { id: "4", email: "vik@acme.test", role: "viewer", name: "Vik" };
  const h = { "x-copilot-identity": ident({ ...user, hash: signIdentity(secret, user) }), authorization: "Bearer admin-token" };
  seen = [];
  const list = await chat("list invoices", h);
  assert.equal(list.status, 200); assert.ok(seen[0].tools > 0);
  assert.match(seen[0].system, /Current user: Vik \(role: viewer\)/);
  assert.equal(list.body.actions[0].ok, true);
  // The admin token in the header does not lift a viewer above their signed role
  const create = await chat("create invoice", h);
  assert.equal(create.body.denied, true);
  assert.match(create.body.reply, /permission|not allowed|can't|cannot/i);
});

test("tampered, unsigned or stale identities are rejected", async () => {
  const user = { id: "4", email: "vik@acme.test", role: "viewer" };
  const good = signIdentity(secret, user);
  assert.equal((await chat("hi", { "x-copilot-identity": ident({ ...user, role: "admin", hash: good }) })).status, 401, "role changed");
  assert.equal((await chat("hi", { "x-copilot-identity": ident({ ...user, email: "boss@acme.test", hash: good }) })).status, 401, "email changed");
  assert.equal((await chat("hi", { "x-copilot-identity": ident({ ...user }) })).status, 401, "no hash");
  assert.equal((await chat("hi", { "x-copilot-identity": "%%%not-base64-json" })).status, 400);
  rotateIdentitySecret(coDb);
  assert.equal((await chat("hi", { "x-copilot-identity": ident({ ...user, hash: good }) })).status, 401, "old secret after rotation");
});

test("enforcement ignores browser credentials; without it the host's /me still works", async () => {
  seen = [];
  await chat("list invoices", { authorization: "Bearer sales-token" });
  assert.ok(seen[0].tools > 0, "not enforced: host /me identifies the user");
  coDb.upsert("settings", {}, { identityEnforced: true });
  seen = [];
  await chat("list invoices", { authorization: "Bearer sales-token" });
  assert.equal(seen[0].tools, 0, "enforced: only a signed identity counts");
  coDb.upsert("settings", {}, { identityEnforced: false });
});

test("admin API: appearance saves and reaches the widget config; secret is owner-only and never in settings", async () => {
  const c = (() => { let cookie = ""; return async (method, p, body) => { const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined }); const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0]; return { status: r.status, body: await r.json() }; }; })();
  await c("POST", "/login", { email: API_EMAIL, password: API_PASSWORD });
  const saved = await c("PATCH", "/settings", { brandColor: "#0f766e", position: "left", launcherIcon: "help", logoUrl: "https://cdn.test/logo.png", showOn: "except", pagePatterns: ["/checkout/*"], identityDefaultRole: "viewer" });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.identitySecret, undefined);
  assert.equal((await c("PATCH", "/settings", { brandColor: "red" })).status, 422);
  assert.equal((await c("PATCH", "/settings", { identityDefaultRole: "boss" })).status, 422);
  const cfg = await fetch(base + "/copilot/config", { headers: { origin: base, "x-copilot-key": API_KEY } }).then((r) => r.json());
  assert.equal(cfg.position, "left"); assert.equal(cfg.launcherIcon, "help"); assert.equal(cfg.brandColor, "#0f766e"); assert.deepEqual(cfg.pagePatterns, ["/checkout/*"]);

  const info = await c("GET", "/widget/identity");
  assert.equal(info.body.configured, true); assert.equal(info.body.defaultRole, "viewer"); assert.ok(info.body.roles.includes("admin"));
  // Shown once, on create or rotate (the test setup already created one)
  assert.equal((await c("POST", "/widget/identity/secret", {})).status, 409);
  const shown = await c("POST", "/widget/identity/secret", { rotate: true });
  assert.match(shown.body.secret, /^ivs_/);
  // A signed user without a role gets the default role
  const u = { id: "9", email: "x@acme.test" };
  seen = [];
  await chat("list invoices", { "x-copilot-identity": ident({ ...u, hash: signIdentity(shown.body.secret, u) }) });
  assert.match(seen[0].system, /role: viewer/);

  await c("POST", "/team", { name: "Sam", email: "sam@demo.test", password: "password-3" });
  const mate = (() => { let cookie = ""; return async (method, p, body) => { const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined }); const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0]; return { status: r.status, body: await r.json() }; }; })();
  await mate("POST", "/login", { email: "sam@demo.test", password: "password-3" });
  assert.equal((await mate("POST", "/widget/identity/secret", {})).status, 403);
  const audit = await c("GET", "/audit");
  assert.ok(!JSON.stringify(audit.body).includes(shown.body.secret), "secret never written to the audit log");
});

test("end users never see raw tool calls; status lines stream; debug mode shows details", async () => {
  const user = { id: "4", email: "vik@acme.test", role: "viewer", name: "Vik" };
  const h = { "x-copilot-identity": ident({ ...user, hash: signIdentity(rotateIdentitySecret(coDb), user) }), authorization: "Bearer admin-token" };
  const post = (body) => fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, "x-copilot-key": API_KEY, ...h }, body: JSON.stringify({ sessionId: String(Math.random()), ...body }) });

  const denied = await (await post({ message: "create invoice" })).json();
  const raw = JSON.stringify(denied);
  assert.doesNotMatch(raw, /create_record|search_records|"args"|"tool"/, "no tool names or args");
  assert.equal(denied.debug, undefined);
  assert.match(denied.reply, /don't have permission to create invoices\. .*ask an admin/i);

  // Streamed: friendly status first, then the result
  const r = await post({ message: "list invoices", stream: true });
  assert.match(r.headers.get("content-type"), /ndjson/);
  const lines = (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines[0], { status: "Looking up invoices…" });
  assert.equal(lines.at(-1).result.reply, "Here you go.");
  assert.doesNotMatch(JSON.stringify(lines), /search_records/);

  // ?debug=1 only works when the admin allows it; "on" always shows details
  assert.equal((await (await post({ message: "list invoices", debug: true })).json()).debug, undefined);
  coDb.upsert("settings", {}, { debugMode: "url" });
  const dbg = await (await post({ message: "list invoices", debug: true })).json();
  assert.equal(dbg.debug.actions[0].tool, "search_records");
  assert.equal((await (await post({ message: "list invoices" })).json()).debug, undefined);
  coDb.upsert("settings", {}, { debugMode: "on" });
  assert.equal((await (await post({ message: "list invoices" })).json()).debug.actions[0].tool, "search_records");
  coDb.upsert("settings", {}, { debugMode: "off" });
  assert.throws(() => validateWidgetSettings({ debugMode: "verbose" }), /Debug mode/);
});
