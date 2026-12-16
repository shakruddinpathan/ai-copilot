-- 010: one indexing worker per knowledge source (docs/specs/docs-answers.md step 4). Several Vercel instances,
-- admin tabs and the cron may try to sync the same source; a worker must hold the source's lease, taken with a
-- conditional upsert (free or expired) and renewed after every batch. Never cached in memory (pg-store.js leaseStore).
CREATE TABLE IF NOT EXISTS knowledge_index_leases (
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  source_id text NOT NULL,
  holder text NOT NULL,
  lease_until timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, source_id)
);
