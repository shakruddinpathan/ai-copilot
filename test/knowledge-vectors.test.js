// Embedding store (pgvector, docs/specs/docs-answers.md step 2): migration 009, per-tenant isolation, no mixing
// of embedding models, keyword search over chunks (Unicode), orphan clean-up, and removal on tenant delete.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { newPg } from "./helpers/pg.js";
import { createPgStore, SQL_TABLES, VectorError, embedderIdOf } from "../lib/saas/pg-store.js";
import { createMemoryStore } from "../lib/saas/store.js";
import { runMigrations } from "../lib/saas/migrations.js";

const X = { embedProvider: "ollama", embedModel: "model-x", dims: 3 };
const Y = { embedProvider: "ollama", embedModel: "model-y", dims: 3 };
const Z = { embedProvider: "openai", embedModel: "model-z", dims: 4 };
const idOf = (e) => embedderIdOf(e.embedProvider, e.embedModel, e.dims);
const row = (e, chunkId, embedding, sourceId = "s1") => ({ ...e, embedderId: idOf(e), chunkId, sourceId, contentHash: `h-${chunkId}`, embedding });

let pg, store, A, B;
before(async () => {
  pg = newPg();
  store = await createPgStore(pg);
  A = store.tenant(store.createTenant({ name: "A Co", slug: "a-co" }).id);
  B = store.tenant(store.createTenant({ name: "B Co", slug: "b-co" }).id);
  await store.flush(); // tenants must exist before their vectors (FK)
});

