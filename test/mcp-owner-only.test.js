// MCP servers are owner-only to connect, edit and delete (their tools and resources reach every customer): also the
// OAuth sign-in (links a vendor account) and the feature picker (changes what is imported). Agents view and sync.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";

let app, base, owner, agent, db, conn;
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
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "{}" }), dataDir: await mkdtemp(path.join(tmpdir(), "mcp-owner-")) });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  owner = client(); agent = client();
  await owner("POST", "/signup", { company: "Acme", email: "o@acme.test", password: "password-1" });
  await owner("POST", "/team", { email: "agent@acme.test", name: "Agent", password: "password-3" });
  assert.equal((await agent("POST", "/login", { email: "agent@acme.test", password: "password-3" })).status, 200);
  db = app.store.tenant((await owner("GET", "/me")).body.tenant.id);
  const r = await owner("POST", "/onboarding/mcp", { name: "Books", serverUrl: "http://127.0.0.1:9/mcp", authType: "none" });
  assert.equal(r.status, 201); conn = r.body;
});
after(() => { delete process.env.ALLOW_LOCAL_MCP; app.server.close(); });

test("an agent gets 403 for connecting, editing and deleting an MCP server, and nothing changes", async () => {
  const rows = () => JSON.stringify(db.all("mcpConnections")), was = rows();
  for (const [method, p, body] of [
    ["POST", "/onboarding/mcp", { name: "Evil", serverUrl: "https://evil.test/mcp", authType: "none" }],
    ["PATCH", `/onboarding/mcp/${conn.id}`, { serverUrl: "https://evil.test/mcp" }],
    ["PATCH", `/onboarding/mcp/${conn.id}`, { context: { organization_id: "1" } }],
    ["POST", `/onboarding/mcp/${conn.id}/oauth`, { reconnect: true }],
    ["POST", `/onboarding/mcp/${conn.id}/features`, { features: ["a"] }],
    ["DELETE", `/onboarding/mcp/${conn.id}`],
    ["DELETE", "/onboarding/mcp/nope"],
  ]) {
    const r = await agent(method, p, body);
    assert.equal(r.status, 403, `${method} ${p}`); assert.match(r.body.error, /owner/);
  }
  assert.equal(rows(), was);
});

test("an agent can still view, sync, test and re-check a server", async () => {
  assert.equal((await agent("GET", "/onboarding/mcp")).body.length, 1);
  assert.equal((await agent("GET", "/onboarding/mcp/health")).status, 200);
  assert.equal((await agent("GET", `/onboarding/mcp/${conn.id}/crawl`)).status, 200);
  for (const a of ["test", "ping", "discover", "recheck"]) assert.notEqual((await agent("POST", `/onboarding/mcp/${conn.id}/${a}`, {})).status, 403, a);
});

test("the owner can still edit and delete", async () => {
  assert.equal((await owner("PATCH", `/onboarding/mcp/${conn.id}`, { name: "Books 2" })).status, 200);
  assert.equal((await owner("DELETE", `/onboarding/mcp/${conn.id}`)).status, 200);
  assert.equal(db.all("mcpConnections").length, 0);
});

test("the admin panel removes the owner-only MCP controls for agents", async () => {
  const html = await readFile(new URL("../public/admin.html", import.meta.url), "utf8");
  assert.ok(/if \(!mcpState\.owner\) mcpViewOnly\(\);/.test(html));
  for (const s of ["#mcp-add", "[data-mcp-edit]", "[data-mcp-rm]", "[data-mcp-oauth]", "[data-ft-import]"]) assert.ok(new RegExp(`MCP_OWNER_ONLY = ".*${s.replace(/[[\]]/g, "\\$&")}`).test(html), s);
});
