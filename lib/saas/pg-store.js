// Postgres-backed store for serverless hosting (Vercel has no persistent disk).
// Same synchronous API as the file store: every row is kept in memory per function instance, and
//   - ready: loads all rows on cold start
//   - pull(): at the start of each request, applies rows other instances changed since the last pull
//   - flush(): before each response, writes the rows this instance changed (insert/update/delete)
// One table holds every row as JSONB: copilot_rows(tbl, id, tenant_id, data, deleted, updated_at).
// Conflicts are resolved per row, last write wins.
import { createMemoryStore, TABLES } from "./store.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS copilot_rows (
  tbl text NOT NULL, id text NOT NULL, tenant_id text, data jsonb, deleted boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY (tbl, id));
CREATE INDEX IF NOT EXISTS copilot_rows_updated ON copilot_rows (updated_at)`;
const OVERLAP_MS = 10_000; // re-read a small window so rows committed late by another instance are not missed
const BATCH = 500;

export async function createPgStore(client) {
  for (const q of SCHEMA.split(";")) if (q.trim()) await client.query(q);
  const data = Object.fromEntries(TABLES.map((t) => [t, []]));
  const persisted = new Map(); // "tbl\u0000id" -> JSON last written/read, to find what changed
  const dirty = new Set();
  const key = (tbl, id) => `${tbl}\u0000${id}`;

  const now = async () => (await client.query("SELECT clock_timestamp() AS now")).rows[0].now;
  let cursor = await now();
  for (const r of (await client.query("SELECT tbl, id, data FROM copilot_rows WHERE NOT deleted")).rows) {
    if (!data[r.tbl]) continue;
    data[r.tbl].push(r.data);
    persisted.set(key(r.tbl, r.id), JSON.stringify(r.data));
  }

  const store = createMemoryStore(data, (tbl) => dirty.add(tbl));

  let chain = Promise.resolve();
  const serial = (fn) => (chain = chain.then(fn, fn));

  store.pull = () => serial(async () => {
    const since = new Date(new Date(cursor).getTime() - OVERLAP_MS);
    cursor = await now();
    const { rows } = await client.query("SELECT tbl, id, data, deleted FROM copilot_rows WHERE updated_at > $1", [since]);
    for (const r of rows) {
      const list = data[r.tbl];
      if (!list) continue;
      const k = key(r.tbl, r.id), json = r.deleted ? null : JSON.stringify(r.data);
      const i = list.findIndex((x) => String(x.id) === r.id);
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
    const tables = [...dirty];
    dirty.clear();
    const upserts = [], deletes = [];
    for (const tbl of tables) {
      const seen = new Set();
      for (const row of data[tbl]) {
        const k = key(tbl, row.id), json = JSON.stringify(row);
        seen.add(k);
        if (persisted.get(k) !== json) upserts.push({ k, json, row: { tbl, id: String(row.id), tenantId: row.tenantId ?? null, data: row } });
      }
      for (const k of persisted.keys()) if (k.startsWith(tbl + "\u0000") && !seen.has(k)) deletes.push(k);
    }
    for (let i = 0; i < upserts.length; i += BATCH) {
      const part = upserts.slice(i, i + BATCH);
      await client.query(`INSERT INTO copilot_rows (tbl, id, tenant_id, data)
        SELECT x->>'tbl', x->>'id', x->>'tenantId', x->'data' FROM jsonb_array_elements($1::jsonb) x
        ON CONFLICT (tbl, id) DO UPDATE SET data = EXCLUDED.data, tenant_id = EXCLUDED.tenant_id, deleted = false, updated_at = clock_timestamp()`,
      [JSON.stringify(part.map((u) => u.row))]);
      for (const u of part) persisted.set(u.k, u.json);
    }
    for (let i = 0; i < deletes.length; i += BATCH) {
      const part = deletes.slice(i, i + BATCH).map((k) => k.split("\u0000"));
      await client.query(`UPDATE copilot_rows SET deleted = true, data = NULL, updated_at = clock_timestamp()
        WHERE (tbl, id) IN (SELECT x->>0, x->>1 FROM jsonb_array_elements($1::jsonb) x)`, [JSON.stringify(part)]);
      for (const [t, id] of part) persisted.delete(key(t, id));
    }
  });

  // One-off import (scripts/migrate-to-postgres.js): replace everything with a file store's data
  store.importAll = async (snapshot) => {
    for (const t of TABLES) { data[t].splice(0, data[t].length, ...(snapshot[t] || [])); dirty.add(t); }
    await store.flush();
  };
  return store;
}

// DATABASE_URL → a small pg pool (one connection per function instance is enough)
export async function connectPg(url = process.env.DATABASE_URL) {
  const { default: pg } = await import("pg");
  // TLS comes from the URL (Neon / Vercel Postgres URLs include ?sslmode=require); certificates are verified
  return new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX || 3), idleTimeoutMillis: 10_000 });
}
