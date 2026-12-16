// MCP client service with a mocked SDK transport/client: every auth type, every error type, SSE fallback,
// pagination, timeouts, retry rules (read-only only) and the OAuth start/finish/reconnect flow. No network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { SdkError, SdkHttpError, SdkErrorCode, ProtocolError, InsufficientScopeError, UnauthorizedError, ClientCredentialsProvider } from "@modelcontextprotocol/client";
import { createMemoryStore } from "../lib/saas/store.js";
import { initMcpSecrets } from "../lib/mcp/secrets.js";
import { createMcpService, finishOAuth } from "../lib/mcp/service.js";
import { StoredOAuthProvider } from "../lib/mcp/oauth.js";
import { readAuth, getConnection } from "../lib/mcp/connection-store.js";
import { createConnection, publicConnection } from "../lib/saas/mcp.js";

initMcpSecrets({ key: randomBytes(32).toString("base64"), production: true });
const guard = { env: { NODE_ENV: "production" }, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
const SECRET_URL = "https://mcp.vendor.com/k/urlKeyS3cr3t999/mcp";
const TOKEN = "tok_live_ABCDEF123456";

// ---- Mock SDK ----
let script, clients, transports, hooks;
class FakeTransport {
  constructor(url, opts) { this.url = url; this.opts = opts; this.kind = this.constructor.kind; transports.push(this); }
  async terminateSession() { this.terminated = true; }
  async finishAuth(params) { return script.finishAuth(this, params); }
}
class FakeStreamable extends FakeTransport { static kind = "streamable_http"; get sessionId() { return "sess-1"; } }
class FakeSSE extends FakeTransport { static kind = "sse_legacy"; }
class FakeClient {
  constructor(info, opts) { this.info = info; this.opts = opts; this.calls = []; clients.push(this); }
  async connect(t, o) { this.transport = t; this.connectOpts = o; await script.connect(t, o, this); }
  getNegotiatedProtocolVersion() { return script.version ?? "2026-07-28"; }
  getServerVersion() { return { name: "vendor-mcp", version: "9.9.0" }; }
  getInstructions() { return script.instructions; }
  getServerCapabilities() { return script.caps ?? { tools: {}, resources: {}, prompts: {} }; }
  listTools(p, o) { this.calls.push(["tools", p, o]); return script.list("tools", p, o); }
  listResources(p, o) { this.calls.push(["resources", p, o]); return script.list("resources", p, o); }
  listResourceTemplates(p, o) { this.calls.push(["resourceTemplates", p, o]); return script.list("resourceTemplates", p, o); }
  listPrompts(p, o) { this.calls.push(["prompts", p, o]); return script.list("prompts", p, o); }
  callTool(p, o) { this.calls.push(["callTool", p, o]); return script.callTool(p, o, this); }
  readResource(p, o) { this.calls.push(["readResource", p, o]); return script.readResource(p, o); }
  async close() { this.closed = true; }
}
const deps = {
  Client: FakeClient, StreamableHTTPClientTransport: FakeStreamable, SSEClientTransport: FakeSSE,
  createFetch: ({ onResponse }) => { hooks.onResponse = onResponse; return async () => { throw new Error("no network in unit tests"); }; },
};
const TOOLS = [
  { name: "list_orders", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "update_order", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "delete_order", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
];
const pages = {
  tools: [{ tools: TOOLS.slice(0, 2), nextCursor: "t2" }, { tools: TOOLS.slice(2) }],
  resources: [{ resources: [{ uri: "orders://recent", name: "Recent" }], nextCursor: "r2" }, { resources: [{ uri: "orders://old", name: "Old" }] }],
  resourceTemplates: [{ resourceTemplates: [{ uriTemplate: "orders://{id}", name: "Order" }] }],
  prompts: [{ prompts: [{ name: "summarize", arguments: [{ name: "id", required: true }] }], nextCursor: "p2" }, { prompts: [{ name: "draft" }] }],
};
const defaultScript = () => ({
  connect: async () => {},
  list: async (kind, p) => { const i = p?.cursor ? 1 : 0; return pages[kind][i]; },
  callTool: async () => ({ content: [{ type: "text", text: "done" }] }),
  readResource: async ({ uri }) => ({ contents: [{ uri, text: "hello" }] }),
  finishAuth: async () => {},
  instructions: "Use me for orders.",
});

let store, db;
beforeEach(() => {
  script = defaultScript(); clients = []; transports = []; hooks = {};
  store = createMemoryStore({}, () => {});
  db = store.tenant(store.createTenant({ name: "Acme", slug: `acme-${Math.random()}` }).id);
});
const svc = (o = {}) => createMcpService(db, { deps, guard, publicUrl: "https://copilot.example.com", retryDelayMs: 1, ...o });
const add = (body) => createConnection(db, { name: `S${Math.random()}`, serverUrl: SECRET_URL, ...body }, { guard });
async function connected(body = {}) {
  const c = await add(body);
  await svc().testConnection(c.id);
  db.update("mcpTools", { connectionId: c.id }, { enabled: true });
  clients = []; transports = [];
  return c;
}
const noLeak = (s) => { for (const x of ["urlKeyS3cr3t999", TOKEN, "hdr-val-777", "cc-secret-888", "refresh-xyz"]) assert.ok(!String(s).includes(x), `leaked ${x}: ${s}`); };
const rejectsType = async (p, type, re) => {
  const e = await p.then(() => assert.fail("expected an error"), (err) => err);
  assert.equal(e.type, type, `${e.type}: ${e.message}`);
  if (re) assert.match(e.message, re);
  noLeak(e.message);
  return e;
};

// ---- Connect, metadata, pagination, caching ----
test("testConnection: version negotiation 'auto', saves version/server/instructions, paginates every list, closes", async () => {
  const c = await add({});
  const r = await svc().testConnection(c.id);
  const cl = clients[0];
  assert.deepEqual(cl.opts.versionNegotiation, { mode: "auto" });
  assert.equal(transports[0].kind, "streamable_http");
  assert.equal(String(transports[0].url), SECRET_URL);
  assert.equal(cl.connectOpts.timeout, 15_000);
  assert.deepEqual(cl.calls.map(([k, p]) => `${k}:${p?.cursor || "-"}`), ["tools:-", "tools:t2", "resources:-", "resources:r2", "resourceTemplates:-", "prompts:-", "prompts:p2", "readResource:-", "readResource:-", "callTool:-"], "then one self-check call for the read tool");
  assert.ok(cl.calls.filter(([k]) => k !== "readResource" && k !== "callTool").every(([, , o]) => o.timeout === 15_000), "list calls use the 15 s list timeout");
  assert.equal(r.documents, 2, "text resources are read for the knowledge base");
  assert.ok(cl.closed && transports[0].terminated, "connect per request: session closed");
  assert.equal(r.tools.total, 3);
  const row = getConnection(db, c.id);
  assert.deepEqual([row.status, row.protocolVersion, row.serverName, row.serverVersion, row.serverInstructions], ["connected", "2026-07-28", "vendor-mcp", "9.9.0", "Use me for orders."]);
  assert.equal(row.resources.length, 2);
  assert.equal(row.resourceTemplates.length, 1);
  assert.equal(row.prompts.length, 2);
  assert.deepEqual(db.all("mcpTools", { connectionId: c.id }).map((t) => [t.name, t.riskLevel, t.enabled]), [["list_orders", "read", true], ["update_order", "write", false], ["delete_order", "destructive", false]], "read tools start on (AI Actions defaults)");
});

test("lists are skipped when the server doesn't advertise the capability", async () => {
  script.caps = { tools: {} };
  const c = await add({});
  await svc().testConnection(c.id);
  assert.deepEqual([...new Set(clients[0].calls.map(([k]) => k))], ["tools", "callTool"], "no other lists; the read tool's self-check");
});

test("callTool uses the cached tool list (no tools/list), the 25 s default and a per-call timeout", async () => {
  const c = await connected();
  const r = await svc().callTool(c.id, "list_orders", { status: "open" });
  assert.deepEqual(r.content, [{ type: "text", text: "done" }]);
  assert.deepEqual(clients[0].calls.map(([k]) => k), ["callTool"]);
  assert.deepEqual(clients[0].calls[0][1], { name: "list_orders", arguments: { status: "open" } });
  assert.equal(clients[0].calls[0][2].timeout, 25_000);
  await svc().callTool(c.id, "list_orders", {}, { timeoutMs: 5000 });
  assert.equal(clients[1].calls[0][2].timeout, 5000);
  db.update("mcpConnections", { id: c.id }, { toolTimeoutMs: 40_000 });
  await svc().callTool(c.id, "list_orders", {});
  assert.equal(clients[2].calls[0][2].timeout, 40_000, "configurable per connection");
});

test("callTool refuses unknown and disabled tools without contacting the server", async () => {
  const c = await connected();
  await rejectsType(svc().callTool(c.id, "nope", {}), "NOT_FOUND");
  db.update("mcpTools", { connectionId: c.id, name: "delete_order" }, { enabled: false });
  await rejectsType(svc().callTool(c.id, "delete_order", {}), "PERMISSION_DENIED", /turned off/);
  assert.equal(clients.length, 0);
});

test("readResource returns contents", async () => {
  const c = await connected();
  const r = await svc().readResource(c.id, "orders://recent");
  assert.deepEqual(r.contents, [{ uri: "orders://recent", text: "hello" }]);
});

// ---- Transport fallback ----
test("Streamable HTTP failing on an older server falls back to SSE and saves transport = sse_legacy", async () => {
  script.connect = async (t) => { if (t.kind === "streamable_http") throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Error POSTing to endpoint: secret body", { status: 405 }); };
  const c = await add({});
  const r = await svc().testConnection(c.id);
  assert.equal(r.fellBack, true);
  assert.deepEqual(transports.map((t) => t.kind), ["streamable_http", "sse_legacy"]);
  assert.equal(getConnection(db, c.id).transport, "sse_legacy");
  transports = [];
  await svc().testConnection(c.id);
  assert.deepEqual(transports.map((t) => t.kind), ["sse_legacy"], "next time SSE is used directly");
});

test("no SSE fallback for auth failures, rate limits or timeouts", async () => {
  for (const err of [new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, "x", { status: 401 }), new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 429 }), new SdkError(SdkErrorCode.RequestTimeout, "x")]) {
    transports = [];
    script.connect = async () => { throw err; };
    const c = await add({});
    await assert.rejects(svc().testConnection(c.id));
    assert.deepEqual(transports.map((t) => t.kind), ["streamable_http"]);
    assert.equal(getConnection(db, c.id).transport, "streamable_http");
  }
});

