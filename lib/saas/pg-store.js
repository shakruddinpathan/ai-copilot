// Postgres store (Neon locally and on Vercel). One table per entity, see migrations/.
// Same synchronous API as before for the app code: rows are cached in memory per process/instance, and
//   - ready: loads all rows on cold start
//   - pull(): at the start of each request, applies rows other instances changed since the last pull
//   - flush(): before each response, writes the rows this instance changed (insert/update/delete)
// Rows are stored as json (not jsonb) so field order is kept, e.g. table columns and action lists.
// Writes always carry tenant_id (part of every tenant table's primary key). Last write wins per row.
import { createMemoryStore, TABLES } from "./store.js";
import { runMigrations } from "./migrations.js";

// Store table name -> SQL table
export const SQL_TABLES = {
  tenants: "tenants", admins: "admins", adminSessions: "admin_sessions", apiKeys: "api_keys", settings: "settings", manifests: "manifests",
  onboarding: "onboarding", knowledgeSources: "knowledge_sources", knowledgeChunks: "knowledge_chunks", conversations: "conversations",
  messages: "messages", chatSessions: "chat_sessions", chatLogs: "chat_logs", auditLog: "audit_log", emails: "emails",
  companyProfiles: "company_profiles", trainingAnswers: "training_answers", mcpConnections: "mcp_connections", mcpTools: "mcp_tools", aiActionSettings: "ai_action_settings", toolCalls: "tool_calls",
  panelUsers: "demo_users", advertisers: "demo_advertisers", publishers: "demo_publishers", campaigns: "demo_campaigns", invoices: "demo_invoices",
};
for (const t of TABLES) if (!SQL_TABLES[t]) throw new Error(`No SQL table for ${t}`);

const OVERLAP_MS = 10_000; // re-read a small window so rows committed late by another instance are not missed
const BATCH = 500;
const tenantCol = (t) => (t === "tenants" ? "NULL::text" : "tenant_id");
const selectAll = (where) => TABLES.map((t, i) => `SELECT ${i} AS t, seq, id, ${tenantCol(t)} AS tenant_id, data, deleted FROM ${SQL_TABLES[t]} WHERE ${where}`).join("\nUNION ALL\n") + "\nORDER BY t, seq";

