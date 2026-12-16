// Postgres store (Neon locally and on Vercel). One table per entity, see migrations/.
// Same synchronous API as before for the app code: rows are cached in memory per process/instance, and
//   - ready: loads all rows on cold start
//   - pull(): at the start of each request, applies rows other instances changed since the last pull
//   - flush(): before each response, writes the rows this instance changed (insert/update/delete)
// Rows are stored as json (not jsonb) so field order is kept, e.g. table columns and action lists.
// Writes always carry tenant_id (part of every tenant table's primary key). Last write wins per row.
// Embeddings are the exception: knowledge_embeddings (pgvector) is queried directly per tenant through
// store.tenant(id).vectors (vectorStore below) and never loaded into memory.
import { createMemoryStore, TABLES } from "./store.js";
import { runMigrations } from "./migrations.js";
import { isProductionDb } from "./db-guard.js";

// Store table name -> SQL table
export const SQL_TABLES = {
  tenants: "tenants", admins: "admins", adminSessions: "admin_sessions", apiKeys: "api_keys", settings: "settings", manifests: "manifests",
  onboarding: "onboarding", knowledgeSources: "knowledge_sources", knowledgeChunks: "knowledge_chunks", conversations: "conversations",
  messages: "messages", chatSessions: "chat_sessions", chatLogs: "chat_logs", auditLog: "audit_log", emails: "emails",
  companyProfiles: "company_profiles", trainingAnswers: "training_answers", mcpConnections: "mcp_connections", mcpTools: "mcp_tools", aiActionSettings: "ai_action_settings", toolCalls: "tool_calls",
};
for (const t of TABLES) if (!SQL_TABLES[t]) throw new Error(`No SQL table for ${t}`);

const OVERLAP_MS = 10_000; // re-read a small window so rows committed late by another instance are not missed
const BATCH = 500;
const tenantCol = (t) => (t === "tenants" ? "NULL::text" : "tenant_id");
const selectAll = (where) => TABLES.map((t, i) => `SELECT ${i} AS t, seq, id, ${tenantCol(t)} AS tenant_id, data, deleted FROM ${SQL_TABLES[t]} WHERE ${where}`).join("\nUNION ALL\n") + "\nORDER BY t, seq";

// ---- Embeddings (pgvector): knowledge_embeddings, never cached in memory ----
// Each vector carries the provider, model and dimension that made it (embedderId = provider:model:dims).
// Search compares only vectors of one embedder; rows of another model or length are never scored.
export class VectorError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }
export const embedderIdOf = (provider, model, dims) => `${provider}:${model}:${dims}`;
const VECTOR_BATCH = 200;
const finiteList = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "number" && Number.isFinite(x));
const vectorLiteral = (v) => `[${v.join(",")}]`;

function checkEmbedderId(embedderId, dims) {
  if (typeof embedderId !== "string" || !embedderId.endsWith(`:${dims}`)) throw new VectorError(`embedderId "${embedderId}" does not end with :${dims}`);
}

