// npm run migrate: create/upgrade all tables in DATABASE_URL (applies migrations/*.sql once each)
import "dotenv/config";
import { connectPg } from "../lib/saas/pg-store.js";
import { runMigrations } from "../lib/saas/migrations.js";
import { assertNotProduction } from "../lib/saas/db-guard.js";

try { assertNotProduction(process.env.DATABASE_URL, "run migrations"); } catch (e) { console.error(e.message); process.exit(1); }
const pool = await connectPg();
try {
  const applied = await runMigrations(pool, { log: console.log });
  console.log(applied.length ? `Done: ${applied.length} migration(s) applied.` : "Database is up to date.");
} catch (e) {
  console.error("Migration failed:", e.message);
  process.exitCode = 1;
} finally { await pool.end(); }