// ---- Error types ----
test("AUTH_FAILED: 401, 403 at connect, invalid client credentials", async () => {
  for (const [err, re] of [
    [new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, `401 for ${SECRET_URL}`, { status: 401 }), /HTTP 401/],
    [new SdkHttpError(SdkErrorCode.ClientHttpForbidden, "403", { status: 403 }), /HTTP 403/],
    [new UnauthorizedError("no token"), /rejected the credentials/],
  ]) {
    script.connect = async () => { throw err; };
    const c = await add({ authType: "bearer", auth: { token: TOKEN } });
    await rejectsType(svc().testConnection(c.id), "AUTH_FAILED", re);
    const row = getConnection(db, c.id);
    assert.equal(row.status, "error");
    assert.equal(row.errorType, "AUTH_FAILED");
    noLeak(row.lastError);
  }
});

test("NOT_FOUND: wrong URL (404 on both transports) and DNS failure", async () => {
  script.connect = async () => { throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "nope", { status: 404 }); };
  let c = await add({});
  await rejectsType(svc().testConnection(c.id), "NOT_FOUND", /Check the URL/);
  assert.deepEqual(transports.map((t) => t.kind), ["streamable_http", "sse_legacy"]);
  script.connect = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); };
  c = await add({});
  await rejectsType(svc().testConnection(c.id), "NOT_FOUND", /DNS/);
});

