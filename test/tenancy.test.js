// Multi-tenancy: signup/login, tenant-scoped admin API, widget keys, and isolation between tenants.
import { PGlite } from "@electric-sql/pglite";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { setupApiCompany, API_KEY, API_EMAIL, API_PASSWORD } from "./helpers/api-company.js";
import { createPgStore } from "../lib/saas/pg-store.js";

const SPEC = { openapi: "3.0.0", info: { title: "Helpdesk" }, paths: {
  "/tickets": { get: { operationId: "listTickets" }, post: { operationId: "createTicket", requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/Ticket" } } } } } },
  "/tickets/{id}": { get: { operationId: "getTicket" } },
}, components: { schemas: { Ticket: { type: "object", properties: { id: { type: "integer" }, subject: { type: "string" } }, required: ["subject"] } } } };

let app, base, dataDir, pg;
let apiCo;
before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "tenancy-"));
  pg = new PGlite();
  app = await createApp({ pgClient: pg, model: async () => ({ content: "ok" }), dataDir });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  apiCo = await setupApiCompany(app);
});
after(() => { apiCo?.stop(); app.server.close(); });

// Minimal cookie-keeping client per tenant admin
function client() {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
}
const copilot = (key, method, p, body) => fetch(base + "/copilot" + p, { method, headers: { "content-type": "application/json", origin: base, ...(key ? { "x-copilot-key": key } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));

let acme, globex, acmeKey, globexKey;
test("companies sign up and get their own tenant, admin session and widget key", async () => {
  acme = client(); globex = client();
  const a = await acme("POST", "/signup", { company: "Acme", name: "Ann", email: "ann@acme.test", password: "password-1" });
  const g = await globex("POST", "/signup", { company: "Globex", name: "Gus", email: "gus@globex.test", password: "password-2" });
  assert.equal(a.status, 201); assert.equal(g.status, 201);
  assert.notEqual(a.body.tenant.id, g.body.tenant.id);
  assert.match(a.body.apiKey, /^pk_/);
  acmeKey = a.body.apiKey; globexKey = g.body.apiKey;
  for (const c of [acme, globex]) assert.equal((await c("PATCH", "/settings", { allowedDomains: "127.0.0.1" })).status, 200);
  assert.equal((await acme("GET", "/me")).body.tenant.name, "Acme");
  assert.equal((await globex("GET", "/me")).body.tenant.name, "Globex");
});

test("signup validation, duplicate email and login", async () => {
  const c = client();
  assert.equal((await c("POST", "/signup", { company: "X", email: "bad", password: "password-1" })).status, 422);
  assert.equal((await c("POST", "/signup", { company: "X", email: "x@x.test", password: "short" })).status, 422);
  assert.equal((await c("POST", "/signup", { company: "Acme 2", email: "ann@acme.test", password: "password-1" })).status, 409);
  assert.equal((await c("POST", "/login", { email: "ann@acme.test", password: "wrong-pass" })).status, 401);
  const ok = await c("POST", "/login", { email: "ANN@acme.test", password: "password-1" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.tenant.name, "Acme");
  assert.equal((await c("POST", "/logout", {})).status, 200);
  assert.equal((await c("GET", "/me")).status, 401);
});

test("admin API requires a session and JSON for writes", async () => {
  assert.equal((await client()("GET", "/settings")).status, 401);
  const r = await fetch(base + "/admin/api/login", { method: "POST", body: "email=a&password=b", headers: { "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(r.status, 415);
});

test("settings, API keys and manifests are isolated per tenant", async () => {
  await acme("PATCH", "/settings", { assistantName: "Acme Bot", apiBaseUrl: "http://127.0.0.1:1" });
  assert.equal((await acme("GET", "/settings")).body.assistantName, "Acme Bot");
  assert.equal((await globex("GET", "/settings")).body.assistantName, "Globex Copilot");
  assert.equal((await acme("PATCH", "/settings", { apiBaseUrl: "file:///etc/passwd" })).status, 422);

  const up = await acme("PUT", "/manifest", { spec: SPEC });
  assert.deepEqual(up.body.entities, ["ticket"]);
  assert.deepEqual(Object.keys((await globex("GET", "/manifest")).body.entities), []);

  const acmeKeys = (await acme("GET", "/api-keys")).body;
  const globexKeys = (await globex("GET", "/api-keys")).body;
  assert.equal(acmeKeys.length, 1);
  assert.ok(!JSON.stringify(acmeKeys).includes(acmeKey), "full key is never returned again");
  assert.equal((await globex("DELETE", `/api-keys/${acmeKeys[0].id}`)).status, 404, "cannot revoke another tenant's key");
  assert.equal((await copilot(acmeKey, "GET", "/manifest")).status, 200, "key still valid");
  assert.notEqual(acmeKeys[0].id, globexKeys[0].id);
});

test("copilot routes resolve the tenant from the widget key", async () => {
  assert.equal((await copilot(null, "GET", "/manifest")).status, 401);
  assert.equal((await copilot("pk_nope", "GET", "/manifest")).status, 401);
  // Anonymous visitors only see what they may use: open Acme's ticket lookup to them, then each key shows its own company
  assert.deepEqual(Object.keys((await copilot(acmeKey, "GET", "/manifest")).body.entities), [], "nothing opened to anonymous visitors yet");
  assert.equal((await acme("PATCH", "/ai-actions", { ids: [(await acme("GET", "/ai-actions")).body.actions.find((a) => a.risk === "read").id], allowAnonymous: true })).status, 200);
  assert.deepEqual(Object.keys((await copilot(acmeKey, "GET", "/manifest")).body.entities), ["ticket"]);
  assert.deepEqual(Object.keys((await copilot(globexKey, "GET", "/manifest")).body.entities), []);
  const booksManifest = await fetch(base + "/copilot/manifest", { headers: { origin: base, "x-copilot-key": API_KEY, authorization: "Bearer admin-token" } }).then((r) => r.json());
  assert.ok(Object.keys(booksManifest.entities).includes("invoice"), "each key resolves its own company");
  // A company without an API URL never falls back to another company's or this server's API
  const g = await copilot(globexKey, "POST", "/chat", { message: "list invoices" });
  assert.equal(g.status, 503);
});

test("revoked keys stop working", async () => {
  const created = (await globex("POST", "/api-keys", { name: "Staging" })).body;
  assert.equal((await copilot(created.key, "GET", "/manifest")).status, 200);
  await globex("DELETE", `/api-keys/${created.id}`, {});
  assert.equal((await copilot(created.key, "GET", "/manifest")).status, 401);
});

test("chat logs and audit are scoped to the tenant that owns the key", async () => {
  const r = await fetch(base + "/copilot/chat", { method: "POST", headers: { "content-type": "application/json", "x-copilot-key": API_KEY, authorization: "Bearer admin-token", origin: base }, body: JSON.stringify({ message: "hello", sessionId: "s1" }) });
  assert.equal(r.status, 200);
  const books = app.store.tenant(apiCo.tenantId);
  assert.ok(books.all("chatLogs").some((l) => l.text === "hello" && l.role === "user"));
  assert.deepEqual((await acme("GET", "/chat-logs")).body, []);
  assert.deepEqual((await globex("GET", "/chat-logs")).body, []);
  assert.deepEqual((await acme("GET", "/audit")).body.filter((e) => e.kind !== "setup" && e.kind !== "ai-action"), [], "no copilot activity from another company's key reaches Acme");
});

test("store: scoped queries cannot read or write other tenants' rows", () => {
  const ids = app.store;
  const a = ids.tenant((ids.findAdminByEmail("ann@acme.test")).tenantId);
  const g = ids.tenant((ids.findAdminByEmail("gus@globex.test")).tenantId);
  const row = a.insert("chatLogs", { text: "secret", tenantId: g.tenantId });
  assert.equal(row.tenantId, a.tenantId, "tenantId cannot be overridden on insert");
  assert.equal(g.all("chatLogs").length, 0);
  assert.deepEqual(g.update("chatLogs", { id: row.id }, { text: "pwned" }), []);
  assert.equal(g.remove("chatLogs", { id: row.id }), 0);
  a.update("chatLogs", { id: row.id }, { tenantId: g.tenantId });
  assert.equal(a.get("chatLogs", { id: row.id }).tenantId, a.tenantId, "tenantId cannot be changed on update");
  assert.throws(() => app.store.tenant("nope"), /Unknown tenant/);
  assert.throws(() => a.all("tenants"), /Unknown tenant table/);
});

test("data persists across restarts", async () => {
  await app.store.flush();
  const reloaded = await createPgStore(pg);
  assert.ok(reloaded.findAdminByEmail("gus@globex.test"));
});

test("restarting reloads the same companies instead of creating new ones", async () => {
  await app.store.flush();
  const count = app.store.tenantIds().length;
  const again = await createApp({ pgClient: pg, model: async () => ({ content: "ok" }), dataDir });
  assert.equal(again.store.tenantIds().length, count);
  assert.equal(again.store.findTenantBySlug("books").id, apiCo.tenantId);
  again.server.close();
});
