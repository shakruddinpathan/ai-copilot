-- 006: AI Actions. One row per API action the admin has changed on the AI Actions screen (enabled, requires
-- confirmation, allowed end-user roles); actions without a row use the defaults for their risk level.
-- MCP tools keep the same settings on their mcp_tools row. Same row shape as the other tenant tables (see 001).

CREATE TABLE IF NOT EXISTS ai_action_settings (
  seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id text NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  id text NOT NULL,
  data json,
  capability_id text GENERATED ALWAYS AS (data->>'capabilityId') STORED,
  deleted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS ai_action_settings_updated ON ai_action_settings (updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS ai_action_settings_capability ON ai_action_settings (tenant_id, capability_id);
