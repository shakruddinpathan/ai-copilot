// SQL migrations runner: applies migrations/*.sql in name order, each once, recorded in schema_migrations.
// Safe to call on every cold start: an advisory lock makes concurrent serverless instances wait for each other.
// A migration whose first line is "-- migrate: manual" (e.g. one that breaks rollback to the previous release) is
// skipped at app startup and applied only by `npm run migrate` (includeManual), on purpose, when the release says so.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const LOCK_ID = 7_241_993; // any constant; identifies this app's migration lock

// Works with a pg Pool (takes one connection for the transaction) or PGlite (single connection)
export const MANUAL_MARK = /^--\s*migrate:\s*manual\b/i;
export async function runMigrations(client, { dir = MIGRATIONS_DIR, log = () => {}, includeManual = false } = {}) {
  const conn = typeof client.connect === "function" && typeof client.totalCount === "number" ? await client.connect() : client;
  const exec = (sql) => (conn.exec ? conn.exec(sql) : conn.query(sql));
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied = [];
  try {
    await conn.query("BEGIN");
    await conn.query(`SELECT pg_advisory_xact_lock(${LOCK_ID})`);
    await conn.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await conn.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await readFile(path.join(dir, f), "utf8");
      if (!includeManual && MANUAL_MARK.test(sql)) { log(`Skipped ${f} (manual: run npm run migrate)`); continue; }
      await exec(sql);
      await conn.query("INSERT INTO schema_migrations (name) VALUES ($1)", [f]);
      applied.push(f);
      log(`Applied ${f}`);
    }
    await conn.query("COMMIT");
  } catch (e) {
    await conn.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    if (conn !== client) conn.release();
  }
  return applied;
}