test("PERMISSION_DENIED: 403 on a call, insufficient scope, and a vendor 'not authorized' tool result", async () => {
  const c = await connected();
  script.callTool = async () => { throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 403 }); };
  await rejectsType(svc().callTool(c.id, "update_order", {}), "PERMISSION_DENIED", /authorize this tool|role/);
  script.callTool = async () => { throw new InsufficientScopeError("scope"); };
  await rejectsType(svc().callTool(c.id, "update_order", {}), "PERMISSION_DENIED", /scope/);
  script.callTool = async () => ({ isError: true, content: [{ type: "text", text: "User is not authorized to call update_order (missing role billing_admin)" }] });
  const e = await rejectsType(svc().callTool(c.id, "update_order", {}), "PERMISSION_DENIED");
  assert.match(e.message, /not authorized/);
  script.callTool = async () => { throw new ProtocolError(-32000, "Permission denied for this user"); };
  await rejectsType(svc().callTool(c.id, "update_order", {}), "PERMISSION_DENIED");
});

test("TIMEOUT: SDK request timeout and a server that never answers", async () => {
  const c = await connected();
  script.callTool = async () => { throw new SdkError(SdkErrorCode.RequestTimeout, "Request timed out"); };
  await rejectsType(svc().callTool(c.id, "list_orders", {}), "TIMEOUT", /took too long/);
  script.callTool = () => new Promise(() => {}); // hangs
  const t0 = Date.now();
  await rejectsType(svc({ listTimeoutMs: 200 }).callTool(c.id, "update_order", {}, { timeoutMs: 1000 }), "TIMEOUT", /took too long to respond \(over 1 s\)/);
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(clients.at(-1).closed, "closed after the timeout");
  script.connect = () => new Promise(() => {});
  const d = await add({});
  await rejectsType(svc({ listTimeoutMs: 200 }).testConnection(d.id), "TIMEOUT");
});

