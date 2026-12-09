// Production database guard: the server, npm run migrate and npm run seed refuse a DATABASE_URL that matches
// PRODUCTION_DATABASE_URL (unless ALLOW_PROD_MIGRATIONS=true), before connecting. URLs are never printed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dbKey, isProductionDb, assertNotProduction, DbGuardError } from "../lib/saas/db-guard.js";
import { createApp } from "../server.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROD = "postgres://owner:s3cret@ep-prod-123-pooler.ap-south-1.aws.neon.tech/neondb?sslmode=require";
const PROD_DIRECT = "postgresql://other:pw@ep-prod-123.ap-south-1.aws.neon.tech:5432/neondb";
const DEV = "postgres://owner:s3cret@ep-dev-456-pooler.ap-south-1.aws.neon.tech/neondb?sslmode=require";

test("same database = same host (pooler or not), port and db name; user and options ignored", () => {
  assert.equal(dbKey(PROD), "ep-prod-123.ap-south-1.aws.neon.tech:5432/neondb");
  assert.equal(dbKey("not a url"), null);
  const env = { PRODUCTION_DATABASE_URL: PROD };
  assert.ok(isProductionDb(PROD_DIRECT, env));
  assert.ok(!isProductionDb(DEV, env));
  assert.ok(!isProductionDb(PROD.replace("/neondb", "/otherdb"), env));
  assert.ok(!isProductionDb(PROD, {}), "no PRODUCTION_DATABASE_URL: nothing to compare");
});

test("refuses production unless ALLOW_PROD_MIGRATIONS=true; the message never contains the URL", () => {
  assert.throws(() => assertNotProduction(PROD_DIRECT, "run migrations", { PRODUCTION_DATABASE_URL: PROD }), (e) => e instanceof DbGuardError && /Refusing to run migrations/.test(e.message) && !e.message.includes("s3cret") && !e.message.includes("ep-prod"));
  assert.doesNotThrow(() => assertNotProduction(PROD, "run migrations", { PRODUCTION_DATABASE_URL: PROD, ALLOW_PROD_MIGRATIONS: "true" }));
  assert.throws(() => assertNotProduction(PROD, "run migrations", { PRODUCTION_DATABASE_URL: PROD, ALLOW_PROD_MIGRATIONS: "1" }), DbGuardError);
  assert.doesNotThrow(() => assertNotProduction(DEV, "run migrations", { PRODUCTION_DATABASE_URL: PROD }));
});

test("the server refuses to start (migrations + demo seed) on the production database, before connecting", async (t) => {
  t.after(() => { delete process.env.PRODUCTION_DATABASE_URL; });
  process.env.PRODUCTION_DATABASE_URL = PROD;
  await assert.rejects(createApp({ databaseUrl: PROD_DIRECT, dataDir: await mkdtemp(path.join(tmpdir(), "db-guard-")) }), /Refusing to run migrations or seed the demo data/);
});

test("npm run migrate / npm run seed exit 1 on the production database without connecting", async () => {
  const run = promisify(execFile);
  for (const script of ["scripts/migrate.js", "scripts/seed.js"]) {
    const err = await run(process.execPath, [script], { cwd: ROOT, env: { ...process.env, DATABASE_URL: PROD_DIRECT, PRODUCTION_DATABASE_URL: PROD, ALLOW_PROD_MIGRATIONS: "" }, timeout: 15_000 }).then(() => null, (e) => e);
    assert.ok(err, `${script} must fail`);
    assert.equal(err.code, 1, script);
    assert.match(err.stderr, /Refusing to/, script);
    assert.ok(!err.stderr.includes("s3cret"), script);
  }
});
