// Append-only audit log of everything the copilot does (JSON lines)
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

export function createAuditLog(file) {
  return {
    file,
    async log(entry) {
      const line = { time: new Date().toISOString(), ...entry };
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, JSON.stringify(line) + "\n");
      return line;
    },
    async tail(n = 50) {
      try { return (await readFile(file, "utf8")).trim().split("\n").slice(-n).map((l) => JSON.parse(l)); } catch { return []; }
    },
  };
}

// Tenant-scoped audit log backed by the multi-tenant store (db = store.tenant(id)).
// meta (e.g. { channel, ip, sessionId }) is stamped on every copilot entry.
export function createTenantAuditLog(db, meta = {}) {
  return {
    async log(entry) { return db.insert("auditLog", { time: new Date().toISOString(), kind: "copilot", ...meta, ...entry }); },
    async tail(n = 50) { return db.all("auditLog").slice(-n); },
  };
}