test("RATE_LIMITED: 429 with Retry-After", async () => {
  const c = await connected();
  script.callTool = async () => { hooks.onResponse({ status: 429, retryAfter: "7" }); throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 429 }); };
  const e = await rejectsType(svc().callTool(c.id, "list_orders", {}), "RATE_LIMITED", /in 7 s/);
  assert.equal(e.retryAfter, 7);
  assert.equal(clients.length, 1, "rate limits are not retried");
  script.callTool = async () => { hooks.onResponse({ status: 429, retryAfter: null }); throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 429 }); };
  assert.equal((await rejectsType(svc().callTool(c.id, "list_orders", {}), "RATE_LIMITED", /later/)).retryAfter, null);
});

test("PROTOCOL_ERROR: unsupported version and invalid responses", async () => {
  script.connect = async () => { throw new SdkError(SdkErrorCode.EraNegotiationFailed, "no version"); };
  const c = await add({});
  await rejectsType(svc().testConnection(c.id), "PROTOCOL_ERROR", /protocol version/);
  script.connect = async () => {};
  const d = await connected();
  script.callTool = async () => { throw new SdkError(SdkErrorCode.InvalidResult, "bad"); };
  await rejectsType(svc().callTool(d.id, "update_order", {}), "PROTOCOL_ERROR", /doesn't follow the MCP protocol/);
  script.callTool = async () => { throw new SyntaxError("Unexpected token <"); };
  await rejectsType(svc().callTool(d.id, "update_order", {}), "PROTOCOL_ERROR", /valid JSON/);
});

test("SERVER_ERROR: 5xx and JSON-RPC internal errors", async () => {
  const c = await connected();
  script.callTool = async () => { throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 503 }); };
  await rejectsType(svc().callTool(c.id, "update_order", {}), "SERVER_ERROR", /HTTP 503/);
  script.callTool = async () => { throw new ProtocolError(-32603, `db down at ${SECRET_URL} with ${TOKEN}`); };
  await rejectsType(svc().callTool(c.id, "update_order", {}), "SERVER_ERROR");
});

