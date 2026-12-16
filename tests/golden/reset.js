// Golden company reset: wipes one golden-* company's tables in the golden database and rebuilds it from
// tests/golden/fixtures/companies.yaml with exactly one source (OpenAPI mock, flat MCP mock or discovery mock).
// Onboarding-set companies are rebuilt through the setup wizard's routes instead (resetViaWizard).
// A company with `docs:` also gets its help docs indexed (help site on the OpenAPI mock + uploaded files).

import { TABLES } from "../../lib/saas/store.js";
import { emptyManifest, DEFAULT_SETTINGS } from "../../lib/saas/admin-api.js";
import { buildManifest } from "../../lib/copilot/discovery.js";
import { encrypt } from "../../lib/saas/secrets.js";
import { createApiKey } from "../../lib/saas/auth.js";
import { createConnection, testConnection, importFeatures } from "../../lib/saas/mcp.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createSource, syncSource } from "../../lib/saas/knowledge.js";
import { GOLDEN_PREFIX, DOCS_DIR } from "./fixtures.js";
import { SPEC_TEXT, ROLES as API_ROLES } from "./mocks/openapi-mock/server.js";

const TENANT_TABLES = TABLES.filter((t) => t !== "tenants");

export class ResetError extends Error {}

// docs: { site?, files? } → knowledge sources, indexed like an admin's "Sync now"; any failed or empty source fails the reset
async function indexDocs(db, docs, helpUrl) {
  if (!docs) return;
  const sources = [];
  if (docs.site) {
    if (!helpUrl) throw new ResetError("Help site URL missing (OpenAPI mock)");
    sources.push(createSource(db, { type: "docs", name: "Help center", urls: [new URL(docs.site, helpUrl).toString()], maxPages: 20 }));
  }
  for (const f of docs.files || []) sources.push(createSource(db, { type: "file", fileName: f, contentBase64: readFileSync(join(DOCS_DIR, f)).toString("base64") }));
  for (const s of sources) {
    const out = await syncSource(db, s.id, { untilDone: true });
    if (out?.status !== "ready" || !out.chunkCount) throw new ResetError(`Docs source "${s.name}" not indexed: ${out?.error || `${out?.chunkCount ?? 0} chunks`}`);
  }
}

// Tool → permission the fixture role map speaks (contacts:create, invoices:read, …)
function permissionOf(t) {
  const n = String(t.name).toLowerCase();
  const entity = /contact/.test(n) ? "contacts" : /invoice/.test(n) ? "invoices" : n.replace(/^[a-z]+demo_/i, "").split("_").slice(1).join("_") || n;
  const op = t.riskLevel === "read" ? "read" : /delete|remove/.test(n) ? "delete" : /create|add|new/.test(n) ? "create" : "update";
  return { entity, op };
}
const grants = (perms, { entity, op }) => perms.some((p) => p === "*" || p === `${entity}:${op}` || p === `*:${op}` || p === `${entity}:*`);

// The admin's AI Actions for a golden MCP company: every non-internal tool on, writes confirm, roles from the fixture
function applyToolPermissions(db, co) {
  const roles = Object.entries(co.permissions || {});
  for (const t of db.all("mcpTools")) {
    if (t.internal) continue;
    const need = permissionOf(t);
    const allowedRoles = roles.filter(([, perms]) => grants(perms, need)).map(([r]) => r);
    db.update("mcpTools", { id: t.id }, { enabled: true, requiresConfirmation: t.riskLevel !== "read", allowedRoles, reviewState: "approved" });
  }
}

async function connectMcp(db, { name, url, publicUrl, model }) {
  const conn = await createConnection(db, { name, serverUrl: url, transport: "streamable_http", authType: "none" });
  let out = await testConnection(db, conn.id, { publicUrl, model });
  if (out.featuresPending) out = await importFeatures(db, conn.id, { features: (out.features || []).map((f) => f.key) }, { publicUrl, model });
  if (!out.sync || out.status === "error") throw new ResetError(`MCP sync failed for ${name}: ${out.lastError || out.errorType || "no sync result"}`);
  return out;
}

