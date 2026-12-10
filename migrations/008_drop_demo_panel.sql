-- 008: the bundled demo Ad Panel host app is removed from the product (demos now use MCP servers or OpenAPI specs).
-- Its tables are dropped. The old "Demo Ad Panel" company is kept (nothing deleted) but taken offline:
-- marked internal (left out of reports) and its widget site keys revoked, so the widget no longer answers.

DROP TABLE IF EXISTS demo_users;
DROP TABLE IF EXISTS demo_advertisers;
DROP TABLE IF EXISTS demo_publishers;
DROP TABLE IF EXISTS demo_campaigns;
DROP TABLE IF EXISTS demo_invoices;

UPDATE api_keys
  SET data = (data::jsonb || jsonb_build_object('revokedAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))::json,
      updated_at = clock_timestamp()
  WHERE NOT deleted
    AND data->>'revokedAt' IS NULL
    AND tenant_id IN (SELECT id FROM tenants WHERE NOT deleted AND data->>'slug' = 'demo' AND data->>'demo' = 'true');

UPDATE tenants
  SET data = (data::jsonb || '{"internal": true}'::jsonb)::json,
      updated_at = clock_timestamp()
  WHERE NOT deleted AND data->>'slug' = 'demo' AND data->>'demo' = 'true';