// The tenant's embedding store; tenantId is fixed here and in every statement
export function vectorStore(client, tenantId) {
  return {
    // rows: [{ chunkId, sourceId, embedProvider, embedModel, dims, embedderId, contentHash?, embedding }]
    async upsert(rows) {
      for (const [i, r] of rows.entries()) {
        const at = `row ${i}`;
        if (!r?.chunkId || !r.sourceId) throw new VectorError(`${at}: chunkId and sourceId are required`);
        if (!r.embedProvider || !r.embedModel) throw new VectorError(`${at}: embedProvider and embedModel are required`);
        if (!Number.isInteger(r.dims) || r.dims < 1) throw new VectorError(`${at}: dims must be a positive whole number`);
        if (!finiteList(r.embedding)) throw new VectorError(`${at}: embedding must be a list of numbers`);
        if (r.embedding.length !== r.dims) throw new VectorError(`${at}: embedding has ${r.embedding.length} numbers, dims says ${r.dims}`);
        if (r.embedderId !== embedderIdOf(r.embedProvider, r.embedModel, r.dims)) throw new VectorError(`${at}: embedderId must be ${embedderIdOf(r.embedProvider, r.embedModel, r.dims)}`);
      }
      for (let i = 0; i < rows.length; i += VECTOR_BATCH) {
        const payload = JSON.stringify(rows.slice(i, i + VECTOR_BATCH).map((r) => ({ ...r, contentHash: r.contentHash ?? null, embedding: vectorLiteral(r.embedding) })));
        await client.query(`INSERT INTO knowledge_embeddings (tenant_id, chunk_id, source_id, embed_provider, embed_model, dims, embedder_id, content_hash, embedding)
          SELECT $1, x->>'chunkId', x->>'sourceId', x->>'embedProvider', x->>'embedModel', (x->>'dims')::int, x->>'embedderId', x->>'contentHash', (x->>'embedding')::vector
          FROM json_array_elements($2::json) x
          ON CONFLICT (tenant_id, chunk_id, embedder_id) DO UPDATE SET source_id = EXCLUDED.source_id, content_hash = EXCLUDED.content_hash, embedding = EXCLUDED.embedding, created_at = now()`, [tenantId, payload]);
      }
      return rows.length;
    },
    // → [{ chunkId, sourceId, similarity }] best first (cosine similarity, 1 = same direction)
    async search({ embedderId, vector, k = 20 }) {
      if (!finiteList(vector)) throw new VectorError("vector must be a list of numbers");
      checkEmbedderId(embedderId, vector.length);
      const { rows } = await client.query(`SELECT chunk_id, source_id, 1 - (embedding <=> $3::vector) AS similarity FROM knowledge_embeddings
        WHERE tenant_id = $1 AND embedder_id = $2 AND dims = $4 ORDER BY embedding <=> $3::vector LIMIT $5`,
      [tenantId, embedderId, vectorLiteral(vector), vector.length, Math.max(1, Math.min(200, k | 0))]);
      // A zero vector (e.g. text the embedder has no tokens for) has no direction: NaN similarity, never a match
      return rows.map((r) => ({ chunkId: r.chunk_id, sourceId: r.source_id, similarity: Number(r.similarity) })).filter((r) => Number.isFinite(r.similarity));
    },
    // Live chunks matching any of the terms ('simple' config: no stemming, Unicode words kept). terms: [{ word, prefix }]
    // (prefix = `word:*`, for stems of Latin words), or queries: plain text (every word, exact). Each term is tokenized
    // by Postgres like tsv itself. → [{ chunkId, sourceId, rank, matched }] best first; matched = how many terms the
    // chunk contains (content-word coverage).
    async keywordSearch({ terms, queries, k = 20 }) {
      const list = terms || (Array.isArray(queries) ? queries : [queries]).flatMap((q) => String(q ?? "").slice(0, 2000).match(/[\p{L}\p{M}\p{N}]+/gu) || []).map((word) => ({ word, prefix: false }));
      const uniq = [...new Map(list.filter((t) => String(t?.word ?? "").trim()).map((t) => [`${t.word}\u0000${!!t.prefix}`, t])).values()].slice(0, 64);
      if (!uniq.length) return [];
      const { rows } = await client.query(`WITH t AS (SELECT w, p FROM unnest($2::text[], $3::bool[]) AS x(w, p)),
          tq AS (SELECT w, p, string_agg(quote_literal(lex) || CASE WHEN p THEN ':*' ELSE '' END, ' & ') AS q
            FROM t, unnest(tsvector_to_array(to_tsvector('simple', w))) AS lex GROUP BY w, p),
          anyq AS (SELECT to_tsquery('simple', string_agg('(' || q || ')', ' | ')) AS q FROM tq)
        SELECT c.id AS chunk_id, c.source_id, ts_rank(c.tsv, anyq.q) AS rank,
          (SELECT count(*) FROM tq WHERE c.tsv @@ to_tsquery('simple', tq.q))::int AS matched
        FROM knowledge_chunks c, anyq WHERE c.tenant_id = $1 AND NOT c.deleted AND anyq.q IS NOT NULL AND c.tsv @@ anyq.q
        ORDER BY rank DESC, c.id LIMIT $4`, [tenantId, uniq.map((t) => String(t.word).slice(0, 100)), uniq.map((t) => !!t.prefix), Math.max(1, Math.min(200, k | 0))]);
      return rows.map((r) => ({ chunkId: r.chunk_id, sourceId: r.source_id, rank: Number(r.rank), matched: r.matched }));
    },
    // Vectors whose chunk is no longer in keepChunkIds (re-sync clean-up) → number removed
    async removeOrphans(sourceId, keepChunkIds) {
      const { rows } = await client.query(`DELETE FROM knowledge_embeddings WHERE tenant_id = $1 AND source_id = $2 AND NOT (chunk_id = ANY($3::text[])) RETURNING 1`,
        [tenantId, sourceId, [...keepChunkIds].map(String)]);
      return rows.length;
    },
    // Chunk ids of a source that already have a vector under this embedder (what indexing can skip)
    async chunkIds({ sourceId, embedderId }) {
      const { rows } = await client.query("SELECT chunk_id FROM knowledge_embeddings WHERE tenant_id = $1 AND source_id = $2 AND embedder_id = $3", [tenantId, sourceId, embedderId]);
      return new Set(rows.map((r) => r.chunk_id));
    },
    // After a re-index: the source's vectors made by any other embedder
    async removeOtherEmbedders(sourceId, embedderId) {
      return (await client.query("DELETE FROM knowledge_embeddings WHERE tenant_id = $1 AND source_id = $2 AND embedder_id <> $3 RETURNING 1", [tenantId, sourceId, embedderId])).rows.length;
    },
    async removeBySource(sourceId) {
      await client.query("DELETE FROM knowledge_index_leases WHERE tenant_id = $1 AND source_id = $2", [tenantId, sourceId]);
      return (await client.query("DELETE FROM knowledge_embeddings WHERE tenant_id = $1 AND source_id = $2 RETURNING 1", [tenantId, sourceId])).rows.length;
    },
    async removeAll() {
      await client.query("DELETE FROM knowledge_index_leases WHERE tenant_id = $1", [tenantId]);
      return (await client.query("DELETE FROM knowledge_embeddings WHERE tenant_id = $1 RETURNING 1", [tenantId])).rows.length;
    },
    async count({ embedderId } = {}) {
      const { rows } = embedderId
        ? await client.query("SELECT count(*)::int AS n FROM knowledge_embeddings WHERE tenant_id = $1 AND embedder_id = $2", [tenantId, embedderId])
        : await client.query("SELECT count(*)::int AS n FROM knowledge_embeddings WHERE tenant_id = $1", [tenantId]);
      return rows[0].n;
    },
  };
}

