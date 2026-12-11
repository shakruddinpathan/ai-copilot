// store.deleteTenant guards: never reachable from an HTTP route (source scan), and on the production database
// (PRODUCTION_DATABASE_URL) only with an explicit { confirmProduction: true }.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { newPg } from "./helpers/pg.js";
import { createPgStore } from "../lib/saas/pg-store.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROD = "postgres://app:secret@ep-prod-123.us-east-1.aws.neon.tech/neondb";
const savedProd = process.env.PRODUCTION_DATABASE_URL;
after(() => { if (savedProd === undefined) delete process.env.PRODUCTION_DATABASE_URL; else process.env.PRODUCTION_DATABASE_URL = savedProd; });

test("no HTTP code calls deleteTenant: only store.js defines it", () => {
  // Everything the server can run: server.js, the Vercel entry and every lib module
  const files = ["server.js", ...readdirSync(path.join(ROOT, "api")).map((f) => `api/${f}`),
    ...readdirSync(path.join(ROOT, "lib"), { recursive: true }).map((f) => `lib/${f}`)].filter((f) => f.endsWith(".js"));
  const users = files.filter((f) => f !== "lib/saas/store.js" && /deleteTenant/.test(readFileSync(path.join(ROOT, f), "utf8")));
  assert.deepEqual(users, []);
});

async function storeWithTenant(databaseUrl) {
  const store = await createPgStore(newPg(), { databaseUrl });
  const t = store.createTenant({ name: "Gone Co", slug: "gone-co" });
  await store.flush();
  return { store, id: t.id };
}

test("production database: refused without confirmProduction, runs with it", async () => {
  process.env.PRODUCTION_DATABASE_URL = PROD;
  // Same database through Neon's pooler endpoint and another user: still production
  const { store, id } = await storeWithTenant("postgres://other:pw@ep-prod-123-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require");
  assert.throws(() => store.deleteTenant(id), /Refusing to delete a company on the production database/);
  assert.throws(() => store.deleteTenant(id, { confirmProduction: "yes" }), /Refusing/); // only the boolean true counts
  assert.equal(store.tenantIds().length, 1);
  store.deleteTenant(id, { confirmProduction: true });
  assert.equal(store.tenantIds().length, 0);
});

test("dev database or injected test client: no confirm needed", async () => {
  process.env.PRODUCTION_DATABASE_URL = PROD;
  const dev = await storeWithTenant("postgres://app:secret@ep-dev-456.us-east-1.aws.neon.tech/dev");
  dev.store.deleteTenant(dev.id);
  assert.equal(dev.store.tenantIds().length, 0);
  const injected = await storeWithTenant(undefined);
  injected.store.deleteTenant(injected.id);
  assert.equal(injected.store.tenantIds().length, 0);
});
