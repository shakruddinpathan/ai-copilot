// Self-serve onboarding acceptance tests (docs/specs/self-serve-onboarding.md): an MCP-only, an API-only and a
// both-sources company go from sign-up to live through the wizard's own routes; setup never writes anywhere.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { startFlatMcp } from "../tests/golden/mocks/flat-mcp/server.js";
import { WRITE_TOOLS } from "../tests/golden/mocks/flat-mcp/tools.js";
import { startOpenapiMock, SPEC_TEXT } from "../tests/golden/mocks/openapi-mock/server.js";
import { signJwt } from "../lib/saas/identity-token.js";

// Fake model: "show invoices" → the MCP list_invoices tool (or the API search when there is no MCP tool);
// after a tool result, a short summary; anything else is small talk
const model = async (messages, tools = []) => {
  const last = messages.at(-1);
  if (last.role === "tool") return { content: "Here they are." };
  if (last.role === "user" && /show invoices/i.test(last.content)) {
    const mcpTool = tools.find((t) => t.function.name.endsWith("__list_invoices"));
    if (mcpTool) return { content: "", tool_calls: [{ function: { name: mcpTool.function.name, arguments: {} } }] };
    if (tools.some((t) => t.function.name === "search_records")) return { content: "", tool_calls: [{ function: { name: "search_records", arguments: { entity: "invoice" } } }] };
  }
  return { content: "Hi" };
};

let app, base, spec, flat, host, proxy, proxyUrl;
const hostCalls = []; // every request the host API received through the proxy
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  flat = await startFlatMcp({ host: "127.0.0.1" });
  // Many companies sign up from one test IP
  app = await createApp({ pgClient: new PGlite(), model, dataDir: await mkdtemp(path.join(tmpdir(), "selfserve-")), rateLimits: { authPerIp: { limit: 100, windowMs: 60_000 } } });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  spec = SPEC_TEXT;
  // The company's API = the OpenAPI mock behind a recording proxy
  host = await startOpenapiMock();
  proxy = http.createServer(async (req, res) => {
    hostCalls.push(`${req.method} ${req.url}`);
    let body = "";
    for await (const c of req) body += c;
    const r = await fetch(host.url + req.url, { method: req.method, headers: { ...req.headers, host: undefined }, body: body || undefined });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") || "application/json" });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
});
after(async () => { app.server.close(); proxy.close(); await flat.stop(); await host.stop(); });

