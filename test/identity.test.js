// End-user identity: the test page's signed test identity (admin session → role in a company), client-signed HS256
// tokens (valid / expired / tampered / wrong company / too long), anonymous rules, the failure rate limit, the admin
// "Verify my token" tester, and test-page conversations kept out of analytics. Scripted model, a company on the OpenAPI mock.
import { PGlite } from "@electric-sql/pglite";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { signJwt } from "../lib/saas/identity-token.js";

let app, base, coDb, seen = [];
const toolCall = (name, args) => ({ content: "", tool_calls: [{ function: { name, arguments: args } }] });
const model = async (messages, tools) => {
  const last = messages.at(-1);
  seen.push({ tools: tools.map((t) => t.function.name), system: messages[0].content });
  if (last.role === "tool") return { content: `Result: ${String(last.content).slice(0, 300)}` };
  const has = (n) => tools.some((t) => t.function.name === n);
  if (/delete contact ravi kumar/i.test(last.content)) return has("delete_record") ? toolCall("delete_record", { entity: "contact", record: "Ravi Kumar" }) : { content: '{"name": "delete_record", "arguments": {"entity": "contact", "record": "Ravi Kumar"}}' };
  if (/list contacts/i.test(last.content)) return has("search_records") ? toolCall("search_records", { entity: "contact" }) : { content: '{"name": "search_records", "arguments": {"entity": "contact"}}' };
  return { content: "Okay." };
};
const session = () => {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body ? JSON.stringify(body) : undefined });
    if (r.headers.get("set-cookie")) cookie = r.headers.get("set-cookie").split(";")[0];
    return { status: r.status, body: await r.json() };
  };
};
const chat = (message, headers = {}, sessionId = String(Math.random())) =>
  fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: base, ...headers }, body: JSON.stringify({ message, sessionId }) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
const now = () => Math.floor(Date.now() / 1000);
let admin, secret;

