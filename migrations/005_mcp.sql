-- 005: MCP connections. A company (tenant) can connect one or more MCP servers; each server's tools are synced
-- into mcp_tools. Same row shape as the other tenant tables (see 001): the row lives in `data`, and the columns
-- below are generated from it for lookups and constraints. tenant_id is the company id.
-- Secrets never appear in generated columns: data.serverUrl and data.authConfig are AES-256-GCM ciphertext
-- (key: MCP_ENCRYPTION_KEY, see lib/mcp/secrets.js).

CREATE TABLE IF NOT EXISTS mcp_connections (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  name text GENERATED ALWAYS AS (data->>'name') STORED,
  transport text GENERATED ALWAYS AS (data->>'transport') STORED,
  auth_type text GENERATED ALWAYS AS (data->>'authType') STORED,
  status text GENERATED ALWAYS AS (data->>'status') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT mcp_connections_transport CHECK (transport IN ('streamable_http', 'sse_legacy')),
  CONSTRAINT mcp_connections_auth_type CHECK (auth_type IN ('none', 'url_key', 'bearer', 'custom_headers', 'oauth', 'client_credentials')),
  CONSTRAINT mcp_connections_status CHECK (status IN ('pending', 'connected', 'error'))
);
CREATE INDEX IF NOT EXISTS mcp_connections_updated ON mcp_connections (updated_at);

CREATE TABLE IF NOT EXISTS mcp_tools (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  connection_id text GENERATED ALWAYS AS (data->>'connectionId') STORED,
  name text GENERATED ALWAYS AS (data->>'name') STORED,
  risk_level text GENERATED ALWAYS AS (data->>'riskLevel') STORED,
  enabled boolean GENERATED ALWAYS AS ((data->>'enabled')::boolean) STORED,
  schema_hash text GENERATED ALWAYS AS (data->>'schemaHash') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT mcp_tools_risk_level CHECK (risk_level IN ('read', 'write', 'destructive', 'unknown'))
);
CREATE INDEX IF NOT EXISTS mcp_tools_updated ON mcp_tools (updated_at);
-- One row per tool name per connection (soft-deleted rows have data = NULL, so they never collide)
CREATE UNIQUE INDEX IF NOT EXISTS mcp_tools_connection_name ON mcp_tools (connection_id, name);
CREATE INDEX IF NOT EXISTS mcp_tools_tenant_connection ON mcp_tools (tenant_id, connection_id);
