// Golden company reset: wipes one golden-* company's tables in the golden database and rebuilds it from
// tests/golden/fixtures/companies.yaml with exactly one source (local demo API, flat MCP mock or discovery mock).

import os from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { TABLES } from "../../lib/saas/store.js";
import { emptyManifest } from "../../lib/saas/admin-api.js";
import { ensureManifest } from "../../lib/copilot/discovery.js";
import { encrypt } from "../../lib/saas/secrets.js";
import { createConnection, testConnection, importFeatures } from "../../lib/saas/mcp.js";
import { GOLDEN_PREFIX, demoPanelRows } from "./fixtures.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TENANT_TABLES = TABLES.filter((t) => t !== "tenants");

export class ResetError extends Error {}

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
// source: { demoApiUrl } | { mcpUrl }. publicUrl: the app's own URL. model: the chat model (MCP classification).
// → { tenantId, db, company }
export async function resetCompany(store, name, { fx, source = {}, publicUrl, model } = {}) {
  if (!String(name).startsWith(GOLDEN_PREFIX)) throw new ResetError(`Refusing to reset "${name}": only ${GOLDEN_PREFIX}* companies.`);
  const co = fx.companies[name];
  if (!co) throw new ResetError(`No fixture company "${name}"`);
  const t = store.findTenantBySlug(name) || store.createTenant({ name: co.name, slug: name, demo: false });
  store.setTenantInternal(t.id, true);
  const db = store.tenant(t.id);
  for (const table of TENANT_TABLES) db.remove(table);
  await store.flush(); // soft-delete old rows first: capability_id / (connection_id, name) unique indexes would clash with the new rows

  db.insert("settings", { assistantName: `${co.name} Copilot`, debugMode: "on", ...(source.demoApiUrl && { apiBaseUrl: source.demoApiUrl }) });

  if (co.source.type === "demo-api") {
    if (!source.demoApiUrl) throw new ResetError("demo API URL missing");
    // Same as the demo seed: discovered manifest, service credentials, writes on with confirmation
    const { manifest } = await ensureManifest({ root: ROOT, outDir: join(os.tmpdir(), "copilot-golden") });
    db.insert("manifests", { manifest });
    const adminToken = co.panelTokens[fx.users.find((u) => u.role === "admin").id];
    db.insert("onboarding", { connection: { baseUrl: source.demoApiUrl, specUrl: "", specText: "", specName: "", endpointsText: "", authType: "bearer", credentials: { token: encrypt(adminToken) } } });
    const at = new Date().toISOString();
    db.insertMany("aiActionSettings", Object.entries(manifest.entities || {}).flatMap(([key, e]) => Object.entries(e.actions || {})
      .filter(([, a]) => a.kind !== "list" && a.kind !== "read").map(([action]) => ({ capabilityId: `openapi:${key}.${action}`, enabled: true, requiresConfirmation: true, allowedRoles: [], updatedAt: at, updatedByEmail: "golden reset" }))));
    for (const [table, rows] of Object.entries(demoPanelRows(fx, name))) if (rows.length) db.insertMany(table, rows);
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
  await store.flush();
  return { tenantId: t.id, db, company: co };
}
