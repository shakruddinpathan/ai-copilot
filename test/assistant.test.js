// Onboarding assistant: plain-English failure explanations, health checklist and per-step retry.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createApp } from "../server.js";
import { startOpenapiMock, SPEC_TEXT } from "../tests/golden/mocks/openapi-mock/server.js";
import { diagnose, unclearFields } from "../lib/saas/assistant.js";

test("diagnose maps each failure to one clear ask", () => {
  assert.equal(diagnose({ status: 401, authType: "bearer" }).kind, "invalid_key");
  assert.match(diagnose({ status: 401, authType: "bearer" }).ask, /new API key/);
  assert.equal(diagnose({ status: 403, path: "/api/invoices" }).kind, "forbidden");
  assert.match(diagnose({ status: 403, path: "/api/invoices" }).ask, /permission|different key/);
  assert.equal(diagnose({ message: "Bearer token is required" }).kind, "missing_key");
  assert.match(diagnose({ message: "API key is required", authType: "apiKey" }).ask, /Settings/);
  assert.equal(diagnose({ status: 401, authType: "none" }).kind, "missing_key");
  assert.equal(diagnose({ status: 404, path: "/api/x" }).kind, "bad_url");
  assert.equal(diagnose({ message: "fetch failed" }).kind, "bad_url");
  assert.match(diagnose({ status: 404 }).ask, /confirm your API base URL/);
  assert.equal(diagnose({ message: "No OpenAPI/Swagger spec found at the usual paths." }).kind, "no_spec");
  assert.match(diagnose({ message: "No OpenAPI" }).ask, /spec|list of your main endpoints/);
});

test("unclearFields flags enums and vague fields without a description", () => {
  const m = { entities: { order: { fields: { id: { readOnly: true }, status: { type: "string", enum: ["a", "b"] }, name: { type: "string" }, tier: { type: "string", description: "Plan tier" }, ref_code: { type: "string" } } } } };
  assert.deepEqual(unclearFields(m).map((u) => u.field), ["status", "ref_code"]);
  assert.deepEqual(unclearFields(m, { entities: { order: { fields: { status: "Order state" } } } }).map((u) => u.field), ["ref_code"]);
});

let app, base, spec, host;
before(async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "assistant-"));
  app = await createApp({ pgClient: new PGlite(), model: async (msgs) => ({ content: `Assistant saw ${msgs[0].content.includes("Setup status") ? "status" : "nothing"}` }), dataDir });
  base = `http://127.0.0.1:${await app.listen(0, "127.0.0.1")}`;
  spec = SPEC_TEXT;
  host = await startOpenapiMock();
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
const item = (h, id) => h.body.checklist.find((i) => i.id === id);

let c;
test("checklist starts with everything missing and a first ask", async () => {
  c = client();
  await c("POST", "/signup", { company: "Initech", email: "pat@initech.test", password: "password-1" });
  const h = await c("GET", "/onboarding/assistant");
  assert.equal(h.status, 200);
  assert.ok(h.body.checklist.every((i) => i.status === "missing"));
  assert.equal(h.body.next, "company");
  assert.match(h.body.message, /company name/);
});

test("no spec: discovery failure asks for the spec file or endpoint list", async () => {
  await c("PATCH", "/onboarding/company", { companyName: "Initech", productName: "TPS" });
  await c("PATCH", "/onboarding/connection", { baseUrl: host.url + "/nothing-here", authType: "bearer", credentials: { token: "admin-token" } });
  const h = await c("POST", "/onboarding/assistant/retry", { step: "discover" });
  assert.equal(item(h, "discover").status, "failing");
  assert.equal(item(h, "discover").kind, "no_spec");
  assert.equal(h.body.next, "discover");
});

test("wrong base URL: tests fail with 404 and the assistant asks to confirm the URL", async () => {
  await c("PATCH", "/onboarding/connection", { baseUrl: host.url + "/nothing-here", authType: "bearer", credentials: { token: "" }, specText: spec });
  assert.equal(item(await c("POST", "/onboarding/assistant/retry", { step: "discover" }), "discover").status, "done");
  const h = await c("POST", "/onboarding/assistant/retry", { step: "test" });
  assert.equal(item(h, "test").status, "failing");
  assert.equal(item(h, "test").kind, "bad_url");
  assert.match(item(h, "test").ask, /base URL/);
});

test("invalid key: 401 asks for a new key; retry turns the step green once fixed", async () => {
  await c("PATCH", "/onboarding/connection", { baseUrl: host.url, authType: "bearer", credentials: { token: "wrong-token" } });
  let h = await c("POST", "/onboarding/assistant/retry", { step: "test" });
  assert.equal(item(h, "test").kind, "invalid_key");
  assert.match(item(h, "test").ask, /new API key/);
  h = await c("POST", "/onboarding/assistant/retry", { step: "connect" });
  assert.equal(item(h, "connect").status, "failing");
  await c("PATCH", "/onboarding/connection", { baseUrl: host.url, authType: "bearer", credentials: { token: "admin-token" } });
  h = await c("POST", "/onboarding/assistant/retry", { step: "connect" });
  assert.equal(item(h, "connect").status, "done");
  h = await c("POST", "/onboarding/assistant/retry", { step: "test" });
  assert.equal(item(h, "test").status, "done");
});

test("retry is refused for manual steps; describing a field is saved to the review", async () => {
  assert.equal((await c("POST", "/onboarding/assistant/retry", { step: "company" })).status, 422);
  const raw = (await c("GET", "/onboarding")).body.manifest;
  const [entity, e] = Object.entries(raw.entities)[0];
  const field = Object.keys(e.fields).find((f) => !e.fields[f].readOnly);
  assert.equal((await c("POST", "/onboarding/assistant/describe", { entity, field, text: "" })).status, 422);
  assert.equal((await c("POST", "/onboarding/assistant/describe", { entity, field: "nope", text: "x" })).status, 404);
  assert.equal((await c("POST", "/onboarding/assistant/describe", { entity, field, text: "What it means" })).status, 200);
  assert.equal((await c("GET", "/onboarding")).body.effective.entities[entity].fields[field].note, "What it means");
});

test("chat answers with the setup status as context and never leaks secrets", async () => {
  const r = await c("POST", "/onboarding/assistant", { message: "What's next?" });
  assert.equal(r.status, 200);
  assert.equal(r.body.reply, "Assistant saw status");
  assert.ok(Array.isArray(r.body.checklist));
  assert.ok(!JSON.stringify(r.body).includes("admin-token"));
});
