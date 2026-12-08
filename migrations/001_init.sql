-- 001: one table per entity. Every tenant-owned table has tenant_id (FK to tenants) in its primary key.
-- Each row's fields are kept in `data` (json, which keeps field order); frequently used fields are exposed as generated columns.
-- Soft deletes (deleted = true) let other serverless instances see removals.

CREATE TABLE IF NOT EXISTS tenants (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  id text PRIMARY KEY,
  data json,
  name text GENERATED ALWAYS AS (data->>'name') STORED,
  slug text GENERATED ALWAYS AS (data->>'slug') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX IF NOT EXISTS tenants_slug ON tenants (slug) WHERE NOT deleted;
CREATE INDEX IF NOT EXISTS tenants_updated ON tenants (updated_at);

CREATE TABLE IF NOT EXISTS admins (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  email text GENERATED ALWAYS AS (data->>'email') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS admins_updated ON admins (updated_at);
CREATE INDEX IF NOT EXISTS admins_email ON admins (tenant_id, email);

CREATE TABLE IF NOT EXISTS admin_sessions (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  token_hash text GENERATED ALWAYS AS (data->>'tokenHash') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS admin_sessions_updated ON admin_sessions (updated_at);
CREATE INDEX IF NOT EXISTS admin_sessions_token_hash ON admin_sessions (tenant_id, token_hash);

CREATE TABLE IF NOT EXISTS api_keys (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  key_hash text GENERATED ALWAYS AS (data->>'hash') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS api_keys_updated ON api_keys (updated_at);
CREATE INDEX IF NOT EXISTS api_keys_key_hash ON api_keys (tenant_id, key_hash);

CREATE TABLE IF NOT EXISTS settings (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS settings_updated ON settings (updated_at);

CREATE TABLE IF NOT EXISTS manifests (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS manifests_updated ON manifests (updated_at);

CREATE TABLE IF NOT EXISTS onboarding (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS onboarding_updated ON onboarding (updated_at);

CREATE TABLE IF NOT EXISTS knowledge_sources (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  type text GENERATED ALWAYS AS (data->>'type') STORED,
  status text GENERATED ALWAYS AS (data->>'status') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS knowledge_sources_updated ON knowledge_sources (updated_at);
CREATE INDEX IF NOT EXISTS knowledge_sources_type ON knowledge_sources (tenant_id, type);
CREATE INDEX IF NOT EXISTS knowledge_sources_status ON knowledge_sources (tenant_id, status);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  source_id text GENERATED ALWAYS AS (data->>'sourceId') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS knowledge_chunks_updated ON knowledge_chunks (updated_at);
CREATE INDEX IF NOT EXISTS knowledge_chunks_source_id ON knowledge_chunks (tenant_id, source_id);

CREATE TABLE IF NOT EXISTS conversations (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  status text GENERATED ALWAYS AS (data->>'status') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS conversations_updated ON conversations (updated_at);
CREATE INDEX IF NOT EXISTS conversations_status ON conversations (tenant_id, status);

CREATE TABLE IF NOT EXISTS messages (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  conversation_id text GENERATED ALWAYS AS (data->>'conversationId') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS messages_updated ON messages (updated_at);
CREATE INDEX IF NOT EXISTS messages_conversation_id ON messages (tenant_id, conversation_id);

CREATE TABLE IF NOT EXISTS chat_sessions (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  session_key text GENERATED ALWAYS AS (data->>'key') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS chat_sessions_updated ON chat_sessions (updated_at);
CREATE INDEX IF NOT EXISTS chat_sessions_session_key ON chat_sessions (tenant_id, session_key);

CREATE TABLE IF NOT EXISTS chat_logs (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS chat_logs_updated ON chat_logs (updated_at);

CREATE TABLE IF NOT EXISTS audit_log (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS audit_log_updated ON audit_log (updated_at);

CREATE TABLE IF NOT EXISTS emails (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS emails_updated ON emails (updated_at);

CREATE TABLE IF NOT EXISTS demo_users (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  token text GENERATED ALWAYS AS (data->>'token') STORED,
  role text GENERATED ALWAYS AS (data->>'role') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS demo_users_updated ON demo_users (updated_at);
CREATE INDEX IF NOT EXISTS demo_users_token ON demo_users (tenant_id, token);
CREATE INDEX IF NOT EXISTS demo_users_role ON demo_users (tenant_id, role);

CREATE TABLE IF NOT EXISTS demo_advertisers (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  name text GENERATED ALWAYS AS (data->>'name') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS demo_advertisers_updated ON demo_advertisers (updated_at);
CREATE INDEX IF NOT EXISTS demo_advertisers_name ON demo_advertisers (tenant_id, name);

CREATE TABLE IF NOT EXISTS demo_publishers (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  name text GENERATED ALWAYS AS (data->>'name') STORED,
  status text GENERATED ALWAYS AS (data->>'status') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS demo_publishers_updated ON demo_publishers (updated_at);
CREATE INDEX IF NOT EXISTS demo_publishers_name ON demo_publishers (tenant_id, name);
CREATE INDEX IF NOT EXISTS demo_publishers_status ON demo_publishers (tenant_id, status);

CREATE TABLE IF NOT EXISTS demo_campaigns (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  name text GENERATED ALWAYS AS (data->>'name') STORED,
  status text GENERATED ALWAYS AS (data->>'status') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS demo_campaigns_updated ON demo_campaigns (updated_at);
CREATE INDEX IF NOT EXISTS demo_campaigns_name ON demo_campaigns (tenant_id, name);
CREATE INDEX IF NOT EXISTS demo_campaigns_status ON demo_campaigns (tenant_id, status);

CREATE TABLE IF NOT EXISTS demo_invoices (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  number text GENERATED ALWAYS AS (data->>'number') STORED,
  status text GENERATED ALWAYS AS (data->>'status') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS demo_invoices_updated ON demo_invoices (updated_at);
CREATE INDEX IF NOT EXISTS demo_invoices_number ON demo_invoices (tenant_id, number);
CREATE INDEX IF NOT EXISTS demo_invoices_status ON demo_invoices (tenant_id, status);
