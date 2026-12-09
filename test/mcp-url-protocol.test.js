// MCP server URL kept byte for byte (save → encrypt → fetch), masked placeholder never saved, "*" rejected, and
// protocol negotiation with the real SDK client against an in-memory server: server/discover refused → legacy
// initialize (2025-06-18) → connected, era remembered, GET 405 / no Mcp-Session-Id tolerated. No network.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createMemoryStore } from "../lib/saas/store.js";
import { initMcpSecrets } from "../lib/mcp/secrets.js";
import { createMcpService } from "../lib/mcp/service.js";
import { readUrl, getConnection } from "../lib/mcp/connection-store.js";
import { createConnection, updateConnection, connectionHealth } from "../lib/saas/mcp.js";

initMcpSecrets({ key: randomBytes(32).toString("base64"), production: true });
const guard = { env: { NODE_ENV: "production" }, lookup: async () => [{ address: "93.184.216.34", family: 4 }] };
const URL_KEY = "https://example.com/mcp/abc123longkey/message";

let db, requests, server;
beforeEach(() => {
  const store = createMemoryStore({}, () => {});
  db = store.tenant(store.createTenant({ name: "Acme", slug: `acme-${Math.random()}` }).id);
  requests = [];
  server = legacyServer();
});

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const err = (id, code, message) => json(200, { jsonrpc: "2.0", id, error: { code, message } });
const ok = (id, result) => json(200, { jsonrpc: "2.0", id, result });