// store: the app's store. name: fixture company name (must start with golden-). fx: loaded fixtures.
// source: { apiUrl } | { mcpUrl }. publicUrl: the app's own URL. model: the chat model (MCP classification).
// → { tenantId, db, company, siteKey }
export async function resetCompany(store, name, { fx, source = {}, publicUrl, model } = {}) {
  if (!String(name).startsWith(GOLDEN_PREFIX)) throw new ResetError(`Refusing to reset "${name}": only ${GOLDEN_PREFIX}* companies.`);
  const co = fx.companies[name];
  if (!co) throw new ResetError(`No fixture company "${name}"`);
  const t = store.findTenantBySlug(name) || store.createTenant({ name: co.name, slug: name });
  store.setTenantInternal(t.id, true);
  const db = store.tenant(t.id);
  for (const table of TENANT_TABLES) db.remove(table);
  await db.vectors?.removeAll(); // embeddings live outside the cached tables
  await store.flush(); // soft-delete old rows first: capability_id / (connection_id, name) unique indexes would clash with the new rows

  // allowedDomains + a site key: anonymous cases (no token) call the widget route with the key, like the live site
  db.insert("settings", { assistantName: `${co.name} Copilot`, debugMode: "on", allowedDomains: ["127.0.0.1"], ...(source.apiUrl && { apiBaseUrl: source.apiUrl }) });
  const { key: siteKey } = createApiKey(db, "Golden site key");

  if (co.source.type === "openapi-mock") {
    if (!source.apiUrl) throw new ResetError("OpenAPI mock URL missing");
    // An admin's finished API setup: manifest from the mock's spec (+ the API's role map), service credentials,
    // writes on with confirmation
    const manifest = await buildManifest("openapi", { contents: [{ file: "openapi.json", text: SPEC_TEXT }], hash: "golden-openapi-mock" });
    manifest.auth.roles = structuredClone(API_ROLES);
    manifest.auth.separator = ":";
    db.insert("manifests", { manifest });
    const adminToken = co.apiTokens[fx.users.find((u) => u.role === "admin").id];
    db.insert("onboarding", { connection: { baseUrl: source.apiUrl, specUrl: "", specText: "", specName: "", endpointsText: "", authType: "bearer", credentials: { token: encrypt(adminToken) } } });
    const at = new Date().toISOString();
    db.insertMany("aiActionSettings", Object.entries(manifest.entities || {}).flatMap(([key, e]) => Object.entries(e.actions || {})
      .filter(([, a]) => a.kind !== "list" && a.kind !== "read").map(([action]) => ({ capabilityId: `openapi:${key}.${action}`, enabled: true, requiresConfirmation: true, allowedRoles: [], updatedAt: at, updatedByEmail: "golden reset" }))));
  } else if (co.source.type === "mcp") {
    if (!source.mcpUrl) throw new ResetError("MCP mock URL missing");
    const manifest = emptyManifest(co.name);
    manifest.auth.roles = structuredClone(co.permissions || {});
    db.insert("manifests", { manifest });
    await connectMcp(db, { name: co.name, url: source.mcpUrl, publicUrl, model });
    applyToolPermissions(db, co);
  } else {
    throw new ResetError(`Unknown source type "${co.source.type}" for ${name}`);
  }
  await indexDocs(db, co.docs, source.helpUrl);
  await store.flush();
  return { tenantId: t.id, db, company: co, siteKey };
}