test("TOOL_ERROR: isError result, redacted", async () => {
  const c = await connected({ authType: "bearer", auth: { token: TOKEN } });
  script.callTool = async () => ({ isError: true, content: [{ type: "text", text: `Order 42 is already shipped (called ${SECRET_URL} with Bearer ${TOKEN})` }] });
  const e = await rejectsType(svc().callTool(c.id, "update_order", {}), "TOOL_ERROR", /already shipped/);
  noLeak(JSON.stringify(e.result));
});

// ---- Retry rules ----
const netError = () => Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
test("read-only calls retry once on network errors and 5xx", async () => {
  const c = await connected();
  let n = 0;
  script.callTool = async () => { if (n++ === 0) throw netError(); return { content: [{ type: "text", text: "second try" }] }; };
  assert.equal((await svc().callTool(c.id, "list_orders", {})).content[0].text, "second try");
  assert.equal(clients.length, 2, "fresh connection for the retry");
  n = 0; clients = [];
  script.readResource = async () => { if (n++ === 0) throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 502 }); return { contents: [] }; };
  await svc().readResource(c.id, "orders://recent");
  assert.equal(clients.length, 2);
  clients = [];
  script.readResource = async () => { throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 500 }); };
  await rejectsType(svc().readResource(c.id, "orders://recent"), "SERVER_ERROR");
  assert.equal(clients.length, 2, "only one retry");
});

test("write and destructive tool calls are never retried", async () => {
  const c = await connected();
  for (const tool of ["update_order", "delete_order"]) {
    clients = [];
    script.callTool = async () => { throw netError(); };
    await rejectsType(svc().callTool(c.id, tool, {}), "SERVER_ERROR", /network/);
    assert.equal(clients.length, 1, `${tool} must not be retried`);
    clients = [];
    script.callTool = async () => { throw new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "x", { status: 500 }); };
    await rejectsType(svc().callTool(c.id, tool, {}), "SERVER_ERROR");
    assert.equal(clients.length, 1);
  }
});

test("timeouts and 4xx are not retried even for read-only calls", async () => {
  const c = await connected();
  script.callTool = async () => { throw new SdkError(SdkErrorCode.RequestTimeout, "x"); };
  await rejectsType(svc().callTool(c.id, "list_orders", {}), "TIMEOUT");
  assert.equal(clients.length, 1);
});

// ---- Auth types ----
test("auth none / url_key: no headers, no provider; the key stays inside the URL", async () => {
  for (const authType of ["none", "url_key"]) {
    transports = [];
    const c = await add({ authType });
    await svc().testConnection(c.id);
    assert.equal(transports[0].opts.requestInit, undefined);
    assert.equal(transports[0].opts.authProvider, undefined);
    assert.equal(typeof transports[0].opts.fetch, "function", "guarded fetch is always used");
  }
});

test("auth bearer and custom_headers: sent through requestInit headers", async () => {
  let c = await add({ authType: "bearer", auth: { token: TOKEN } });
  await svc().testConnection(c.id);
  assert.deepEqual(transports[0].opts.requestInit.headers, { Authorization: `Bearer ${TOKEN}` });
  transports = [];
  c = await add({ authType: "custom_headers", auth: { headers: [{ name: "X-Api-Key", value: "hdr-val-777" }, { name: "X-Org", value: "acme1234" }] } });
  await svc().testConnection(c.id);
  assert.deepEqual(transports[0].opts.requestInit.headers, { "X-Api-Key": "hdr-val-777", "X-Org": "acme1234" });
});