// A stateless 2025 server like the one that failed in production: no server/discover, no Mcp-Session-Id, GET → 405,
// advertises resources but has no resources/templates/list
function legacyServer({ discover = (m) => err(m.id, -32601, "Method not found: server/discover") } = {}) {
  return (m) => {
    if (m.method === "server/discover") return discover(m);
    if (m.method === "initialize") return ok(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {}, resources: {} }, serverInfo: { name: "photon", version: "1.0.0" } });
    if (m.method?.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (m.method === "tools/list") return ok(m.id, { tools: [{ name: "list_items", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
    if (m.method === "resources/list") return ok(m.id, { resources: [] });
    if (m.method === "tools/call") return err(m.id, -32601, "Method not found: tools/call");
    return err(m.id, -32601, `Method not found: ${m.method}`);
  };
}
const deps = {
  createFetch: ({ onResponse }) => async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init.method || "GET";
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    requests.push({ url, method, rpc: body?.method || null });
    const res = method === "GET" ? json(405, { error: "Method not allowed" }) : method === "DELETE" ? new Response(null, { status: 405 }) : await server(body);
    onResponse?.({ status: res.status, retryAfter: null, url, method });
    return res;
  },
};
const svc = () => createMcpService(db, { deps, guard, publicUrl: "https://copilot.example.com", retryDelayMs: 1 });
const add = (body = {}) => createConnection(db, { name: `S${Math.random()}`, serverUrl: URL_KEY, authType: "url_key", ...body }, { guard });
const rpcs = () => requests.filter((r) => r.rpc).map((r) => r.rpc);

// ---- URL byte for byte ----
test("a URL like https://example.com/mcp/abc123longkey/message reaches fetch unchanged", async () => {
  const c = await add();
  assert.equal(readUrl(db, getConnection(db, c.id)), URL_KEY, "stored exactly as entered");
  await svc().testConnection(c.id);
  assert.ok(requests.length > 2);
  for (const r of requests) assert.equal(r.url, URL_KEY, `${r.method} ${r.rpc} went to ${r.url}`);
});

test("path case, last segment, query string and no trailing slash all survive", async () => {
  const odd = "https://example.com/MCP/Key_AbC/message?token=XyZ&v=1";
  const c = await add({ serverUrl: `  ${odd}  ` });
  assert.equal(readUrl(db, getConnection(db, c.id)), odd);
  await svc().testConnection(c.id);
  for (const r of requests) assert.equal(r.url, odd);
});

test("saving the form with the masked placeholder keeps the old URL", async () => {
  const c = await add();
  for (const masked of [c.serverUrl, "https://example.com/****", "https://example.com/**** saved, leave empty to keep", "", "   "]) {
    await updateConnection(db, c.id, { serverUrl: masked, name: c.name }, { guard });
    assert.equal(readUrl(db, getConnection(db, c.id)), URL_KEY, `kept for ${JSON.stringify(masked)}`);
  }
  assert.equal(c.serverUrl, "https://example.com/****", "the admin view only shows the mask");
});

test("a URL containing * is rejected", async () => {
  await assert.rejects(add({ serverUrl: "https://example.com/mcp/a*b/message" }), (e) => e.status === 422 && /"\*"/.test(e.message));
  const c = await add();
  await assert.rejects(updateConnection(db, c.id, { serverUrl: "https://example.com/mcp/*/message" }, { guard }), (e) => e.status === 422);
  assert.equal(readUrl(db, getConnection(db, c.id)), URL_KEY);
});

// ---- Protocol negotiation ----
test("server/discover → -32601, initialize → 2025-06-18: connected, era saved, next connect skips the probe", async () => {
  const c = await add();
  await svc().testConnection(c.id);
  const row = getConnection(db, c.id);
  assert.equal(row.status, "connected", row.lastError);
  assert.equal(row.protocolVersion, "2025-06-18");
  assert.equal(row.protocolEra, "legacy");
  assert.equal(row.lastError, null, "the probe error is never shown");
  assert.equal(rpcs()[0], "server/discover");
  assert.ok(rpcs().includes("initialize"));
  assert.ok(requests.some((x) => x.method === "GET"), "the GET stream was tried and its 405 tolerated");

  requests = [];
  await svc().testConnection(c.id);
  assert.equal(rpcs()[0], "initialize", "saved legacy era: no server/discover probe");
  assert.ok(!rpcs().includes("server/discover"));
  assert.equal(getConnection(db, c.id).status, "connected");
});

test("any probe failure (HTTP 400, non-JSON body) reconnects with the legacy handshake", async () => {
  server = legacyServer({ discover: () => new Response("<html>bad request</html>", { status: 400, headers: { "content-type": "text/html" } }) });
  const c = await add();
  await svc().testConnection(c.id);
  const row = getConnection(db, c.id);
  assert.equal(row.status, "connected", row.lastError);
  assert.equal(row.protocolEra, "legacy");
});

test("Protocol mode legacy never probes; modern refuses a 2025-only server with the real reason", async () => {
  const c = await add({ protocolMode: "legacy" });
  assert.equal(c.protocolMode, "legacy");
  await svc().testConnection(c.id);
  assert.equal(rpcs()[0], "initialize");
  assert.equal(getConnection(db, c.id).status, "connected");

  const m = await updateConnection(db, c.id, { protocolMode: "modern" }, { guard });
  assert.equal(m.protocolEra, null, "a new mode forgets the saved era");
  await assert.rejects(svc().testConnection(c.id), (e) => e.type === "PROTOCOL_ERROR" && /Modern.*2025-06-18/.test(e.message));
  await assert.rejects(updateConnection(db, c.id, { protocolMode: "2027" }, { guard }), (e) => e.status === 422);
});

test("tools/call uses the saved era, and a protocol error names the refused method and the server's reason", async () => {
  const c = await add();
  await svc().testConnection(c.id);
  requests = [];
  await assert.rejects(svc().callTool(c.id, "list_items", {}, { allowDisabled: true }),
    (e) => e.type === "PROTOCOL_ERROR" && /tools\/call/.test(e.message) && /-32601/.test(e.message) && /Method not found/.test(e.message));
  assert.ok(!rpcs().includes("server/discover"));
});

test("the last request is kept for the health view with long path segments masked", async () => {
  const c = await add({ serverUrl: "https://example.com/mcp/a445d17a45fe7a877c1379977b217a57/message" });
  await svc().testConnection(c.id);
  const h = connectionHealth(db).find((x) => x.id === c.id);
  assert.deepEqual([h.lastRequest.method, h.lastRequest.protocol, h.lastRequest.host, h.lastRequest.path], ["POST", "https:", "example.com", "/mcp/[KEY]/message"]);
  assert.equal(h.lastRequest.status, 200);
  assert.ok(!JSON.stringify(h).includes("a445d17a45fe7a877c1379977b217a57"));
  assert.equal(h.protocolEra, "legacy");
});
