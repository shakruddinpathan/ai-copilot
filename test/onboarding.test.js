// Setup wizard: company basics, API connection, discovery, read-only tests, review, permissions,
// playground and go-live. The OpenAPI mock (tests/golden/mocks/openapi-mock) stands in for the company's real API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { readOnlyHttp } from "../lib/saas/onboarding.js";
import { startOpenapiMock, SPEC_TEXT } from "../tests/golden/mocks/openapi-mock/server.js";

let app, base, dataDir, spec, host, api;
before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "onboarding-"));
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "Hi from the playground" }), dataDir });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  spec = SPEC_TEXT;
  host = await startOpenapiMock();
  api = host.url;
});
after(() => { app.server.close(); host.stop(); });

function client() {
  let cookie = "";
  return async (method, p, body) => {
    const r = await fetch(base + "/admin/api" + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
}
const copilot = (key, p, headers = {}) => fetch(base + "/copilot" + p, { headers: { "x-copilot-key": key, origin: "https://acme.test", ...headers } }).then(async (r) => ({ status: r.status, body: await r.json() }));
const hostData = () => JSON.stringify(host.data());

let acme, tenantId;
test("setup requires an admin session", async () => {
  assert.equal((await client()("GET", "/onboarding")).status, 401);
  acme = client();
  const r = await acme("POST", "/signup", { company: "Acme Books", name: "Ann", email: "ann@acme-books.test", password: "password-1" });
  tenantId = r.body.tenant.id;
  const s = await acme("GET", "/onboarding");
  assert.equal(s.status, 200);
  assert.equal(Object.values(s.body.steps).filter(Boolean).length, 0);
});

test("step 1: company basics are validated and saved", async () => {
  assert.equal((await acme("PATCH", "/onboarding/company", { companyName: "Acme" })).status, 422);
  assert.equal((await acme("PATCH", "/onboarding/company", { companyName: "Acme", productName: "Acme Books", websiteUrl: "not a url" })).status, 422);
  const r = await acme("PATCH", "/onboarding/company", { companyName: "Acme", productName: "Acme Books", websiteUrl: "https://acme.test", description: "Invoices and contacts" });
  assert.equal(r.status, 200);
  assert.equal((await acme("GET", "/onboarding")).body.steps.company, true);
});

test("step 2: connection is validated and secrets are never returned", async () => {
  assert.equal((await acme("PATCH", "/onboarding/connection", { baseUrl: "ftp://x", authType: "none" })).status, 422);
  assert.equal((await acme("PATCH", "/onboarding/connection", { baseUrl: api, authType: "bearer" })).status, 422);
  const r = await acme("PATCH", "/onboarding/connection", { baseUrl: api, authType: "bearer", credentials: { token: "admin-token" }, specText: spec, specName: "openapi.json" });
  assert.equal(r.status, 200);
  const s = await acme("GET", "/onboarding");
  assert.ok(!JSON.stringify(s.body).includes("admin-token"));
  assert.equal(s.body.connection.credentials.token, "••••oken");
  // Saving again with an empty secret keeps the stored one
  assert.equal((await acme("PATCH", "/onboarding/connection", { baseUrl: api, authType: "bearer", credentials: { token: "" } })).status, 200);
});

test("step 3: auto-discovery builds the manifest from the spec", async () => {
  const r = await acme("POST", "/onboarding/discover", {});
  assert.equal(r.status, 200);
  assert.ok(r.body.manifest.entities.contact && r.body.manifest.entities.invoice);
  assert.equal((await acme("GET", "/onboarding")).body.steps.discover, true);
});

test("step 4: connection tests only send GET requests and change nothing", async () => {
  const before = hostData();
  const r = await acme("POST", "/onboarding/test", {});
  assert.equal(r.status, 200);
  assert.ok(r.body.passed > 0);
  assert.equal(r.body.failed, 0);
  for (const row of r.body.results) assert.ok(row.method === "GET" || row.status === "skipped");
  assert.ok(r.body.results.some((x) => x.status === "skipped" && /never called/.test(x.note)));
  assert.equal(hostData(), before);
  const http = await readOnlyHttp(app.store.tenant(tenantId));
  await assert.rejects(http("POST", "/api/contacts", { body: { name: "x" } }), /only sends GET/);
});

test("step 5: review disables, renames and describes", async () => {
  const r = await acme("PUT", "/onboarding/review", { entities: {
    invoice: { enabled: true, label: "bill", actions: { mark_paid: false }, fields: { month: "The month the bill covers" } },
    contact: { enabled: false },
  } });
  assert.equal(r.status, 200);
  const { effective } = (await acme("GET", "/onboarding")).body;
  assert.equal(effective.entities.invoice.actions.mark_paid, undefined);
  assert.equal(effective.entities.contact, undefined);
  assert.equal(effective.entities.invoice.label, "bill");
  assert.equal(effective.entities.invoice.fields.month.note, "The month the bill covers");
  assert.equal(effective.app.name, "Acme Books");
});

test("step 6: role mapping drives what end users may do", async () => {
  assert.equal((await acme("PUT", "/onboarding/permissions", { mode: "roles", meEndpoint: "/api/me", roles: {} })).status, 422);
  const r = await acme("PUT", "/onboarding/permissions", { mode: "roles", meEndpoint: "/api/me", roleField: "role", roles: { admin: ["invoice:list", "invoice:create", "invoice:update"], viewer: ["invoice:list", "bogus:thing"] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.roles.viewer, ["invoice:list"]);
  const me = await acme("POST", "/onboarding/permissions/check", {});
  assert.equal(me.body.user.name, "Asha");
  assert.equal(me.body.user.role, "admin");
});

let siteKey;
test("step 8: go live returns a one-tag snippet with a working public site key", async () => {
  // Company Training must be finished first
  const blocked = await acme("POST", "/onboarding/go-live", {});
  assert.equal(blocked.status, 422);
  assert.match(blocked.body.error, /Finish Company Training first: Product scanned, Company profile confirmed, Allowed actions chosen, Human handoff set/);
  assert.equal((await acme("POST", "/training/analyze", {})).status, 200);
  assert.equal((await acme("POST", "/training/profile/confirm", {})).status, 200);
  await acme("PUT", "/training/answers/actions", { value: ["answer", "create", "update", "submit", "delete"] });
  await acme("PUT", "/training/answers/handoff", { value: { email: "help@acme.test", hours: { always: true } } });
  const r = await acme("POST", "/onboarding/go-live", {});
  assert.equal(r.status, 201);
  siteKey = r.body.siteKey;
  assert.equal(r.body.snippet, `<script src="${base}/copilot-widget.js" data-site-key="${siteKey}" async></script>`);
  assert.equal((await copilot(siteKey, "/config")).status, 200);
  // Live copilot sees the reviewed manifest and the admin's role map
  const caps = await copilot(siteKey, "/capabilities", { authorization: "Bearer viewer-token" });
  assert.deepEqual(caps.body.capabilities.map((c) => [c.entity, c.allowed]), [["invoice", ["list"]]]);
  // Regenerating revokes the previous key
  const again = await acme("POST", "/onboarding/go-live", {});
  assert.equal((await copilot(siteKey, "/config")).status, 401);
  assert.equal((await copilot(again.body.siteKey, "/config")).status, 200);
});

test("step 7: playground chats with the configured credentials or as a role", async () => {
  const r = await acme("POST", "/onboarding/playground", { message: "hello" });
  assert.equal(r.status, 200);
  assert.equal(r.body.reply, "Hi from the playground");
  assert.equal(r.body.user.name, "Asha");
  const v = await acme("POST", "/onboarding/playground", { message: "hello", asRole: "viewer" });
  assert.equal(v.body.user.role, "viewer");
  assert.equal((await acme("GET", "/onboarding")).body.steps.playground, true);
});

test("copilot endpoints answer CORS preflight for the embedded widget", async () => {
  const r = await fetch(base + "/copilot/chat", { method: "OPTIONS", headers: { origin: "https://acme.test" } });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("access-control-allow-origin"), "https://acme.test");
  assert.match(r.headers.get("access-control-allow-headers"), /x-copilot-key/);
});

test("setup state is isolated between companies", async () => {
  const other = client();
  await other("POST", "/signup", { company: "Globex", email: "gus@globex-books.test", password: "password-2" });
  const s = (await other("GET", "/onboarding")).body;
  assert.equal(s.connection.baseUrl, "");
  assert.equal(Object.keys(s.manifest.entities).length, 0);
  assert.equal((await other("POST", "/onboarding/test", {})).status, 422);
});
