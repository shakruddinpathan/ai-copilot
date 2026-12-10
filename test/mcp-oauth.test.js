// MCP OAuth end to end with the real SDK against a fake vendor (protected resource metadata, authorization server,
// dynamic client registration, PKCE token endpoint): Connect → vendor sign-in → /auth/mcp/callback → connected,
// token refresh, failed refresh → Reconnect, and client credentials. Tokens never reach the admin UI.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";

let app, base, vendor, vbase, admin, pg;
const valid = new Set();
const codes = new Map(); // code → code_challenge
let refreshWorks = true;
const log = [];

before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  vendor = http.createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      const u = new URL(req.url, "http://x"), p = u.pathname;
      const json = (s, o, h = {}) => { res.writeHead(s, { "content-type": "application/json", ...h }); res.end(JSON.stringify(o)); };
      if (p.startsWith("/.well-known/oauth-protected-resource")) return json(200, { resource: `${vbase}/mcp`, authorization_servers: [vbase] });
      if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/openid-configuration") return json(200, {
        issuer: vbase, authorization_endpoint: `${vbase}/authorize`, token_endpoint: `${vbase}/token`, registration_endpoint: `${vbase}/register`,
        response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      });
      if (p === "/register") { log.push("register"); return json(201, { ...JSON.parse(b), client_id: "dcr-client-1" }); }
      if (p === "/token") {
        const f = new URLSearchParams(b), g = f.get("grant_type");
        log.push(`token:${g}`);
        if (g === "client_credentials") { valid.add("cc-access"); return json(200, { access_token: "cc-access", token_type: "Bearer", expires_in: 3600 }); }
        if (g === "authorization_code") {
          const challenge = codes.get(f.get("code"));
          const ok = challenge && createHash("sha256").update(f.get("code_verifier") || "").digest("base64url") === challenge;
          if (!ok) return json(400, { error: "invalid_grant" });
          valid.add("user-access-1");
          return json(200, { access_token: "user-access-1", refresh_token: "user-refresh-1", token_type: "Bearer", expires_in: 3600 });
        }
        if (g === "refresh_token") {
          if (!refreshWorks) return json(400, { error: "invalid_grant" });
          valid.add("user-access-2");
          return json(200, { access_token: "user-access-2", refresh_token: "user-refresh-2", token_type: "Bearer", expires_in: 3600 });
        }
      }
      if (p === "/mcp") {
        if (!valid.has(String(req.headers.authorization || "").replace(/^Bearer /, ""))) { res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${vbase}/.well-known/oauth-protected-resource/mcp"` }); return res.end(); }
        const m = JSON.parse(b || "{}");
        if (!("id" in m)) { res.writeHead(202); return res.end(); }
        if (m.method === "initialize") return json(200, { jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "oauth-vendor", version: "2.0" } } });
        if (m.method === "tools/list") return json(200, { jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "whoami", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] } });
        return json(200, { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => vendor.listen(0, "127.0.0.1", r));
  vbase = `http://127.0.0.1:${vendor.address().port}`;
  pg = new PGlite();
  app = await createApp({ pgClient: pg, model: async () => ({ content: "hi" }), dataDir: await mkdtemp(path.join(tmpdir(), "mcp-oauth-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  let cookie = "";
  admin = async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    const text = await r.text();
    return { status: r.status, body: JSON.parse(text), text };
  };
  await admin("POST", "/signup", { company: "OAuth Co", email: "o@oauth.test", password: "password-1" });
});
after(() => { delete process.env.ALLOW_LOCAL_MCP; app.server.close(); vendor.closeAllConnections?.(); vendor.close(); });

const noTokens = (text) => { for (const t of ["user-access", "user-refresh", "cc-access", "cc-secret-1"]) assert.ok(!text.includes(t), `leaked ${t}`); };

let conn;
test("Connect: returns the vendor's sign-in URL (PKCE, dynamic client registration)", async () => {
  conn = (await admin("POST", "/onboarding/mcp", { name: "Vendor", serverUrl: `${vbase}/mcp`, authType: "oauth" })).body;
  assert.equal(conn.reauthRequired, false);
  const r = await admin("POST", `/onboarding/mcp/${conn.id}/oauth`, {});
  assert.equal(r.status, 200, r.text);
  const u = new URL(r.body.authorizationUrl);
  assert.equal(u.pathname, "/authorize");
  assert.equal(u.searchParams.get("client_id"), "dcr-client-1");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("redirect_uri"), `${base}/auth/mcp/callback`);
  assert.ok(log.includes("register"));
  conn.authUrl = u;
});

test("callback: bad state is refused, the right one exchanges the code and connects", async () => {
  const u = conn.authUrl;
  codes.set("code-1", u.searchParams.get("code_challenge"));
  const bad = await fetch(`${base}/auth/mcp/callback?code=code-1&state=${encodeURIComponent(u.searchParams.get("state").slice(0, -2) + "zz")}`, { redirect: "manual" });
  assert.equal(bad.status, 302);
  assert.match(bad.headers.get("location"), /mcp=error/);
  const good = await fetch(`${base}/auth/mcp/callback?code=code-1&state=${encodeURIComponent(u.searchParams.get("state"))}`, { redirect: "manual" });
  assert.equal(good.status, 302);
  assert.equal(good.headers.get("location"), "/admin?mcp=connected#/setup");
  const list = await admin("GET", "/onboarding/mcp");
  const c = list.body.find((x) => x.id === conn.id);
  assert.equal(c.status, "connected", c.lastError);
  assert.equal(c.auth.signedIn, true);
  assert.equal(c.serverName, "oauth-vendor");
  assert.deepEqual(c.tools.map((t) => t.name), ["whoami"]);
  noTokens(list.text);
  const { rows } = await pg.query("SELECT data::text AS d FROM mcp_connections");
  noTokens(rows.map((r) => r.d).join(""));
});

test("expired access token is refreshed by the SDK and saved", async () => {
  valid.delete("user-access-1");
  const r = await admin("POST", `/onboarding/mcp/${conn.id}/test`, {});
  assert.equal(r.body.status, "connected", r.body.lastError);
  assert.ok(log.includes("token:refresh_token"));
});

test("failed refresh → AUTH_FAILED with Reconnect", async () => {
  valid.clear(); refreshWorks = false;
  const r = await admin("POST", `/onboarding/mcp/${conn.id}/test`, {});
  assert.equal(r.body.status, "error");
  assert.equal(r.body.errorType, "AUTH_FAILED");
  assert.equal(r.body.reauthRequired, true);
  noTokens(r.text);
  const again = await admin("POST", `/onboarding/mcp/${conn.id}/oauth`, { reconnect: true });
  assert.ok(again.body.authorizationUrl, again.text);
});

test("client credentials with the SDK's ClientCredentialsProvider", async () => {
  const c = (await admin("POST", "/onboarding/mcp", { name: "M2M", serverUrl: `${vbase}/mcp`, authType: "client_credentials", auth: { clientId: "m2m", clientSecret: "cc-secret-1", issuer: vbase } })).body;
  const r = await admin("POST", `/onboarding/mcp/${c.id}/test`, {});
  assert.equal(r.body.status, "connected", r.body.lastError);
  assert.ok(log.includes("token:client_credentials"));
  noTokens(r.text);
});

test("Client ID Metadata Document is served", async () => {
  const r = await fetch(`${base}/mcp/client-metadata.json`);
  const doc = await r.json();
  assert.deepEqual(doc.redirect_uris, [`${base}/auth/mcp/callback`]);
  assert.equal(doc.token_endpoint_auth_method, "none");
});