test("auth client_credentials: the SDK's ClientCredentialsProvider, token persisted encrypted and reused", async () => {
  const c = await add({ authType: "client_credentials", auth: { clientId: "cid", clientSecret: "cc-secret-888", issuer: "https://auth.vendor.com" } });
  script.connect = async (t) => { await t.opts.authProvider.saveTokens({ access_token: "cc-access-1", token_type: "Bearer", expires_in: 3600 }); };
  await svc().testConnection(c.id);
  const p = transports[0].opts.authProvider;
  assert.ok(p instanceof ClientCredentialsProvider);
  const raw = JSON.stringify(getConnection(db, c.id));
  assert.ok(!raw.includes("cc-access-1") && !raw.includes("cc-secret-888"), "stored encrypted");
  assert.equal(readAuth(db, getConnection(db, c.id)).tokens.access_token, "cc-access-1");
  script.connect = async () => {};
  transports = [];
  await svc().testConnection(c.id);
  assert.equal((await transports[0].opts.authProvider.tokens()).access_token, "cc-access-1", "a new request reuses the saved token");
});

test("auth oauth: not signed in → AUTH_FAILED + Reconnect, without contacting the server", async () => {
  const c = await add({ authType: "oauth" });
  const e = await rejectsType(svc().callTool(c.id, "x", {}).catch((x) => x.type === "NOT_FOUND" ? svc().testConnection(c.id) : Promise.reject(x)), "AUTH_FAILED", /Connect/);
  assert.equal(e.reauth, true);
  assert.equal(transports.length, 0);
  assert.equal(publicConnection(db, getConnection(db, c.id)).reauthRequired, true);
});

test("auth oauth: start → authorization URL (PKCE state saved) → callback exchanges the code → connected", async () => {
  const c = await add({ authType: "oauth", auth: { scope: "orders:read" } });
  let provider;
  script.connect = async (t) => {
    provider = t.opts.authProvider;
    if (provider.tokens()) return;
    await provider.saveCodeVerifier("verifier-123");
    const state = await provider.state();
    await provider.redirectToAuthorization(new URL(`https://auth.vendor.com/authorize?client_id=x&code_challenge=abc&state=${state}`));
    throw new UnauthorizedError("redirect");
  };
  const r = await svc().startOAuth(c.id);
  assert.ok(provider instanceof StoredOAuthProvider);
  assert.equal(provider.redirectUrl, "https://copilot.example.com/auth/mcp/callback");
  assert.equal(provider.clientMetadataUrl, "https://copilot.example.com/mcp/client-metadata.json", "CIMD when PUBLIC_URL is https");
  assert.equal(provider.clientMetadata.scope, "orders:read");
  const authUrl = new URL(r.authorizationUrl);
  assert.equal(authUrl.host, "auth.vendor.com");
  const state = authUrl.searchParams.get("state");

  // Wrong or replayed state is refused
  // Always a different last character: a fixed "x" equalled the real state 1 time in 64 and used it up (flaky test)
  const wrong = state.slice(0, -1) + (state.endsWith("x") ? "y" : "x");
  assert.notEqual(wrong, state);
  assert.equal((await finishOAuth(store, new URLSearchParams({ code: "c", state: wrong }), { deps, guard })).ok, false);
  script.finishAuth = async (t, params) => { assert.equal(params.get("code"), "the-code"); assert.equal(t.opts.authProvider.codeVerifier(), "verifier-123"); await t.opts.authProvider.saveTokens({ access_token: "oauth-access", refresh_token: "refresh-xyz", token_type: "Bearer" }); };
  const done = await finishOAuth(store, new URLSearchParams({ code: "the-code", state }), { deps, guard, publicUrl: "https://copilot.example.com" });
  assert.equal(done.ok, true, done.message);
  const row = getConnection(db, c.id);
  assert.equal(row.status, "connected");
  const auth = readAuth(db, row);
  assert.equal(auth.oauth.tokens.refresh_token, "refresh-xyz");
  assert.equal(auth.oauth.codeVerifier, undefined, "verifier cleared");
  assert.ok(!JSON.stringify(row).includes("refresh-xyz"), "tokens stored encrypted");
  assert.equal((await finishOAuth(store, new URLSearchParams({ code: "the-code", state }), { deps, guard })).ok, false, "state is single use");
});

