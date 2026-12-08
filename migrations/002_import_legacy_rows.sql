-- 002: one-time import from the previous single-table storage (copilot_rows), if it exists.
-- The old table is left in place untouched; drop it yourself once you have checked the data.
DO $$
BEGIN
  IF to_regclass('copilot_rows') IS NOT NULL THEN
    INSERT INTO tenants (id, data) SELECT id, data::json FROM copilot_rows WHERE tbl = 'tenants' AND NOT deleted ON CONFLICT DO NOTHING;
    INSERT INTO admins (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'admins' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO admin_sessions (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'adminSessions' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO api_keys (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'apiKeys' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO settings (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'settings' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO manifests (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'manifests' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO onboarding (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'onboarding' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO knowledge_sources (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'knowledgeSources' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO knowledge_chunks (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'knowledgeChunks' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO conversations (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'conversations' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO messages (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'messages' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO chat_sessions (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'chatSessions' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO chat_logs (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'chatLogs' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO audit_log (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'auditLog' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO emails (tenant_id, id, data) SELECT r.tenant_id, r.id, r.data::json FROM copilot_rows r
      WHERE r.tbl = 'emails' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    -- The demo panel was stored as one JSON blob per tenant; split it into rows
    INSERT INTO demo_advertisers (tenant_id, id, data)
      SELECT r.tenant_id, e->>'id', (e || jsonb_build_object('tenantId', r.tenant_id))::json
      FROM copilot_rows r, jsonb_array_elements(r.data->'state'->'advertisers') e
      WHERE r.tbl = 'panelState' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO demo_publishers (tenant_id, id, data)
      SELECT r.tenant_id, e->>'id', (e || jsonb_build_object('tenantId', r.tenant_id))::json
      FROM copilot_rows r, jsonb_array_elements(r.data->'state'->'publishers') e
      WHERE r.tbl = 'panelState' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO demo_campaigns (tenant_id, id, data)
      SELECT r.tenant_id, e->>'id', (e || jsonb_build_object('tenantId', r.tenant_id))::json
      FROM copilot_rows r, jsonb_array_elements(r.data->'state'->'campaigns') e
      WHERE r.tbl = 'panelState' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
    INSERT INTO demo_invoices (tenant_id, id, data)
      SELECT r.tenant_id, e->>'id', (e || jsonb_build_object('tenantId', r.tenant_id))::json
      FROM copilot_rows r, jsonb_array_elements(r.data->'state'->'invoices') e
      WHERE r.tbl = 'panelState' AND NOT r.deleted AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = r.tenant_id) ON CONFLICT DO NOTHING;
  END IF;
END $$;