async function signup(company, email) {
  let cookie = "";
  const call = async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
  const r = await call("POST", "/signup", { company, name: "Ann", email, password: "password-1" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  call.db = app.store.tenant(r.body.tenant.id);
  return call;
}
async function connectFlat(co) {
  const conn = await co("POST", "/onboarding/mcp", { name: "billing", serverUrl: flat.url, authType: "none" });
  assert.equal(conn.status, 201, JSON.stringify(conn.body));
  const synced = await co("POST", `/onboarding/mcp/${conn.body.id}/test`, {});
  assert.equal(synced.body.status, "connected", JSON.stringify(synced.body.lastError));
  return synced.body;
}
async function finishTraining(co) {
  const an = await co("POST", "/training/analyze", {});
  assert.equal(an.status, 200, JSON.stringify(an.body));
  assert.equal((await co("POST", "/training/profile/confirm", {})).status, 200);
  await co("PUT", "/training/answers/actions", { value: ["answer", "create", "update"] });
  await co("PUT", "/training/answers/handoff", { value: { email: "help@acme.test", hours: { always: true } } });
}

test("1. MCP-only company: sign up → connect MCP → sync → approve a write → identity → playground → live", async () => {
  await flat.reset();
  const co = await signup("Mcp Only Co", "ann@mcp-only.test");
  assert.equal((await co("PATCH", "/onboarding/company", { companyName: "Mcp Only", productName: "Books", description: "Invoices and contacts for small firms", websiteUrl: "https://books.test" })).status, 200);
  const conn = await connectFlat(co);
  let s = (await co("GET", "/onboarding")).body;
  assert.deepEqual(s.sources, { api: false, mcp: true, any: true });
  assert.equal(s.steps.connect, true);
  assert.equal(s.steps.discover, true);

  // Tests: the MCP self-check, no "run discovery first"
  const t = await co("POST", "/onboarding/test", {});
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.ok(t.body.results.some((r) => r.source === "mcp" && r.status === "passed"));
  assert.ok(t.body.results.some((r) => /never called/.test(r.note || "")));

  // The checklist no longer sends an MCP company to the API steps
  const list = (await co("GET", "/onboarding/assistant")).body.checklist;
  assert.ok(!list.some((i) => /^API /.test(i.label)), list.map((i) => i.label).join(", "));
  assert.equal(list.find((i) => i.id === "mcp-tools").status, "done");

  const write = conn.tools.find((x) => x.name === "update_invoice_status");
  assert.equal((await co("PATCH", `/onboarding/mcp/${conn.id}/tools/${write.id}`, { enabled: true })).status, 200);
  assert.equal((await co("POST", "/widget/identity/secret", {})).status, 200);

  const play = await co("POST", "/onboarding/playground", { message: "show invoices" });
  assert.equal(play.status, 200, JSON.stringify(play.body));
  assert.match(play.body.actions[0].tool, /list_invoices$/);
  assert.equal(play.body.actions[0].ok, true);

  await finishTraining(co);
  const live = await co("POST", "/onboarding/go-live", {});
  assert.equal(live.status, 201, JSON.stringify(live.body));
  assert.match(live.body.snippet, /data-site-key="/);
  // "Setup took N minutes": go-live and the setup page both have it
  assert.equal(typeof live.body.setupMinutes, "number");
  assert.equal((await co("GET", "/onboarding")).body.setupMinutes, live.body.setupMinutes);
  s = (await co("GET", "/onboarding")).body;
  assert.equal(s.steps.live, true);
});

test("2. API-only company with an OpenAPI spec ends live", async () => {
  const co = await signup("Api Only Co", "ann@api-only.test");
  await co("PATCH", "/onboarding/company", { companyName: "Api Only", productName: "AdPanel", description: "Invoices and contacts for small firms", websiteUrl: "https://ads.test" });
  await co("PATCH", "/onboarding/connection", { baseUrl: proxyUrl, authType: "bearer", credentials: { token: "admin-token" }, specText: spec, specName: "openapi.json" });
  assert.equal((await co("POST", "/onboarding/discover", {})).status, 200);
  const t = await co("POST", "/onboarding/test", {});
  assert.equal(t.body.failed, 0);
  assert.ok(t.body.results.every((r) => r.source !== "mcp"));
  const play = await co("POST", "/onboarding/playground", { message: "show invoices" });
  assert.equal(play.status, 200, JSON.stringify(play.body));
  assert.equal(play.body.actions[0].tool, "search_records");
  await finishTraining(co);
  assert.equal((await co("POST", "/onboarding/go-live", {})).status, 201);
  assert.ok((await co("GET", "/onboarding")).body.live.at);
});

test("3. a company with no spec and an endpoint list reaches discover done", async () => {
  // The company's API has no spec at any of the usual paths: every request is a 404, and recorded
  const calls = [];
  const bare = http.createServer((req, res) => { calls.push(`${req.method} ${req.url}`); res.writeHead(404, { "content-type": "application/json" }); res.end('{"error":"not found"}'); });
  await new Promise((r) => bare.listen(0, "127.0.0.1", r));
  try {
    const co = await signup("No Spec Co", "ann@no-spec.test");
    await co("PATCH", "/onboarding/company", { companyName: "No Spec", productName: "Shop", description: "Orders and customers", websiteUrl: "https://nospec.test" });
    const bareUrl = `http://127.0.0.1:${bare.address().port}`;
    // A mistake in the list shows at once, naming the line
    const typo = await co("PATCH", "/onboarding/connection", { baseUrl: bareUrl, authType: "none", endpointsText: "GET /api/orders\nFETCH /api/customers" });
    assert.equal(typo.status, 422);
    assert.match(typo.body.error, /Line 2/);
    const endpointsText = ["GET /api/orders List orders", "GET /api/orders/{id} One order", "POST /api/orders {customer*, total:number} Create an order", "GET /api/customers List customers"].join("\n");
    assert.equal((await co("PATCH", "/onboarding/connection", { baseUrl: bareUrl, authType: "none", endpointsText })).status, 200);
    let s = (await co("GET", "/onboarding")).body;
    assert.equal(s.steps.connect, true);
    assert.equal(s.steps.discover, false);
    assert.equal(s.connection.endpointsText, endpointsText);

    const d = await co("POST", "/onboarding/discover", {});
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(d.body.discovery.source, "your list of endpoints");
    assert.ok(d.body.discovery.entities >= 2, JSON.stringify(d.body.discovery));
    s = (await co("GET", "/onboarding")).body;
    assert.deepEqual(s.sources, { api: true, mcp: false, any: true });
    assert.equal(s.steps.discover, true);
    // Discovery only looked for a spec: GETs, nothing written
    assert.ok(calls.length > 0 && calls.every((c) => c.startsWith("GET ")), calls.join(", "));
  } finally { bare.close(); }
});

test("both sources: tests cover the API and the MCP server; go-live works", async () => {
  const co = await signup("Both Co", "ann@both.test");
  await co("PATCH", "/onboarding/company", { companyName: "Both", productName: "AdPanel", description: "Invoices and contacts for small firms", websiteUrl: "https://both.test" });
  await co("PATCH", "/onboarding/connection", { baseUrl: proxyUrl, authType: "bearer", credentials: { token: "admin-token" }, specText: spec, specName: "openapi.json" });
  await co("POST", "/onboarding/discover", {});
  await connectFlat(co);
  const t = await co("POST", "/onboarding/test", {});
  assert.ok(t.body.results.some((r) => r.source === "mcp") && t.body.results.some((r) => r.source !== "mcp" && r.status === "passed"));
  assert.deepEqual((await co("GET", "/onboarding")).body.sources, { api: true, mcp: true, any: true });
  await finishTraining(co);
  assert.equal((await co("POST", "/onboarding/go-live", {})).status, 201);
});

test("go-live without any source says what to connect", async () => {
  const co = await signup("Empty Co", "ann@empty.test");
  await co("PATCH", "/onboarding/company", { companyName: "Empty", productName: "X", description: "Invoices and contacts for small firms", websiteUrl: "https://empty.test" });
  await finishTraining(co);
  const r = await co("POST", "/onboarding/go-live", {});
  assert.equal(r.status, 422);
  assert.match(r.body.error, /API.*or connect an MCP server/);
});

test("4. approve actions: per-group safe writes on (confirmation stays on), destructive stays off", async () => {
  await flat.reset();
  const co = await signup("Approve Co", "ann@approve.test");
  await connectFlat(co);
  let s = (await co("GET", "/onboarding")).body;
  assert.equal(s.steps.review, true, "nothing to review without an API");
  assert.equal(s.steps.actions, false);
  const before = (await co("GET", "/ai-actions")).body;
  const mcpActions = before.actions.filter((a) => a.source === "mcp");
  assert.ok(mcpActions.filter((a) => a.risk === "read").every((a) => a.enabled), "reads start on");
  assert.ok(mcpActions.filter((a) => a.risk !== "read").every((a) => !a.enabled), "writes start off");
  assert.equal((await co("POST", "/ai-actions/bulk", { op: "enable-safe-writes", module: "no such group" })).status, 404);
  const module = mcpActions.find((a) => a.sourceRef?.endsWith?.("update_invoice_status") || /update invoice status/i.test(a.label)).module;
  const r = await co("POST", "/ai-actions/bulk", { op: "enable-safe-writes", module });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const after = r.body.actions.filter((a) => a.module === module);
  for (const a of after.filter((x) => x.risk === "write")) assert.deepEqual([a.label, a.enabled, a.requiresConfirmation], [a.label, true, true]);
  for (const a of after.filter((x) => x.risk === "destructive" || x.risk === "unknown")) assert.equal(a.enabled, false, a.label);
  assert.ok(r.body.changed.length > 0);
  assert.equal((await co("POST", "/onboarding/actions/done", {})).status, 200);
  s = (await co("GET", "/onboarding")).body;
  assert.equal(s.steps.actions, true);
  assert.equal((await co("GET", "/onboarding/assistant")).body.checklist.find((i) => i.id === "actions").status, "done");
});

test("5. users and roles: signed token needs no /me; roles map to approved actions; no identity is not a blocker", async () => {
  // MCP-only: token mode with no endpoint and no API roles
  await flat.reset();
  const mcpCo = await signup("Token Mcp Co", "ann@token-mcp.test");
  await connectFlat(mcpCo);
  const bad = await mcpCo("PUT", "/onboarding/permissions", { mode: "roles", roles: { admin: [] } });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error, /Signed token/);
  assert.equal((await mcpCo("PUT", "/onboarding/permissions", { mode: "token", roles: { admin: [], viewer: [] } })).status, 200);
  let s = (await mcpCo("GET", "/onboarding")).body;
  assert.equal(s.steps.permissions, true);
  assert.equal(s.permissions.meEndpoint, undefined);
  assert.deepEqual(s.identity, { secret: false, mode: "token" });
  // Retry says what's missing until the secret exists
  let list = (await mcpCo("POST", "/onboarding/assistant/retry", { step: "permissions" })).body.checklist;
  assert.match(list.find((i) => i.id === "permissions").lastError, /widget secret/);
  const { secret } = (await mcpCo("POST", "/widget/identity/secret", {})).body;
  list = (await mcpCo("POST", "/onboarding/assistant/retry", { step: "permissions" })).body.checklist;
  assert.equal(list.find((i) => i.id === "permissions").status, "done");
  assert.equal((await mcpCo("GET", "/onboarding")).body.identity.secret, true);

  // API company: the token's role picks the row of the role map
  const apiCo = await signup("Token Api Co", "ann@token-api.test");
  await apiCo("PATCH", "/onboarding/company", { companyName: "Token Api", productName: "AdPanel", description: "Ads", websiteUrl: "https://tokenapi.test" });
  await apiCo("PATCH", "/onboarding/connection", { baseUrl: proxyUrl, authType: "bearer", credentials: { token: "admin-token" }, specText: spec, specName: "openapi.json" });
  await apiCo("POST", "/onboarding/discover", {});
  assert.equal((await apiCo("PUT", "/onboarding/permissions", { mode: "token", roles: {} })).status, 422, "an API company needs a role");
  assert.equal((await apiCo("PUT", "/onboarding/permissions", { mode: "token", roles: { finance: ["invoice:list", "invoice:mark_paid"], viewer: ["invoice:list"] } })).status, 200);
  await finishTraining(apiCo);
  // No identity yet: go-live still works, with a warning
  const live = await apiCo("POST", "/onboarding/go-live", {});
  assert.equal(live.status, 201);
  assert.match(live.body.warnings[0], /anonymous/);
  const key = (await apiCo("POST", "/widget/identity/secret", {})).body.secret;
  const token = signJwt({ user_id: "f1", name: "Fin", role: "finance", exp: Math.floor(Date.now() / 1000) + 600 }, key);
  const v = await apiCo("POST", "/widget/identity/verify", { token });
  assert.equal(v.body.valid, true, JSON.stringify(v.body));
  assert.deepEqual(v.body.user.permissions.sort(), ["invoice:list", "invoice:mark_paid"]);
  assert.deepEqual((await apiCo("POST", "/onboarding/go-live", {})).body.warnings, []);
});

test("6. setup never sends a non-GET request to the host API or a write tool to the MCP server", () => {
  const writes = hostCalls.filter((c) => !c.startsWith("GET "));
  assert.deepEqual(writes, []);
  assert.ok(hostCalls.length > 0, "the API was used");
  const mcpWrites = flat.calls().filter((c) => WRITE_TOOLS.includes(c.name));
  assert.deepEqual(mcpWrites, []);
  assert.ok(flat.calls().length > 0, "the MCP server was used");
});
