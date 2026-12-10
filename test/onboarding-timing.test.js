// Setup timing: first-time milestones, failure counts, GET /onboarding/timing and the cross-company report.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { createMemoryStore } from "../lib/saas/store.js";
const createStore = () => createMemoryStore({}, () => {});
import { markMilestone, timingFor, timingReport } from "../lib/saas/onboarding-timing.js";
import { signJwt } from "../lib/saas/identity-token.js";
import { startOpenapiMock, SPEC_TEXT } from "../tests/golden/mocks/openapi-mock/server.js";

let app, base, spec, mcp, mcpUrl, host;
// "show invoices" makes the model look records up (a successful action); anything else is small talk
const model = async (messages) => {
  const last = messages.at(-1);
  return last.role === "user" && /invoices/.test(last.content) ? { content: "", tool_calls: [{ function: { name: "search_records", arguments: { entity: "invoice" } } }] } : { content: "Hi" };
};
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  mcp = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const msg = JSON.parse(raw || "{}");
    if (req.method !== "POST" || !("id" in msg)) { res.writeHead(202); return res.end(); }
    const result = msg.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
      : msg.method === "tools/list" ? { tools: [{ name: "update_invoice", description: "Update an invoice", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: false } }] }
      : null;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(result ? { jsonrpc: "2.0", id: msg.id, result } : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }));
  });
  await new Promise((r) => mcp.listen(0, "127.0.0.1", r));
  mcpUrl = `http://127.0.0.1:${mcp.address().port}/mcp`;
  app = await createApp({ pgClient: new PGlite(), model, dataDir: await mkdtemp(path.join(tmpdir(), "timing-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  spec = SPEC_TEXT;
  host = await startOpenapiMock();
});
after(() => { app.server.close(); mcp.close(); host.stop(); });

async function signup(company, email) {
  let cookie = "";
  const call = async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
  const r = await call("POST", "/signup", { company, name: "Ann", email, password: "password-1" });
  call.db = app.store.tenant(r.body.tenant.id);
  return call;
}
const timing = async (call) => (await call("GET", "/onboarding/timing")).body;
const at = (t, key) => t.milestones.find((m) => m.key === key).at;

test("timing needs an admin session", async () => {
  assert.equal((await fetch(base + "/admin/api/onboarding/timing")).status, 401);
});

test("an API company records every step, once, and the first go-live time never moves", async () => {
  const acme = await signup("Acme Timing", "ann@timing-a.test");
  let t = await timing(acme);
  assert.ok(t.milestones.every((m) => m.at === null));
  assert.equal(t.minutesToLive, null);

  await acme("PATCH", "/onboarding/company", { companyName: "Acme", productName: "Acme Books", websiteUrl: "https://acme.test" });
  await acme("PATCH", "/onboarding/connection", { baseUrl: host.url, authType: "bearer", credentials: { token: "admin-token" } });

  // A failed discovery is counted, and a later success doesn't forget it
  await acme("PATCH", "/onboarding/connection", { baseUrl: host.url, authType: "bearer", credentials: { token: "" }, specText: "{ not a spec" });
  assert.equal((await acme("POST", "/onboarding/discover", {})).status, 422);
  await acme("PATCH", "/onboarding/connection", { baseUrl: host.url, authType: "bearer", credentials: { token: "" }, specText: spec, specName: "openapi.json" });
  assert.equal((await acme("POST", "/onboarding/discover", {})).status, 200);

  // Turning on a read action is not an approval; turning on a write is
  const { actions } = (await acme("GET", "/ai-actions")).body;
  const read = actions.find((a) => a.risk === "read"), write = actions.find((a) => a.risk === "write");
  await acme("PATCH", "/ai-actions", { ids: [read.id], enabled: false });
  await acme("PATCH", "/ai-actions", { ids: [read.id], enabled: true });
  assert.equal(at(await timing(acme), "actionApprovedAt"), null);
  assert.equal((await acme("PATCH", "/ai-actions", { ids: [write.id], enabled: true })).status, 200);

  const { secret } = (await acme("POST", "/widget/identity/secret", {})).body;
  await acme("PUT", "/onboarding/permissions", { mode: "roles", meEndpoint: "/api/me", roles: { admin: ["invoice:list"] } });
  const token = signJwt({ user_id: "u1", name: "Uma", role: "admin", exp: Math.floor(Date.now() / 1000) + 600 }, secret);
  assert.equal((await acme("POST", "/widget/identity/verify", { token })).body.valid, true);
  assert.equal((await acme("POST", "/onboarding/playground", { message: "hello" })).status, 200);

  await acme("POST", "/training/analyze", {});
  await acme("POST", "/training/profile/confirm", {});
  await acme("PUT", "/training/answers/actions", { value: ["answer", "create", "update"] });
  await acme("PUT", "/training/answers/handoff", { value: { email: "help@acme.test", hours: { always: true } } });
  const live = await acme("POST", "/onboarding/go-live", {});
  assert.equal(live.status, 201);

  t = await timing(acme);
  const setup = t.milestones.filter((m) => m.key !== "workingAt");
  for (const m of setup) assert.ok(m.at && !m.estimated && m.stepMinutes >= 0, m.key);
  assert.deepEqual(setup.map((m) => m.at), setup.map((m) => m.at).sort());
  assert.equal(typeof t.minutesToLive, "number");
  assert.equal(t.minutesToWorking, null);
  const stuck = t.stuck.find((s) => s.step === "discover");
  assert.equal(stuck.failures, 1);
  assert.equal(stuck.open, false);

  // "Working" = a real visitor got something done: not the test page, not small talk
  const chat = async (message, headers) => {
    const r = await fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ message, sessionId: `s-${Math.random().toString(36).slice(2)}` }) });
    return { status: r.status, body: await r.json() };
  };
  const visitor = { "x-copilot-key": live.body.siteKey, origin: "https://acme.test", "x-copilot-user-token": token };
  const { userToken } = (await acme("POST", "/test-identity", { role: "admin" })).body;
  const tried = await chat("show invoices", { origin: base, "x-copilot-user-token": userToken });
  assert.equal(tried.body.actions?.[0]?.ok, true, JSON.stringify(tried.body));
  assert.equal((await chat("hello", visitor)).status, 200);
  assert.equal(at(await timing(acme), "workingAt"), null);
  const real = await chat("show invoices", visitor);
  assert.equal(real.body.actions?.[0]?.ok, true, JSON.stringify(real.body));
  assert.equal(typeof (await timing(acme)).minutesToWorking, "number");

  const first = at(t, "liveAt");
  await new Promise((r) => setTimeout(r, 5));
  await acme("POST", "/onboarding/go-live", {});
  await acme("PATCH", "/onboarding/company", { companyName: "Acme", productName: "Acme Books 2", websiteUrl: "https://acme.test" });
  assert.equal(at(await timing(acme), "liveAt"), first);
  assert.equal(at(await timing(acme), "companyAt"), at(t, "companyAt"));

  // The admin's setup state (what the UI and widget settings are built from) carries no timing data
  assert.ok(!JSON.stringify((await acme("GET", "/onboarding")).body).includes("milestones"));
});

