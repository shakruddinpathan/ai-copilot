// One-off: copy the local file database (.copilot/data/db.json) into Postgres.
// Usage: DATABASE_URL=postgres://… node scripts/migrate-to-postgres.js [path/to/db.json]
// Stored credentials stay encrypted: set COPILOT_ENCRYPTION_KEY on Vercel to the contents of
// .copilot/data/master.key, or they cannot be decrypted there.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPgStore, connectPg } from "../lib/saas/pg-store.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const file = process.argv[2] || path.join(HERE, "..", ".copilot", "data", "db.json");
if (!process.env.DATABASE_URL) { console.error("Set DATABASE_URL first."); process.exit(1); }

const snapshot = JSON.parse(readFileSync(file, "utf8"));
const pool = await connectPg();
const store = await createPgStore(pool);
if (store.tenantIds().length && !process.argv.includes("--force")) {
  console.error(`The database already has ${store.tenantIds().length} tenant(s). Re-run with --force to replace everything.`);
  process.exit(1);
}
await store.importAll(snapshot);
console.log(Object.entries(snapshot).map(([t, rows]) => `${t}: ${rows.length}`).join("\n"));
console.log("Done.");
await pool.end();
