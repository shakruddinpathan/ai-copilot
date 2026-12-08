// Audit log of everything the copilot does, stored per tenant in Postgres (table audit_log).
// Tenant-scoped audit log backed by the multi-tenant store (db = store.tenant(id)).
// meta (e.g. { channel, ip, sessionId }) is stamped on every copilot entry.
export function createTenantAuditLog(db, meta = {}) {
  return {
    async log(entry) { return db.insert("auditLog", { time: new Date().toISOString(), kind: "copilot", ...meta, ...entry }); },
    async tail(n = 50) { return db.all("auditLog").slice(-n); },
  };
}