test("an MCP-only company records the connection, the sync and the first approved write", async () => {
  const co = await signup("Mcp Timing", "ann@timing-m.test");
  const conn = await co("POST", "/onboarding/mcp", { name: "billing", serverUrl: mcpUrl, authType: "none" });
  assert.equal(conn.status, 201);
  assert.ok(at(await timing(co), "connectionAt"));
  assert.equal(at(await timing(co), "sourceReadyAt"), null);
  const synced = await co("POST", `/onboarding/mcp/${conn.body.id}/test`, {});
  assert.equal(synced.body.status, "connected");
  assert.ok(at(await timing(co), "sourceReadyAt"));
  const tool = synced.body.tools.find((x) => x.name === "update_invoice");
  assert.equal((await co("PATCH", `/onboarding/mcp/${conn.body.id}/tools/${tool.id}`, { enabled: true })).status, 200);
  assert.ok(at(await timing(co), "actionApprovedAt"));
});

test("a company admin cannot mark their own company internal", async () => {
  const co = await signup("Sneaky", "ann@timing-s.test");
  await co("PATCH", "/onboarding/company", { companyName: "Sneaky", productName: "X", internal: true });
  await co("PATCH", "/settings", { internal: true });
  assert.ok(!co.db.info().internal);
});

test("a company live before milestones existed keeps its old times", () => {
  const store = createStore();
  const db = store.tenant(store.createTenant({ name: "Old Co", slug: "old-co" }).id);
  const live = new Date(Date.parse(db.info().createdAt) + 20 * 60000).toISOString();
  db.upsert("onboarding", {}, { live: { at: live } });
  markMilestone(db, "workingAt"); // "now" would be wrong for them
  let t = timingFor(db);
  assert.equal(t.minutesToLive, 20);
  assert.equal(t.minutesToWorking, null);
  assert.equal(t.milestones.find((m) => m.key === "liveAt").estimated, true);
  markMilestone(db, "liveAt", live); // a new site key records the original time
  markMilestone(db, "playgroundAt");
  t = timingFor(db);
  assert.equal(t.minutesToLive, 20);
  assert.equal(at(t, "playgroundAt"), null);
});

test("the report leaves out internal companies (golden, the retired demo) and takes the median", () => {
  const store = createStore();
  const add = (name, mins, { internal = false } = {}) => {
    const t = store.createTenant({ name, slug: name });
    if (internal) store.setTenantInternal(t.id, true);
    if (mins !== null) store.tenant(t.id).upsert("onboarding", {}, { milestones: { liveAt: new Date(Date.parse(t.createdAt) + mins * 60000).toISOString() } });
  };
  add("a", 10); add("b", 25); add("c", 90); add("not-live", null);
  add("demo", 1, { internal: true }); add("golden-flat-mcp-co", 1, { internal: true });
  const r = timingReport(store);
  assert.deepEqual(r.companies.map((c) => c.slug).sort(), ["a", "b", "c", "not-live"]);
  assert.equal(r.live, 3);
  assert.equal(r.medianMinutesToLive, 25);
  assert.equal(r.overTarget, 1);
  assert.equal(timingReport(store, { since: "2999-01-01" }).total, 0);
});