// ---- Indexing leases: one worker per knowledge source across instances (knowledge_index_leases) ----
// acquire: free or expired → taken (true); held by someone else → false. renew/release only by the holder.
export function leaseStore(client, tenantId) {
  const ms = (n) => Math.max(1000, Math.round(Number(n) || 60_000));
  return {
    async acquire(sourceId, holder, forMs = 60_000) {
      const { rows } = await client.query(`INSERT INTO knowledge_index_leases (tenant_id, source_id, holder, lease_until)
        VALUES ($1, $2, $3, clock_timestamp() + ($4 || ' milliseconds')::interval)
        ON CONFLICT (tenant_id, source_id) DO UPDATE SET holder = EXCLUDED.holder, lease_until = EXCLUDED.lease_until
        WHERE knowledge_index_leases.lease_until < clock_timestamp() OR knowledge_index_leases.holder = EXCLUDED.holder
        RETURNING 1`, [tenantId, sourceId, holder, String(ms(forMs))]);
      return rows.length === 1;
    },
    async renew(sourceId, holder, forMs = 60_000) {
      const { rows } = await client.query(`UPDATE knowledge_index_leases SET lease_until = clock_timestamp() + ($4 || ' milliseconds')::interval
        WHERE tenant_id = $1 AND source_id = $2 AND holder = $3 RETURNING 1`, [tenantId, sourceId, holder, String(ms(forMs))]);
      return rows.length === 1;
    },
    async release(sourceId, holder) {
      await client.query("DELETE FROM knowledge_index_leases WHERE tenant_id = $1 AND source_id = $2 AND holder = $3", [tenantId, sourceId, holder]);
    },
  };
}

// databaseUrl: the URL the client connects to (none for an injected test client); marks a production store
export async function createPgStore(client, { migrate = true, databaseUrl } = {}) {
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

  const store = createMemoryStore(data, (tbl) => dirty.add(tbl), { vectors: (tenantId) => vectorStore(client, tenantId), leases: (tenantId) => leaseStore(client, tenantId), production: !!databaseUrl && isProductionDb(databaseUrl) });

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
        if (tbl === "tenants") {
          await client.query(`UPDATE tenants SET deleted = true, data = NULL, updated_at = clock_timestamp() WHERE id IN (SELECT x->>1 FROM jsonb_array_elements($1::jsonb) x)`, [payload]);
          // A deleted company's embeddings go too (they are derived from its docs; privacy / DPDP)
          for (const [, id] of part) await vectorStore(client, id).removeAll();
        }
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
