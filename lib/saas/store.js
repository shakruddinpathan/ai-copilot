// Multi-tenant data store (JSON file, zero dependencies).
// Raw tables are private: tenant data is only reachable through store.tenant(id), which filters
// every read by tenantId and stamps it on every write. The few unscoped lookups below exist only
// to resolve *which* tenant a credential (email, session token, API key) belongs to.
import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

export const TABLES = ["tenants", "admins", "adminSessions", "apiKeys", "settings", "manifests", "chatLogs", "auditLog", "onboarding", "knowledgeSources", "knowledgeChunks", "conversations", "messages", "emails", "chatSessions", "panelState"];
const TENANT_TABLES = TABLES.filter((t) => t !== "tenants");

// Local development and tests: one JSON file, rewritten on every change
export function createStore(file) {
  let data = {};
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch {}
  return createMemoryStore(data, () => {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, file);
  });
}

// The in-memory tables with the tenant-scoped API. save(table) is called after every change.
export function createMemoryStore(data, save) {
  for (const t of TABLES) data[t] ||= [];
  const matches = (row, where = {}) => Object.entries(where).every(([k, v]) => row[k] === v);
  const table = (name) => {
    if (!TENANT_TABLES.includes(name)) throw new Error(`Unknown tenant table ${name}`);
    return data[name];
  };

  function tenant(tenantId) {
    if (!tenantId || !data.tenants.some((t) => t.id === tenantId)) throw new Error("Unknown tenant");
    const scope = (where) => ({ ...where, tenantId });
    const api = {
      tenantId,
      info: () => ({ ...data.tenants.find((t) => t.id === tenantId) }),
      all: (name, where = {}) => table(name).filter((r) => matches(r, scope(where))),
      get: (name, where = {}) => table(name).find((r) => matches(r, scope(where))) || null,
      insert(name, row) {
        const { tenantId: _ignored, ...rest } = row;
        const item = { id: randomUUID(), createdAt: new Date().toISOString(), ...rest, tenantId };
        table(name).push(item);
        save(name);
        return item;
      },
      insertMany(name, rows) {
        const now = new Date().toISOString();
        const items = rows.map(({ tenantId: _ignored, ...rest }) => ({ id: randomUUID(), createdAt: now, ...rest, tenantId }));
        table(name).push(...items);
        if (items.length) save(name);
        return items;
      },
      update(name, where, patch) {
        const { tenantId: _t, id: _i, ...safe } = patch;
        const rows = api.all(name, where);
        for (const r of rows) Object.assign(r, safe);
        if (rows.length) save(name);
        return rows;
      },
      upsert(name, where, patch) {
        return api.get(name, where) ? api.update(name, where, patch)[0] : api.insert(name, { ...where, ...patch });
      },
      remove(name, where = {}) {
        const list = table(name);
        const keep = list.filter((r) => !matches(r, scope(where)));
        const n = list.length - keep.length;
        if (n) { list.splice(0, list.length, ...keep); save(name); }
        return n;
      },
    };
    return api;
  }

  return {
    tenant,
    createTenant({ name, slug, demo = false }) {
      const t = { id: randomUUID(), name, slug, demo, createdAt: new Date().toISOString() };
      data.tenants.push(t);
      save("tenants");
      return t;
    },
    tenantIds: () => data.tenants.map((t) => t.id),
    findTenantBySlug: (slug) => data.tenants.find((t) => t.slug === slug) || null,
    // Credential -> tenant resolution (unscoped by necessity; return only what identifies the tenant)
    findAdminByEmail: (email) => data.admins.find((a) => a.email === email) || null,
    findSession: (tokenHash) => data.adminSessions.find((s) => s.tokenHash === tokenHash) || null,
    findApiKey: (hash) => data.apiKeys.find((k) => k.hash === hash && !k.revokedAt) || null,
  };
}