export async function createPgStore(client, { migrate = true } = {}) {
  if (migrate) await runMigrations(client);
  const data = Object.fromEntries(TABLES.map((t) => [t, []]));
  const persisted = new Map(); // row key -> JSON last written/read, to find what changed
  const dirty = new Set();
  const key = (tbl, tenantId, id) => `${tbl}\u0000${tbl === "tenants" ? "" : tenantId ?? ""}\u0000${id}`;
  const same = (tbl, row, r) => String(row.id) === r.id && (tbl === "tenants" || row.tenantId === r.tenant_id);

  const now = async () => (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
  let cursor = await now();
  for (const r of (await client.query(selectAll("NOT deleted"))).rows) {
    const tbl = TABLES[r.t];
    data[tbl].push(r.data);
    persisted.set(key(tbl, r.tenant_id, r.id), JSON.stringify(r.data));
  }

  const store = createMemoryStore(data, (tbl) => dirty.add(tbl));

  let chain = Promise.resolve();
  const serial = (fn) => (chain = chain.then(fn, fn));

  store.pull = () => serial(async () => {
    const since = new Date(new Date(cursor).getTime() - OVERLAP_MS);
    cursor = await now();
    const { rows } = await client.query(selectAll("updated_at > $1"), [since]);
    for (const r of rows) {
      const tbl = TABLES[r.t], list = data[tbl];
      const k = key(tbl, r.tenant_id, r.id), json = r.deleted ? null : JSON.stringify(r.data);
      const i = list.findIndex((x) => same(tbl, x, r));
      // Keep local changes this instance has not written yet
      if (i >= 0 && JSON.stringify(list[i]) !== persisted.get(k)) continue;
      if (json === null) { if (i >= 0) list.splice(i, 1); persisted.delete(k); continue; }
      if (json === persisted.get(k) && i >= 0) continue;
      if (i >= 0) list[i] = r.data; else list.push(r.data);
      persisted.set(k, json);
    }
  });

  store.flush = () => serial(async () => {
    if (!dirty.size) return;
    // Tenants first: every other table references them
    const tables = TABLES.filter((t) => dirty.has(t));
    dirty.clear();
    for (const tbl of tables) {
      const sql = SQL_TABLES[tbl], upserts = [], deletes = [], seen = new Set();
      for (const row of data[tbl]) {
        const k = key(tbl, row.tenantId, row.id), json = JSON.stringify(row);
        seen.add(k);
        if (persisted.get(k) !== json) upserts.push({ k, json, row: { id: String(row.id), tenantId: row.tenantId ?? null, data: row } });
      }
      for (const k of persisted.keys()) if (k.startsWith(tbl + "\u0000") && !seen.has(k)) deletes.push(k);
      // Deletes first: a removed row and its replacement (new id, same unique key such as capability_id or
      // (connection_id, name)) in one flush must not both be live when the insert runs.
      for (let i = 0; i < deletes.length; i += BATCH) {
        const part = deletes.slice(i, i + BATCH).map((k) => k.split("\u0000").slice(1)); // [tenantId, id]
        const payload = JSON.stringify(part);
        if (tbl === "tenants") await client.query(`UPDATE tenants SET deleted = true, data = NULL, updated_at = clock_timestamp() WHERE id IN (SELECT x->>1 FROM jsonb_array_elements($1::jsonb) x)`, [payload]);
        else await client.query(`UPDATE ${sql} SET deleted = true, data = NULL, updated_at = clock_timestamp()
          WHERE (tenant_id, id) IN (SELECT x->>0, x->>1 FROM jsonb_array_elements($1::jsonb) x)`, [payload]);
        for (const [tenantId, id] of part) persisted.delete(key(tbl, tenantId, id));
      }
      for (let i = 0; i < upserts.length; i += BATCH) {
        const part = upserts.slice(i, i + BATCH), payload = JSON.stringify(part.map((u) => u.row));
        if (tbl === "tenants") await client.query(`INSERT INTO tenants (id, data) SELECT x->>'id', x->'data' FROM json_array_elements($1::json) x
          ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, deleted = false, updated_at = clock_timestamp()`, [payload]);
        else await client.query(`INSERT INTO ${sql} (tenant_id, id, data) SELECT x->>'tenantId', x->>'id', x->'data' FROM json_array_elements($1::json) x
          ON CONFLICT (tenant_id, id) DO UPDATE SET data = EXCLUDED.data, deleted = false, updated_at = clock_timestamp()`, [payload]);
        for (const u of part) persisted.set(u.k, u.json);
      }
    }
  });
  return store;
}

// Timeouts: a dead or unreachable database fails fast with a clear DbError instead of hanging every request
export const CONNECT_TIMEOUT_MS = 10_000, QUERY_TIMEOUT_MS = 30_000;
export class DbError extends Error {
  constructor(kind, message, cause) { super(message); this.kind = kind; this.status = 503; this.cause = cause; }
}
// pg / network error → DbError (connect_timeout | query_timeout | connection_lost), anything else unchanged
export function dbError(e, { connectMs = CONNECT_TIMEOUT_MS, queryMs = QUERY_TIMEOUT_MS } = {}) {
  if (!e || e instanceof DbError) return e;
  const m = String(e.message || "");
  if (/timeout expired|connection timeout/i.test(m)) return new DbError("connect_timeout", `The database did not accept a connection within ${connectMs / 1000} s. Check DATABASE_URL and that the database is running.`, e);
  if (/query read timeout/i.test(m) || e.code === "57014") return new DbError("query_timeout", `A database query took longer than ${queryMs / 1000} s and was stopped.`, e);
  if (/connection terminated|ECONNRESET|ECONNREFUSED|socket hang up|EPIPE/i.test(m) || ["ECONNRESET", "ECONNREFUSED", "EPIPE"].includes(e.code)) return new DbError("connection_lost", "The database connection was lost. Please try again.", e);
  return e;
}

// DATABASE_URL → a small pg pool. Use Neon's pooled URL (-pooler host) so serverless instances share connections.
// connectMs / queryMs: defaults 10 s / 30 s (env PG_CONNECT_TIMEOUT_MS / PG_QUERY_TIMEOUT_MS). The query limit is
// enforced by the client (query_timeout: also catches a silent, dropped connection) and asked of the server
// (statement_timeout). Neon's -pooler endpoint ignores startup parameters: there, set it once per role
// (ALTER ROLE <user> SET statement_timeout = '30s') to stop long queries on the server too.
export async function connectPg(url = process.env.DATABASE_URL, { connectMs = Number(process.env.PG_CONNECT_TIMEOUT_MS) || CONNECT_TIMEOUT_MS, queryMs = Number(process.env.PG_QUERY_TIMEOUT_MS) || QUERY_TIMEOUT_MS } = {}) {
  if (!url) throw new Error("DATABASE_URL is not set. Add your Neon connection string to .env (locally) or to Vercel → Settings → Environment Variables.");
  const { default: pg } = await import("pg");
  // TLS comes from the URL (?sslmode=require); certificates are verified
  const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX || 3), idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: connectMs, query_timeout: queryMs, statement_timeout: queryMs, keepAlive: true });
  // An idle connection that drops must not crash the process: the next query reconnects
  pool.on("error", (e) => console.error("[db] idle connection error:", dbError(e, { connectMs, queryMs }).message));
  const opts = { connectMs, queryMs };
  const query = pool.query.bind(pool), connect = pool.connect.bind(pool);
  pool.query = (...a) => query(...a).catch((e) => { throw dbError(e, opts); });
  // Checked-out clients (migrations) get the same clear errors
  pool.connect = (cb) => (typeof cb === "function" ? connect(cb) : wrapClient()); // pool.query uses the callback form
  const wrapClient = async () => {
    const client = await connect().catch((e) => { throw dbError(e, opts); });
    if (client.dbErrors) return client; // pooled clients are reused: wrap once
    const q = client.query.bind(client);
    client.query = (...a) => { const r = q(...a); return r && typeof r.catch === "function" ? r.catch((e) => { throw dbError(e, opts); }) : r; };
    client.dbErrors = true;
    return client;
  };
  return pool;
}
