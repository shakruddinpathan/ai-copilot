// The API connection and which actions/tools are on are owner-only, on every route that can change them: connection,
// the settings' apiBaseUrl, spec upload, AI Actions, MCP tools, the review step, the role map, two training answers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { setupApiCompany, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";

let app, base, owner, agent, co, tool, actionId;
const client = () => {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body && JSON.stringify(body) });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
};
before(async () => {
  process.env.ALLOW_LOCAL_MCP = "true";
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "{}" }), dataDir: await mkdtemp(path.join(tmpdir(), "act-owner-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  co = await setupApiCompany(app);
  owner = client(); agent = client();
  assert.equal((await owner("POST", "/login", { email: API_EMAIL, password: API_PASSWORD })).status, 200);
  await owner("POST", "/team", { email: "agent@books.test", name: "Agent", password: "password-3" });
  assert.equal((await agent("POST", "/login", { email: "agent@books.test", password: "password-3" })).status, 200);
  const conn = (await owner("POST", "/onboarding/mcp", { name: "Tools", serverUrl: "http://127.0.0.1:9/mcp", authType: "none" })).body;
  tool = co.db.insert("mcpTools", { connectionId: conn.id, name: "get_report", description: "Get a report", inputSchema: { type: "object", properties: {} }, riskLevel: "read", enabled: false, requiresConfirmation: true, reviewState: "new" });
  actionId = (await owner("GET", "/ai-actions")).body.actions.find((a) => a.source === "openapi" && a.risk === "destructive").id;
});
after(async () => { delete process.env.ALLOW_LOCAL_MCP; await co.stop(); app.server.close(); });

const TABLES = ["settings", "manifests", "onboarding", "aiActionSettings", "mcpTools", "trainingAnswers"];
const snapshot = () => JSON.stringify(TABLES.map((t) => co.db.all(t)));

test("an agent gets 403 on every route that changes the API connection, and nothing changes", async () => {
  const was = snapshot();
  for (const [method, p, body] of [
    ["PATCH", "/onboarding/connection", { baseUrl: "https://evil.test", authType: "none" }],
    ["PATCH", "/settings", { apiBaseUrl: "https://evil.test" }],
    ["PATCH", "/settings", { brandColor: "#112233", apiBaseUrl: "https://evil.test" }],
    ["PUT", "/manifest", { spec: "{}" }],
    ["PUT", "/onboarding/permissions", { mode: "roles", meEndpoint: "/evil", roles: { viewer: ["contact:delete"] } }],
  ]) { const r = await agent(method, p, body); assert.equal(r.status, 403, `${method} ${p}`); assert.match(r.body.error, /owner/); }
  assert.equal(snapshot(), was);
});

test("an agent gets 403 on every route that turns an action or tool on or off, and nothing changes", async () => {
  const was = snapshot(), tools = `/onboarding/mcp/${tool.connectionId}/tools`;
  for (const [method, p, body] of [
    ["PATCH", "/ai-actions", { ids: [actionId], enabled: true }],
    ["PATCH", "/ai-actions", { ids: [actionId], allowedRoles: ["viewer"] }],
    ["POST", "/ai-actions/bulk", { op: "enable-safe-writes" }],
    ["PATCH", `${tools}/${tool.id}`, { enabled: true }],
    ["POST", `${tools}/bulk`, { group: "Server tools", action: "approve_read" }],
    ["PUT", "/onboarding/review", { entities: { contact: { enabled: false } } }],
    ["PUT", "/training/answers/actions", { value: ["answer", "delete"] }],
    ["PUT", "/training/answers/%61ctions", { value: ["answer", "delete"] }], // the id is decoded by the route
    ["PUT", `/training/answers/${encodeURIComponent(`tool:${tool.id}`)}`, { value: { audience: "nobody" } }],
  ]) { const r = await agent(method, p, body); assert.equal(r.status, 403, `${method} ${p}`); assert.match(r.body.error, /owner/); }
  assert.equal(snapshot(), was);
});

test("an agent can still view actions and change settings that aren't the API", async () => {
  for (const p of ["/ai-actions", "/ai-actions/history", "/onboarding", "/training", `/onboarding/mcp/${tool.connectionId}/tools/${tool.id}`]) assert.equal((await agent("GET", p)).status, 200, p);
  assert.equal((await agent("PATCH", "/settings", { brandColor: "#112233" })).status, 200);
  assert.equal((await agent("PUT", "/training/answers/role", { value: "Help customers" })).status, 200);
});

test("the owner can change all of them", async () => {
  assert.equal((await owner("PATCH", "/ai-actions", { ids: [actionId], enabled: true })).status, 200);
  assert.equal((await owner("PATCH", `/onboarding/mcp/${tool.connectionId}/tools/${tool.id}`, { enabled: true })).status, 200);
  assert.equal((await owner("PATCH", "/settings", { apiBaseUrl: co.mock.url })).status, 200);
  assert.equal((await owner("PATCH", "/onboarding/connection", { baseUrl: co.mock.url, authType: "none" })).status, 200);
});

test("the admin panel shows these controls to agents as read-only", async () => {
  const html = await readFile(new URL("../public/admin.html", import.meta.url), "utf8");
  assert.ok(/OWNER_STEPS = \["connect", "review", "permissions", "actions", "live"\]/.test(html));
  assert.ok(/if \(!aa\.owner\) aaViewOnly\(\);/.test(html));
  assert.ok(/!mcpState\.owner \? "" : x\.enabled \? `<button[^`]*data-tool-off/.test(html));
});
