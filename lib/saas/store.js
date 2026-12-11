// Multi-tenant data layer: the tenant-scoped API over the rows cached from Postgres (see pg-store.js).
// Raw tables are private: tenant data is only reachable through store.tenant(id), which filters
// every read by tenantId and stamps it on every write. The few unscoped lookups below exist only
// to resolve *which* tenant a credential (email, session token, API key) belongs to.
import { randomUUID } from "node:crypto";

export const TABLES = ["tenants", "admins", "adminSessions", "apiKeys", "settings", "manifests", "chatLogs", "auditLog", "onboarding", "knowledgeSources", "knowledgeChunks", "conversations", "messages", "emails", "chatSessions", "companyProfiles", "trainingAnswers", "mcpConnections", "mcpTools", "aiActionSettings", "toolCalls"];
const TENANT_TABLES = TABLES.filter((t) => t !== "tenants");

// The cached tables with the tenant-scoped API. save(table) is called after every change.
// vectors(tenantId): the tenant's embedding store (pg-store.js); null without Postgres.
// production: true when the store's database is the production one (db-guard.js isProductionDb).
export function createMemoryStore(data, save, { vectors = () => null, production = false } = {}) {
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
      // Embeddings (knowledge_embeddings): SQL only, never cached here. See pg-store.js vectorStore.
      vectors: vectors(tenantId),
    };
    return api;
  }

  return {
    tenant,
    createTenant({ name, slug }) {
      const t = { id: randomUUID(), name, slug, createdAt: new Date().toISOString() };
      data.tenants.push(t);
      save("tenants");
      return t;
    },
    // A company's plan (see plans.js); set by billing / ops, never by tenant admins
    setTenantPlan(id, plan) {
      const t = data.tenants.find((x) => x.id === id);
      if (!t) throw new Error("Unknown tenant");
      t.plan = plan;
      save("tenants");
      return { ...t };
    },
    // Our own test companies, left out of reports. Set only by server scripts, never by a tenant admin.
    setTenantInternal(id, internal) {
      const t = data.tenants.find((x) => x.id === id);
      if (!t) throw new Error("Unknown tenant");
      t.internal = !!internal;
      save("tenants");
      return { ...t };
    },
    // Deletes a company and every row it owns (soft delete on flush; flush also removes its vectors).
    // Server scripts only: no HTTP route may call it (test/store-delete-tenant.test.js checks the source).
    // On the production database it runs only with { confirmProduction: true }.
    deleteTenant(id, { confirmProduction = false } = {}) {
      if (production && confirmProduction !== true) throw new Error("Refusing to delete a company on the production database (it matches PRODUCTION_DATABASE_URL). Pass { confirmProduction: true } if you really mean it.");
      if (!data.tenants.some((t) => t.id === id)) throw new Error("Unknown tenant");
      for (const name of TENANT_TABLES) {
        const keep = data[name].filter((r) => r.tenantId !== id);
        if (keep.length !== data[name].length) { data[name].splice(0, data[name].length, ...keep); save(name); }
      }
      data.tenants.splice(data.tenants.findIndex((t) => t.id === id), 1);
      save("tenants");
    },
    tenantIds: () => data.tenants.map((t) => t.id),
    findTenantBySlug: (slug) => data.tenants.find((t) => t.slug === slug) || null,
    // Credential -> tenant resolution (unscoped by necessity; return only what identifies the tenant)
    findAdminByEmail: (email) => data.admins.find((a) => a.email === email) || null,
    findSession: (tokenHash) => data.adminSessions.find((s) => s.tokenHash === tokenHash) || null,
    findApiKey: (hash) => data.apiKeys.find((k) => k.hash === hash && !k.revokedAt) || null,
  };
}
