// npm run seed: insert the demo tenant and Demo Ad Panel data, only where the tables are empty
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectPg, createPgStore } from "../lib/saas/pg-store.js";
import { initSecrets } from "../lib/saas/secrets.js";
import { seedDemo } from "../lib/demo-seed.js";
import { assertNotProduction } from "../lib/saas/db-guard.js";

try { assertNotProduction(process.env.DATABASE_URL, "run migrations or seed the demo data"); } catch (e) { console.error(e.message); process.exit(1); }

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
initSecrets({ dataDir: process.env.DATA_DIR || path.join(ROOT, ".copilot", "data") });
const pool = await connectPg();
try {
  const store = await createPgStore(pool); // also applies pending migrations
  const { created, filled } = await seedDemo(store, { root: process.env.HOST_PROJECT_DIR || ROOT, outDir: ROOT, apiKey: process.env.DEMO_KEY || "pk_demo_local" });
  await store.flush();
  console.log(created ? `Created the demo tenant (admin login: ${process.env.DEMO_EMAIL || "demo@example.com"}).` : "Demo tenant already exists.");
  console.log(filled.length ? `Seeded: ${filled.join(", ")}.` : "Demo panel tables already have data; nothing inserted.");
} catch (e) {
  console.error("Seed failed:", e.message);
  process.exitCode = 1;
} finally { await pool.end(); }
