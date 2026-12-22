// Site keys (create, revoke), going live and running a tool that can change data ("Try a tool") are owner-only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { setupApiCompany, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";

let app, base, owner, agent, co, keyId;
const tools = {};
const client = () => {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
};
const tryPath = (t) => `/onboarding/mcp/${t.connectionId}/tools/${t.id}/try`;
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "{}" }), dataDir: await mkdtemp(path.join(tmpdir(), "live-owner-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  co = await setupApiCompany(app);
  owner = client(); agent = client();
  assert.equal((await owner("POST", "/login", { email: API_EMAIL, password: API_PASSWORD })).status, 200);
  await owner("POST", "/team", { email: "agent@books.test", name: "Agent", password: "password-3" });
  assert.equal((await agent("POST", "/login", { email: "agent@books.test", password: "password-3" })).status, 200);
  const conn = (await owner("POST", "/onboarding/mcp", { name: "Tools", serverUrl: "http://127.0.0.1:9/mcp", authType: "none" })).body;
  for (const risk of ["read", "write", "destructive", "unknown"]) {
    tools[risk] = co.db.insert("mcpTools", { connectionId: conn.id, name: `${risk}_thing`, description: "A tool", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }, riskLevel: risk, enabled: false, requiresConfirmation: true, reviewState: "new" });
  }
  keyId = (await owner("POST", "/api-keys", { name: "Site" })).body.id;
});
after(async () => { delete process.env.ALLOW_LOCAL_MCP; await co.stop(); app.server.close(); });

const snapshot = () => JSON.stringify(["apiKeys", "onboarding", "settings", "toolCalls"].map((t) => co.db.all(t)));

test("an agent gets 403 on creating and revoking site keys and on going live, and nothing changes", async () => {
  const was = snapshot();
  for (const [method, p, body] of [
    ["POST", "/api-keys", { name: "Mine" }],
    ["DELETE", `/api-keys/${keyId}`],
    ["DELETE", "/api-keys/no-such-key"], // no hint whether a key exists
    ["POST", "/onboarding/go-live", { allowedDomains: "evil.test" }],
  ]) { const r = await agent(method, p, body); assert.equal(r.status, 403, `${method} ${p}`); assert.match(r.body.error, /owner/); }
  assert.equal(snapshot(), was);
});

test("an agent gets 403 on trying any tool that isn't read-only: no preview, no confirmHash, no run", async () => {
  const was = snapshot();
  for (const risk of ["write", "destructive", "unknown"]) {
    const { confirmHash } = (await owner("POST", tryPath(tools[risk]), { args: { id: "1" } })).body;
    assert.ok(confirmHash, risk);
    for (const body of [{ args: { id: "1" } }, { args: { id: "1" }, confirmHash }, { args: {} }]) {
      const r = await agent("POST", tryPath(tools[risk]), body);
      assert.equal(r.status, 403, risk); assert.match(r.body.error, /owner/); assert.equal(r.body.confirmHash, undefined);
    }
  }
  assert.equal(snapshot(), was);
});

test("an agent can still list keys, look at a tool and try a read-only one", async () => {
  assert.equal((await agent("GET", "/api-keys")).status, 200);
  assert.equal((await agent("GET", tryPath(tools.write).replace("/try", ""))).status, 200);
  const r = await agent("POST", tryPath(tools.read), { args: { id: "1" } });
  assert.equal(r.status, 200); assert.ok(r.body.error, "it ran: the test server is unreachable");
});

test("the owner can do all of them", async () => {
  const { confirmHash } = (await owner("POST", tryPath(tools.write), { args: { id: "1" } })).body;
  assert.equal((await owner("POST", tryPath(tools.write), { args: { id: "1" }, confirmHash })).status, 200);
  assert.notEqual((await owner("POST", "/onboarding/go-live", {})).status, 403);
  assert.equal((await owner("POST", "/api-keys", { name: "Second" })).status, 201);
  assert.equal((await owner("DELETE", `/api-keys/${keyId}`)).status, 200);
});

test("the admin panel hides or disables these controls for agents", async () => {
  const html = await readFile(new URL("../public/admin.html", import.meta.url), "utf8");
  assert.ok(/OWNER_STEPS = \[[^\]]*"live"\]/.test(html));
  assert.ok(/owner \? `<button class="btn ghost sm" data-revoke=/.test(html));
  assert.ok(/owner \? `<button class="btn ghost sm" id="wgNewKey"/.test(html));
  assert.ok(/const canRun = !t\.write \|\| mc\.owner/.test(html));
});