test("auth oauth: refreshed tokens are saved; a failed refresh flags Reconnect", async () => {
  const c = await add({ authType: "oauth" });
  const { saveAuth } = await import("../lib/mcp/connection-store.js");
  const a = readAuth(db, getConnection(db, c.id));
  saveAuth(db, c.id, { ...a, oauth: { tokens: { access_token: "old", refresh_token: "refresh-xyz", token_type: "Bearer" } } });
  script.connect = async (t) => { await t.opts.authProvider.saveTokens({ access_token: "new-access", refresh_token: "refresh-xyz", token_type: "Bearer" }); };
  await svc().testConnection(c.id);
  assert.equal(readAuth(db, getConnection(db, c.id)).oauth.tokens.access_token, "new-access");
  db.update("mcpTools", { connectionId: c.id }, { enabled: true });

  // Refresh fails: SDK invalidates tokens, asks for a new authorization, throws UnauthorizedError
  script.connect = async (t) => { await t.opts.authProvider.invalidateCredentials("tokens"); await t.opts.authProvider.redirectToAuthorization(new URL("https://auth.vendor.com/authorize")); throw new UnauthorizedError("x"); };
  const e = await rejectsType(svc().callTool(c.id, "list_orders", {}), "AUTH_FAILED", /Reconnect/);
  assert.equal(e.reauth, true);
  const pub = publicConnection(db, getConnection(db, c.id));
  assert.equal(pub.reauthRequired, true);
  assert.equal(pub.status, "error");
  assert.equal(pub.auth.signedIn, false);
});

test("auth oauth: Reconnect forgets old tokens and starts a new authorization", async () => {
  const c = await add({ authType: "oauth", auth: { clientId: "pre-registered", clientSecret: "cc-secret-888" } });
  const { saveAuth } = await import("../lib/mcp/connection-store.js");
  saveAuth(db, c.id, { ...readAuth(db, getConnection(db, c.id)), oauth: { tokens: { access_token: "stale" } } });
  let sawTokens;
  script.connect = async (t) => { const p = t.opts.authProvider; sawTokens = p.tokens(); assert.deepEqual(p.clientInformation(), { client_id: "pre-registered", client_secret: "cc-secret-888" }); assert.equal(p.clientMetadataUrl, undefined, "pre-registered client: no CIMD"); await p.redirectToAuthorization(new URL("https://auth.vendor.com/authorize?x=1")); throw new UnauthorizedError("x"); };
  const r = await svc().startOAuth(c.id, { reconnect: true });
  assert.equal(sawTokens, undefined);
  assert.match(r.authorizationUrl, /^https:\/\/auth\.vendor\.com\/authorize/);
});

test("no CIMD without an https PUBLIC_URL (dynamic client registration fallback)", async () => {
  const c = await add({ authType: "oauth" });
  let p;
  script.connect = async (t) => { p = t.opts.authProvider; await p.redirectToAuthorization(new URL("https://auth.vendor.com/a")); throw new UnauthorizedError("x"); };
  await svc({ publicUrl: "http://localhost:3000" }).startOAuth(c.id);
  assert.equal(p.clientMetadataUrl, undefined);
  p.saveClientInformation({ client_id: "dcr-123" });
  assert.equal(readAuth(db, getConnection(db, c.id)).oauth.client.client_id, "dcr-123");
});
