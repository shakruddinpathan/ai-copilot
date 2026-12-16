// Per-company knowledge limits that override the plan (e.g. a free pilot). The only way to set them: never an HTTP route.
// Usage: npm run tenant:limits -- <slug> [--sources N] [--chunks N] [--clear]   (no flags = show the limits in force)
import "../lib/load-env.js";
import { connectPg, createPgStore } from "../lib/saas/pg-store.js";
import { knowledgeLimits, planOf } from "../lib/saas/plans.js";

const argv = process.argv.slice(2);
const value = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] ?? "" : null);
const slug = argv[0] && !argv[0].startsWith("--") ? argv[0] : null;
if (!slug) { console.error("Usage: npm run tenant:limits -- <slug> [--sources N] [--chunks N] [--clear]"); process.exit(2); }
const num = (flag) => {
  const v = value(flag);
  if (v === null) return undefined;
  if (v === "plan") return null; // back to the plan's value
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) { console.error(`${flag} needs a whole number (or "plan")`); process.exit(2); }
  return n;
};
const change = Object.fromEntries(Object.entries({ knowledgeSources: num("--sources"), knowledgeChunks: num("--chunks") }).filter(([, v]) => v !== undefined));

const pool = await connectPg();
try {
  const store = await createPgStore(pool, { migrate: false, databaseUrl: process.env.DATABASE_URL });
  const t = store.findTenantBySlug(slug);
  if (!t) throw new Error(`No company with slug "${slug}".`);
  if (argv.includes("--clear")) store.setTenantLimits(t.id, null);
  else if (Object.keys(change).length) store.setTenantLimits(t.id, change);
  await store.flush();
  const now = store.tenant(t.id).info(), l = knowledgeLimits(now);
  console.log(`${now.name} (${slug}), plan ${planOf(now).label}: ${l.sources} sources, ${l.chunks} chunks${now.limits ? ` (override: ${JSON.stringify(now.limits)})` : " (plan values)"}`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