// ---- Onboarding set: the company is built only through the setup wizard's HTTP routes, like a self-serve admin.
// Account: signed up once over HTTP; later resets wipe everything but the admin and log in again.
// base: the app's URL. source: { apiUrl } | { mcpUrl }. onDb(db): called once the tenant exists.
// → { tenantId, db, company, siteKey }
export async function resetViaWizard(store, name, { fx, source = {}, base, onDb } = {}) {
  if (!String(name).startsWith(GOLDEN_PREFIX)) throw new ResetError(`Refusing to reset "${name}": only ${GOLDEN_PREFIX}* companies.`);
  const co = fx.companies[name];
  if (!co || co.setup !== "wizard") throw new ResetError(`"${name}" is not a wizard-built fixture company`);
  const email = `${name}@golden.invalid`, password = "golden-wizard-pass-1";
  let cookie = "";
  const call = async (method, p, body) => {
    const r = await fetch(`${base}/admin/api${p}`, { method, headers: { "content-type": "application/json", ...(cookie && { cookie }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new ResetError(`Wizard ${method} ${p} → ${r.status}: ${data.error || "failed"}`);
    return data;
  };

  let t = store.findTenantBySlug(name);
  if (t) {
    const db = store.tenant(t.id);
    for (const table of TENANT_TABLES) if (table !== "admins") db.remove(table);
    await db.vectors?.removeAll();
    db.insert("settings", { ...DEFAULT_SETTINGS, assistantName: `${name} Copilot` });
    db.insert("manifests", { manifest: emptyManifest(name) });
    await store.flush();
    await call("POST", "/login", { email, password });
  } else {
    await call("POST", "/signup", { company: name, name: "Golden Admin", email, password });
    t = store.findTenantBySlug(name);
    if (!t) throw new ResetError(`Sign-up didn't create the "${name}" company`);
  }
  store.setTenantInternal(t.id, true);
  const db = store.tenant(t.id);
  onDb?.(db);
  // The runner reads the tools each turn called from the debug details
  await call("PATCH", "/settings", { debugMode: "on" });

  // Company basics (no website: nothing to crawl)
  await call("PATCH", "/onboarding/company", { companyName: co.name, productName: co.name, description: "Invoices and customer contacts for small businesses." });

  if (co.source.type === "openapi-mock") {
    if (!source.apiUrl) throw new ResetError("OpenAPI mock URL missing");
    // The admin uploads the API's spec file (the mock serves the records)
    const adminToken = co.apiTokens[fx.users.find((u) => u.role === "admin").id];
    await call("PATCH", "/onboarding/connection", { baseUrl: source.apiUrl, authType: "bearer", credentials: { token: adminToken }, specText: SPEC_TEXT, specName: "openapi.json" });
    await call("POST", "/onboarding/discover", {});
    await call("POST", "/onboarding/test", {});
    await call("PUT", "/onboarding/review", { entities: {} });
  } else {
    if (!source.mcpUrl) throw new ResetError("MCP mock URL missing");
    const conn = await call("POST", "/onboarding/mcp", { name: "Books", serverUrl: source.mcpUrl, authType: "none" });
    let synced = await call("POST", `/onboarding/mcp/${conn.id}/test`, {});
    if (synced.featuresPending) synced = await call("POST", `/onboarding/mcp/${conn.id}/features`, { features: synced.features.filter((f) => f.suggested).map((f) => f.key) });
    if (synced.status !== "connected") throw new ResetError(`MCP sync failed for ${name}: ${synced.lastError || synced.status}`);
    await call("POST", "/onboarding/mcp/done", {});
    await call("POST", "/onboarding/test", {});
  }

  // Approve actions: "turn on safe changes" for every group; destructive ones stay off
  await call("POST", "/ai-actions/bulk", { op: "enable-safe-writes" });
  await call("POST", "/onboarding/actions/done", {});

  // Users and roles: the API company signs user tokens (role map = the API's role names); the MCP company skips this step
  if (co.source.type === "openapi-mock") {
    const { manifest } = await call("GET", "/onboarding");
    const all = Object.entries(manifest.entities).flatMap(([k, e]) => Object.keys(e.actions).map((a) => `${k}:${a}`));
    const reads = all.filter((p) => /:(list|read)$/.test(p));
    await call("PUT", "/onboarding/permissions", { mode: "token", roles: { admin: all, finance: all, viewer: reads } });
  }

  // Training (the copilot must finish it before going live): scan, profile, the two required answers
  await call("POST", "/training/analyze", {});
  await call("PATCH", "/training/profile", { summary: `${co.name} keeps invoices and customer contacts for small businesses.` });
  await call("POST", "/training/profile/confirm", {});
  await call("PUT", "/training/answers/actions", { value: ["answer", "create", "update", "submit"] });
  await call("PUT", "/training/answers/handoff", { value: { email: "help@golden.invalid", hours: { always: true } } });

  const live = await call("POST", "/onboarding/go-live", { allowedDomains: "127.0.0.1" });
  await store.flush();
  return { tenantId: t.id, db, company: co, siteKey: live.siteKey };
}