test("migration 009: pgvector, knowledge_embeddings, tsv column; re-running applies nothing", async () => {
  const ext = await pg.query("SELECT extname FROM pg_extension WHERE extname = 'vector'");
  assert.equal(ext.rows.length, 1);
  const cols = (await pg.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'knowledge_embeddings'")).rows.map((r) => r.column_name);
  for (const c of ["tenant_id", "chunk_id", "source_id", "embed_provider", "embed_model", "dims", "embedder_id", "content_hash", "embedding"]) assert.ok(cols.includes(c), c);
  const tsv = await pg.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'knowledge_chunks' AND column_name = 'tsv'");
  assert.equal(tsv.rows.length, 1);
  assert.deepEqual(await runMigrations(pg), []);
});

test("embeddings are never cached: not in SQL_TABLES; a store without Postgres has no vectors", () => {
  assert.ok(!Object.values(SQL_TABLES).includes("knowledge_embeddings"));
  const mem = createMemoryStore({}, () => {});
  assert.equal(mem.tenant(mem.createTenant({ name: "M", slug: "m" }).id).vectors, null);
});

test("isolation: a tenant only finds and removes its own vectors", async () => {
  await A.vectors.upsert([row(X, "a1", [1, 0, 0])]);
  await B.vectors.upsert([row(X, "b1", [1, 0, 0])]);
  const hitsA = await A.vectors.search({ embedderId: idOf(X), vector: [1, 0, 0] });
  assert.deepEqual(hitsA.map((h) => h.chunkId), ["a1"]);
  assert.ok(Math.abs(hitsA[0].similarity - 1) < 1e-6);
  assert.deepEqual((await B.vectors.search({ embedderId: idOf(X), vector: [1, 0, 0] })).map((h) => h.chunkId), ["b1"]);
  assert.equal(await A.vectors.removeBySource("s1"), 1);
  assert.equal(await A.vectors.count(), 0);
  assert.equal(await B.vectors.count(), 1);
  await B.vectors.removeAll();
});

test("no model mixing: search scores only the query's embedder; wrong lengths and ids are refused", async () => {
  await A.vectors.upsert([row(X, "x1", [1, 0, 0]), row(Y, "y1", [1, 0, 0]), row(Z, "z1", [1, 0, 0, 0])]);
  assert.deepEqual((await A.vectors.search({ embedderId: idOf(X), vector: [1, 0, 0] })).map((h) => h.chunkId), ["x1"]);
  assert.deepEqual((await A.vectors.search({ embedderId: idOf(Y), vector: [1, 0, 0] })).map((h) => h.chunkId), ["y1"]);
  assert.deepEqual((await A.vectors.search({ embedderId: idOf(Z), vector: [1, 0, 0, 0] })).map((h) => h.chunkId), ["z1"]);
  assert.equal(await A.vectors.count({ embedderId: idOf(X) }), 1);

  // A query vector whose length doesn't match the embedder id
  await assert.rejects(A.vectors.search({ embedderId: idOf(Z), vector: [1, 0, 0] }), VectorError);
  // Rows: length ≠ dims, id not provider:model:dims, non-numbers
  await assert.rejects(A.vectors.upsert([row(X, "bad", [1, 0])]), /2 numbers, dims says 3/);
  await assert.rejects(A.vectors.upsert([{ ...row(X, "bad", [1, 0, 0]), embedderId: "ollama:model-y:3" }]), /embedderId must be ollama:model-x:3/);
  await assert.rejects(A.vectors.upsert([row(X, "bad", [1, "x", 0])]), VectorError);
  // The database refuses a mismatch even if the code check were skipped
  await assert.rejects(pg.query(`INSERT INTO knowledge_embeddings (tenant_id, chunk_id, source_id, embed_provider, embed_model, dims, embedder_id, embedding)
    VALUES ($1, 'raw', 's1', 'ollama', 'model-x', 3, 'ollama:model-x:3', '[1,0]')`, [A.tenantId]), /knowledge_embeddings_dims/);
  await assert.rejects(pg.query(`INSERT INTO knowledge_embeddings (tenant_id, chunk_id, source_id, embed_provider, embed_model, dims, embedder_id, embedding)
    VALUES ($1, 'raw', 's1', 'ollama', 'model-x', 3, 'ollama:model-y:3', '[1,0,0]')`, [A.tenantId]), /knowledge_embeddings_embedder_id/);
  // Re-upserting the same chunk + embedder replaces it
  await A.vectors.upsert([row(X, "x1", [0, 1, 0])]);
  assert.equal(await A.vectors.count({ embedderId: idOf(X) }), 1);
  assert.ok((await A.vectors.search({ embedderId: idOf(X), vector: [0, 1, 0] }))[0].similarity > 0.99);
  await A.vectors.removeAll();
});

test("re-sync clean-up: vectors of chunks that no longer exist are removed, others kept", async () => {
  await A.vectors.upsert([row(X, "c1", [1, 0, 0]), row(X, "c2", [0, 1, 0]), row(Y, "c2", [0, 1, 0]), row(X, "c3", [0, 0, 1], "s2")]);
  assert.equal(await A.vectors.removeOrphans("s1", ["c1"]), 2); // c2 under both embedders
  assert.deepEqual((await A.vectors.search({ embedderId: idOf(X), vector: [1, 0, 0] })).map((h) => h.chunkId).sort(), ["c1", "c3"]);
  assert.equal(await A.vectors.removeOrphans("s1", []), 1);
  assert.equal(await A.vectors.count(), 1); // other source untouched
  await A.vectors.removeAll();
});

test("keyword search: Unicode words, any word of any query, live chunks of this tenant only", async () => {
  const [en, hi, gone] = A.insertMany("knowledgeChunks", [
    { sourceId: "s1", title: "Creating an invoice", text: "Open Invoices and click New invoice." },
    { sourceId: "s1", title: "टीम में सदस्य जोड़ना", text: "सेटिंग्स में जाकर नया सदस्य जोड़ें।" },
    { sourceId: "s1", title: "Old page", text: "Archived invoice notes." },
  ]);
  B.insert("knowledgeChunks", { sourceId: "s9", title: "Creating an invoice", text: "B's own invoice page." });
  await store.flush();
  A.remove("knowledgeChunks", { id: gone.id });
  await store.flush();

  assert.deepEqual((await A.vectors.keywordSearch({ queries: ["नया सदस्य कैसे जोड़ें?"] })).map((h) => h.chunkId), [hi.id]);
  // Hinglish words + an English rewrite; only A's live English chunk
  const hits = await A.vectors.keywordSearch({ queries: ["invoice kaise banaye", "how to create an invoice"] });
  assert.deepEqual(hits.map((h) => h.chunkId), [en.id]);
  assert.ok(hits[0].rank > 0);
  assert.deepEqual(await A.vectors.keywordSearch({ queries: ["   ", ""] }), []);
  assert.deepEqual(await A.vectors.keywordSearch({ queries: ["zzzz"] }), []);
});

test("deleting a tenant removes its embeddings (and only its own)", async () => {
  const C = store.tenant(store.createTenant({ name: "C Co", slug: "c-co" }).id);
  await store.flush();
  await C.vectors.upsert([row(X, "c1", [1, 0, 0])]);
  await B.vectors.upsert([row(X, "b1", [1, 0, 0])]);
  C.insert("knowledgeSources", { type: "qa", name: "Q" });
  store.deleteTenant(C.tenantId);
  await store.flush();
  const left = await pg.query("SELECT tenant_id FROM knowledge_embeddings");
  assert.deepEqual(left.rows.map((r) => r.tenant_id), [B.tenantId]);
  assert.equal((await pg.query("SELECT deleted FROM tenants WHERE id = $1", [C.tenantId])).rows[0].deleted, true);
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM knowledge_sources WHERE tenant_id = $1 AND NOT deleted", [C.tenantId])).rows[0].n, 0);
  assert.throws(() => store.tenant(C.tenantId), /Unknown tenant/);
  await B.vectors.removeAll();
});
