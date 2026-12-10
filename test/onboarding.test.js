// Setup wizard: company basics, API connection, discovery, read-only tests, review, permissions,
// playground and go-live. The bundled demo panel API stands in for the company's real API.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { readOnlyHttp } from "../lib/saas/onboarding.js";

let app, base, dataDir, spec;
before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "onboarding-"));
  app = await createApp({ pgClient: new PGlite(), model: async () => ({ content: "Hi from the playground" }), dataDir });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  spec = await readFile(new URL("../openapi.json", import.meta.url), "utf8");
});
after(() => app.server.close());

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
const panelData = async () => (await fetch(base + "/panel-data")).text();

let acme, tenantId;
test("setup requires an admin session", async () => {
  assert.equal((await client()("GET", "/onboarding")).status, 401);
  acme = client();
  const r = await acme("POST", "/signup", { company: "Acme Ads", name: "Ann", email: "ann@acme-ads.test", password: "password-1" });
  tenantId = r.body.tenant.id;
  const s = await acme("GET", "/onboarding");
  assert.equal(s.status, 200);
  assert.equal(Object.values(s.body.steps).filter(Boolean).length, 0);
});

test("step 1: company basics are validated and saved", async () => {
  assert.equal((await acme("PATCH", "/onboarding/company", { companyName: "Acme" })).status, 422);
  assert.equal((await acme("PATCH", "/onboarding/company", { companyName: "Acme", productName: "AdPanel", websiteUrl: "not a url" })).status, 422);
  const r = await acme("PATCH", "/onboarding/company", { companyName: "Acme", productName: "AdPanel", websiteUrl: "https://acme.test", description: "Ad campaigns" });
  assert.equal(r.status, 200);
  assert.equal((await acme("GET", "/onboarding")).body.steps.company, true);
});

test("step 2: connection is validated and secrets are never returned", async () => {
  assert.equal((await acme("PATCH", "/onboarding/connection", { baseUrl: "ftp://x", authType: "none" })).status, 422);
  assert.equal((await acme("PATCH", "/onboarding/connection", { baseUrl: base, authType: "bearer" })).status, 422);
  const r = await acme("PATCH", "/onboarding/connection", { baseUrl: base, authType: "bearer", credentials: { token: "admin-token" }, specText: spec, specName: "openapi.json" });
  assert.equal(r.status, 200);
  const s = await acme("GET", "/onboarding");
  assert.ok(!JSON.stringify(s.body).includes("admin-token"));
  assert.equal(s.body.connection.credentials.token, "••••oken");
  // Saving again with an empty secret keeps the stored one
  assert.equal((await acme("PATCH", "/onboarding/connection", { baseUrl: base, authType: "bearer", credentials: { token: "" } })).status, 200);
});

test("step 3: auto-discovery builds the manifest from the spec", async () => {
  const r = await acme("POST", "/onboarding/discover", {});
  assert.equal(r.status, 200);
  assert.ok(r.body.manifest.entities.campaign && r.body.manifest.entities.invoice);
  assert.equal((await acme("GET", "/onboarding")).body.steps.discover, true);
});

test("step 4: connection tests only send GET requests and change nothing", async () => {
  const before = await panelData();
  const r = await acme("POST", "/onboarding/test", {});
  assert.equal(r.status, 200);
  assert.ok(r.body.passed > 0);
  assert.equal(r.body.failed, 0);
  for (const row of r.body.results) assert.ok(row.method === "GET" || row.status === "skipped");
  assert.ok(r.body.results.some((x) => x.status === "skipped" && /never called/.test(x.note)));
  assert.equal(await panelData(), before);
  const http = await readOnlyHttp(app.store.tenant(tenantId));
  await assert.rejects(http("POST", "/api/campaigns", { body: { name: "x" } }), /only sends GET/);
});

test("step 5: review disables, renames and describes", async () => {
  const r = await acme("PUT", "/onboarding/review", { entities: {
    invoice: { enabled: true, actions: { mark_paid: false } },
    campaign: { enabled: true, label: "ad campaign", fields: { name: "The campaign's public name" } },
    publisher: { enabled: false },
  } });
  assert.equal(r.status, 200);
  const { effective } = (await acme("GET", "/onboarding")).body;
  assert.equal(effective.entities.invoice.actions.mark_paid, undefined);
  assert.equal(effective.entities.publisher, undefined);
  assert.equal(effective.entities.campaign.label, "ad campaign");
  assert.equal(effective.entities.campaign.fields.name.note, "The campaign's public name");
  assert.equal(effective.app.name, "AdPanel");
});

test("step 6: role mapping drives what end users may do", async () => {
  assert.equal((await acme("PUT", "/onboarding/permissions", { mode: "roles", meEndpoint: "/api/me", roles: {} })).status, 422);
  const r = await acme("PUT", "/onboarding/permissions", { mode: "roles", meEndpoint: "/api/me", roleField: "role", roles: { admin: ["campaign:list", "campaign:create", "invoice:list"], viewer: ["campaign:list", "bogus:thing"] } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.roles.viewer, ["campaign:list"]);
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
  assert.deepEqual(caps.body.capabilities.map((c) => [c.entity, c.allowed]), [["campaign", ["list"]]]);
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
  await other("POST", "/signup", { company: "Globex", email: "gus@globex-ads.test", password: "password-2" });
  const s = (await other("GET", "/onboarding")).body;
  assert.equal(s.connection.baseUrl, "");
  assert.equal(Object.keys(s.manifest.entities).length, 0);
  assert.equal((await other("POST", "/onboarding/test", {})).status, 422);
});
