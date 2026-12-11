-- 009: docs answers (docs/specs/docs-answers.md step 2). Embeddings move to pgvector, outside the in-memory store:
-- knowledge_embeddings is read and written only through store.tenant(id).vectors (pg-store.js), never loaded
-- into memory. Every vector carries the provider, model and dimension that made it; search compares only
-- vectors of one embedder. Keyword search gets a Unicode-aware tsvector on knowledge_chunks ('simple' config).
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS knowledge_embeddings (
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  chunk_id text NOT NULL,
  source_id text NOT NULL,
  embed_provider text NOT NULL,
  embed_model text NOT NULL,
  dims integer NOT NULL CHECK (dims > 0),
  embedder_id text NOT NULL,
  content_hash text,
  -- Untyped: dimensions differ by model. embedder_id + dims in every query keep one model's vectors together.
  embedding vector NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, chunk_id, embedder_id),
  CONSTRAINT knowledge_embeddings_dims CHECK (vector_dims(embedding) = dims),
  CONSTRAINT knowledge_embeddings_embedder_id CHECK (embedder_id = embed_provider || ':' || embed_model || ':' || dims)
);
CREATE INDEX IF NOT EXISTS knowledge_embeddings_embedder ON knowledge_embeddings (tenant_id, embedder_id);
CREATE INDEX IF NOT EXISTS knowledge_embeddings_source ON knowledge_embeddings (tenant_id, source_id);

-- Keyword search over title, section path and text. 'simple' keeps every word as is (no English stemming),
-- so Hindi (Devanagari) and Hinglish words are indexed too.
ALTER TABLE knowledge_chunks ADD COLUMN IF NOT EXISTS tsv tsvector GENERATED ALWAYS AS (
  to_tsvector('simple'::regconfig, coalesce(data->>'title', '') || ' ' || coalesce(data->>'section', '') || ' ' || coalesce(data->>'text', ''))
) STORED;
CREATE INDEX IF NOT EXISTS knowledge_chunks_tsv ON knowledge_chunks USING gin (tsv);
