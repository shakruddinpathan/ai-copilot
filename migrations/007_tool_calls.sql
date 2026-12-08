-- 007: MCP tool calls made by the chat copilot, one row per call (company = tenant_id): user, tool, arguments
-- (secrets redacted before they are stored), result status, error type and duration. Same row shape as 001.

CREATE TABLE IF NOT EXISTS tool_calls (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  tool text GENERATED ALWAYS AS (data->>'tool') STORED,
  user_id text GENERATED ALWAYS AS (data->>'userId') STORED,
  status text GENERATED ALWAYS AS (data->>'status') STORED,
  duration_ms integer GENERATED ALWAYS AS ((data->>'durationMs')::integer) STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS tool_calls_updated ON tool_calls (updated_at);
CREATE INDEX IF NOT EXISTS tool_calls_tenant_time ON tool_calls (tenant_id, created_at);
