// Migration 008: the bundled demo Ad Panel is gone. Its tables are dropped; the old "Demo Ad Panel" company stays
// (nothing deleted) but is taken offline: marked internal and its widget site keys revoked. Other companies untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { runMigrations, MIGRATIONS_DIR } from "../lib/saas/migrations.js";

test("008 drops the demo panel tables and takes the old demo company offline", async () => {
  const pg = new PGlite();
  // The database as it was before: migrations 001–007 and a seeded demo company next to a real one
  const before = await mkdtemp(path.join(tmpdir(), "mig-"));
  for (const f of (await readdir(MIGRATIONS_DIR)).filter((f) => f < "008")) await copyFile(path.join(MIGRATIONS_DIR, f), path.join(before, f));
  await runMigrations(pg, { dir: before });
  await pg.query(`INSERT INTO tenants (id, data) VALUES ('t-demo', '{"id":"t-demo","name":"Demo Ad Panel","slug":"demo","demo":true}'), ('t-acme', '{"id":"t-acme","name":"Acme","slug":"acme","demo":false}')`);
  await pg.query(`INSERT INTO api_keys (tenant_id, id, data) VALUES ('t-demo', 'k1', '{"name":"Widget","hash":"h1","revokedAt":null}'), ('t-demo', 'k0', '{"name":"Old","hash":"h0","revokedAt":"2026-01-01T00:00:00.000Z"}'), ('t-acme', 'k2', '{"name":"Widget","hash":"h2","revokedAt":null}')`);
  await pg.query(`INSERT INTO demo_invoices (tenant_id, id, data) VALUES ('t-demo', '1', '{"number":"INV-1021"}')`);

  const applied = await runMigrations(pg);
  assert.deepEqual(applied.filter((f) => f.startsWith("008")), ["008_drop_demo_panel.sql"]);

  const tables = (await pg.query("SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'demo_%'")).rows;
  assert.deepEqual(tables, [], "demo_users, demo_advertisers, demo_publishers, demo_campaigns, demo_invoices dropped");

  const tenant = async (id) => (await pg.query("SELECT data::jsonb AS d, deleted FROM tenants WHERE id = $1", [id])).rows[0];
  const demo = await tenant("t-demo"), acme = await tenant("t-acme");
  assert.equal(demo.deleted, false, "kept, not deleted");
  assert.equal(demo.d.internal, true);
  assert.equal(demo.d.name, "Demo Ad Panel");
  assert.equal(acme.d.internal, undefined, "other companies untouched");

  const key = async (id) => (await pg.query("SELECT data::jsonb AS d FROM api_keys WHERE id = $1", [id])).rows[0].d;
  assert.match((await key("k1")).revokedAt, /^\d{4}-\d\d-\d\dT/, "the demo widget key stops working");
  assert.equal((await key("k0")).revokedAt, "2026-01-01T00:00:00.000Z", "an already revoked key keeps its date");
  assert.equal((await key("k2")).revokedAt, null, "other companies' keys untouched");

  // Running again changes nothing
  assert.deepEqual(await runMigrations(pg), []);
});