let apiCo;
before(async () => {
  app = await createApp({ pgClient: new PGlite(), model, dataDir: await mkdtemp(path.join(tmpdir(), "ident-")), rateLimits: { chatPerClient: { limit: 1000, windowMs: 60_000 }, identityFailPerIp: { limit: 12, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
  coDb = app.store.tenant(apiCo.tenantId);
  admin = session();
  assert.equal((await admin("POST", "/login", { email: API_EMAIL, password: API_PASSWORD })).status, 200);
  secret = (await admin("POST", "/widget/identity/secret", { rotate: true })).body.secret;
});
after(() => { apiCo?.stop(); app.server.close(); });

// ---- Test page ----
test("test page: options and a signed test identity only for a logged-in admin's own company", async () => {
  assert.equal((await session()("GET", "/test-identity")).status, 401, "not logged in");
  const o = await admin("GET", "/test-identity");
  assert.deepEqual(o.body.companies.map((c) => [c.id, c.name]), [[coDb.tenantId, coDb.info().name]]);
  assert.deepEqual(o.body.companies[0].roles.sort(), ["admin", "finance", "sales", "viewer"]);
  assert.equal((await admin("POST", "/test-identity", { companyId: "someone-else", role: "admin" })).status, 403);
  assert.equal((await admin("POST", "/test-identity", { role: "Boss" })).status, 422);
  const t = await admin("POST", "/test-identity", { role: "finance", userName: "QA" });
  assert.equal(t.status, 200);
  assert.equal(t.body.expiresIn, 3600);
  const claims = JSON.parse(Buffer.from(t.body.userToken.split(".")[1], "base64url").toString());
  assert.deepEqual([claims.company_id, claims.role, claims.is_test, claims.exp - claims.iat], [coDb.tenantId, "finance", true, 3600]);
});

test("test page: a finance user can't run an admin-only action; an admin gets the confirmation card", async () => {
  const as = async (role) => (await admin("POST", "/test-identity", { role })).body.userToken;
  // No site key: the signed test token names the company (our own origin only)
  const m = await chat("delete contact Ravi Kumar", { "x-copilot-user-token": await as("finance") });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  assert.equal(m.body.denied, true);
  assert.match(seen.at(-1).system, /Current user: QA|Current user: Test finance|role: finance/);
  const a = await chat("delete contact Ravi Kumar", { "x-copilot-user-token": await as("admin") });
  assert.ok(a.body.pending, JSON.stringify(a.body));
  assert.equal(a.body.pending.destructive, true, "writes still need confirmation");
  assert.ok(apiCo.mock.data().contacts.some((p) => p.name === "Ravi Kumar"), "nothing deleted before Confirm");
  // Not from another site, and not for another company's key
  const foreign = await fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example", "x-copilot-user-token": await as("admin") }, body: "{}" });
  assert.equal(foreign.status, 403);
});

test("test-page conversations are marked as tests and left out of analytics", async () => {
  const before = (await admin("GET", "/analytics")).body.summary.conversations;
  const tok = (await admin("POST", "/test-identity", { role: "viewer" })).body.userToken;
  await chat("list contacts", { "x-copilot-user-token": tok }, "test-session-1");
  const conv = coDb.all("conversations").find((c) => c.sessionId === "test-session-1");
  assert.equal(conv.isTest, true);
  assert.ok(coDb.all("chatLogs").filter((l) => l.sessionId === "test-session-1").every((l) => l.isTest));
  assert.equal((await admin("GET", "/analytics")).body.summary.conversations, before);
  // A real visitor's conversation does count
  await chat("hello", { "x-copilot-key": API_KEY }, "real-session-1");
  assert.equal((await admin("GET", "/analytics")).body.summary.conversations, before + 1);
});

// ---- Client-signed tokens (widget on the company's own site) ----
const clientToken = (claims = {}, key = secret) => signJwt({ user_id: "4", email: "vik@acme.test", name: "Vik", role: "viewer", iat: now(), exp: now() + 3600, ...claims }, key);
const withKey = (token) => ({ "x-copilot-key": API_KEY, "x-copilot-user-token": token, authorization: "Bearer admin-token" });

test("a valid client token works and maps its role to the company's permissions", async () => {
  const r = await chat("list contacts", withKey(clientToken()));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.match(seen.at(-2)?.system || seen.at(-1).system, /Current user: Vik \(role: viewer\)/);
  assert.equal(r.body.actions[0].ok, true);
  // The bearer token sent along (an admin's) doesn't lift the viewer above their signed role
  const d = await chat("delete contact Ravi Kumar", withKey(clientToken()));
  assert.equal(d.body.denied, true);
});

test("expired, tampered, wrong-company and too-long tokens are rejected with a clear error", async () => {
  const expired = await chat("hi", withKey(clientToken({ iat: now() - 7200, exp: now() - 3600 })));
  assert.equal(expired.status, 401); assert.match(expired.body.error, /expired/);

  const [h, , sig] = clientToken().split(".");
  const forged = `${h}.${Buffer.from(JSON.stringify({ user_id: "4", role: "admin", exp: now() + 3600 })).toString("base64url")}.${sig}`;
  const tampered = await chat("hi", withKey(forged));
  assert.equal(tampered.status, 401); assert.match(tampered.body.error, /signature/);

  const other = await chat("hi", withKey(clientToken({}, "ivs_another_companys_secret")));
  assert.equal(other.status, 401, "signed with another company's secret");
  const claimed = await chat("hi", withKey(clientToken({ company_id: "another-company" })));
  assert.equal(claimed.status, 403); assert.match(claimed.body.error, /different company/);

  const long = await chat("hi", withKey(clientToken({ exp: now() + 3 * 86400 })));
  assert.equal(long.status, 401); assert.match(long.body.error, /too long/);
  const none = await chat("hi", withKey(signJwt({ user_id: "4", role: "viewer" }, secret)));
  assert.equal(none.status, 401); assert.match(none.body.error, /expiry/);
  assert.equal((await chat("hi", withKey("not.a.jwt"))).status, 400);
  // A test token is for one company only, even with a valid site key of that company it must match
  assert.equal((await chat("hi", { "x-copilot-key": API_KEY, "x-copilot-user-token": clientToken({ iss: "copilot-test", is_test: true, company_id: coDb.tenantId }) })).status, 401, "a test token must be signed by us");
});

test("'Verify my token' explains valid and rejected tokens", async () => {
  const ok = await admin("POST", "/widget/identity/verify", { token: clientToken() });
  assert.equal(ok.body.valid, true);
  assert.deepEqual([ok.body.user.id, ok.body.user.role], ["4", "viewer"]);
  assert.ok(ok.body.user.permissions.includes("*:read"));
  const bad = await admin("POST", "/widget/identity/verify", { token: clientToken({ exp: now() - 3600, iat: now() - 7200 }) });
  assert.deepEqual([bad.body.valid, bad.body.code], [false, "expired"]);
  // The secret is masked everywhere after creation
  const info = await admin("GET", "/widget/identity");
  assert.ok(!JSON.stringify(info.body).includes(secret));
  assert.match(info.body.masked, /^ivs_•+.{4}$/);
});

// ---- Anonymous visitors ----
test("no token = anonymous: knowledge only, plus the lookups the admin opened; everything else asks to sign in", async () => {
  const anon = { "x-copilot-key": API_KEY };
  const d = await chat("delete contact Ravi Kumar", anon);
  assert.equal(d.body.reply, `Please sign in to ${coDb.info().name} to do this.`);
  assert.deepEqual(seen.at(-1).tools, [], "no tools while nothing is opened");
  assert.match(seen.at(-1).system, /NOT signed in/);

  const list = (await admin("GET", "/ai-actions")).body.actions.find((a) => a.id === "openapi:contact.list");
  assert.equal((await admin("PATCH", "/ai-actions", { ids: [list.id], allowAnonymous: true })).status, 200);
  const create = (await admin("GET", "/ai-actions")).body.actions.find((a) => a.id === "openapi:contact.create");
  assert.equal((await admin("PATCH", "/ai-actions", { ids: [create.id], allowAnonymous: true })).status, 422, "only reads can be opened");

  const r = await chat("list contacts", anon);
  assert.deepEqual(seen.at(-2).tools.sort(), ["get_capabilities", "get_record", "search_records"]);
  assert.equal(r.body.actions[0].ok, true);
  const d2 = await chat("delete contact Ravi Kumar", anon);
  assert.equal(d2.body.reply, `Please sign in to ${coDb.info().name} to do this.`);
  assert.doesNotMatch(d2.body.reply, /sign up|register|create an account/i);
});

test("repeated rejected tokens from one address are rate limited", async () => {
  let last;
  for (let i = 0; i < 14; i++) last = await chat("hi", withKey("aaa.bbb.ccc"));
  assert.equal(last.status, 429);
});
