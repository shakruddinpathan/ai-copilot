// Test helper: a company whose API source is the OpenAPI mock (tests/golden/mocks/openapi-mock), set up the way an
// admin would finish setup: spec → manifest (+ the API's role map), service credentials, writes on with confirmation,
// widget secret, this test server allowed as the widget's domain.

import { signupTenant } from "../../lib/saas/admin-api.js";
import { buildManifest } from "../../lib/copilot/discovery.js";
import { rotateIdentitySecret } from "../../lib/saas/widget.js";
import { encrypt } from "../../lib/saas/secrets.js";
import { startOpenapiMock, SPEC_TEXT, ROLES, DEFAULT_SEED } from "../../tests/golden/mocks/openapi-mock/server.js";

export const API_EMAIL = "admin@books.test";
export const API_PASSWORD = "books-password-1";
export const API_KEY = "pk_test_books";

// The golden seed + a second "Ravi" (ambiguous names) and a newer unpaid invoice (INV-1004)
export const UNIT_SEED = {
  contacts: [...DEFAULT_SEED.contacts, { id: 4, name: "Ravi Mehta", email: "ravi.mehta@example.com", phone: "9811000004", createdAt: "2026-11-15T10:00:00Z" }],
  invoices: [...DEFAULT_SEED.invoices, { id: 4, number: "INV-1004", ccContactIds: [], contactId: 3, amount: 9500, month: "2026-12", status: "unpaid", paidAt: null, createdAt: "2026-12-01T10:00:00Z" }],
};

export const mockManifest = async () => {
  const manifest = await buildManifest("openapi", { contents: [{ file: "openapi.json", text: SPEC_TEXT }], hash: "openapi-mock" });
  manifest.auth.roles = structuredClone(ROLES);
  manifest.auth.separator = ":";
  return manifest;
};

// app: createApp() result. → { key, email, password, tenantId, db, mock, manifest, stop() }
export async function setupApiCompany(app, { seed = UNIT_SEED, company = "Books Co", slug = "books", email = API_EMAIL, password = API_PASSWORD, apiKey = API_KEY, writes = true } = {}) {
  const mock = await startOpenapiMock({ seed });
  const t = signupTenant(app.store, { company, name: "Books Admin", email, password }, { apiKey, slug }).tenant;
  const db = app.store.tenant(t.id);
  rotateIdentitySecret(db);
  db.upsert("settings", {}, { allowedDomains: ["127.0.0.1"] });
  db.upsert("onboarding", {}, { connection: { baseUrl: mock.url, specUrl: "", specText: "", specName: "", endpointsText: "", authType: "bearer", credentials: { token: encrypt("admin-token") } } });
  const manifest = await mockManifest();
  db.upsert("manifests", {}, { manifest });
  if (writes) {
    const at = new Date().toISOString();
    db.insertMany("aiActionSettings", Object.entries(manifest.entities).flatMap(([key, e]) => Object.entries(e.actions)
      .filter(([, a]) => a.kind !== "list" && a.kind !== "read").map(([name]) => ({ capabilityId: `openapi:${key}.${name}`, enabled: true, requiresConfirmation: true, allowedRoles: [], updatedAt: at, updatedByEmail: "test setup" }))));
  }
  await app.store.flush?.();
  return { key: apiKey, email, password, tenantId: t.id, db, mock, manifest, stop: () => mock.stop() };
}
