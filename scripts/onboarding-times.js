// How long setup takes per company. Also the only way to mark a company internal (left out of the report).
// Usage: npm run onboarding:times -- [--since 2026-01-01] [--json] [--set-internal <slug>] [--unset-internal <slug>]
import "../lib/load-env.js";
import { connectPg, createPgStore } from "../lib/saas/pg-store.js";
import { timingReport } from "../lib/saas/onboarding-timing.js";

const argv = process.argv.slice(2);
const value = (f) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] || "" : null);
const since = value("--since");
if (since !== null && Number.isNaN(Date.parse(since))) { console.error("--since needs a date, e.g. --since 2026-01-01"); process.exit(2); }

const pool = await connectPg();
try {
  const store = await createPgStore(pool, { migrate: false, databaseUrl: process.env.DATABASE_URL });
  const mark = value("--set-internal"), unmark = value("--unset-internal");
  if (mark !== null || unmark !== null) {
    const slug = mark ?? unmark;
    const t = store.findTenantBySlug(slug);
    if (!t) throw new Error(`No company with slug "${slug}".`);
    store.setTenantInternal(t.id, mark !== null);
    await store.flush();
    console.log(`${t.name} (${slug}): internal = ${mark !== null}`);
  } else {
    const r = timingReport(store, { since });
    if (argv.includes("--json")) console.log(JSON.stringify(r, null, 2));
    else {
      const min = (m) => (m === null ? "—" : `${m} min`);
      for (const c of r.companies) {
        const slowest = c.milestones.filter((m) => m.stepMinutes !== null).sort((a, b) => b.stepMinutes - a.stepMinutes)[0];
        console.log(`${c.name} (${c.slug}), signed up ${c.startedAt.slice(0, 10)}`);
        console.log(`  live: ${min(c.minutesToLive)} · working: ${min(c.minutesToWorking)}${slowest ? ` · slowest: ${slowest.key.replace(/At$/, "")} ${min(slowest.stepMinutes)}` : ""}`);
        if (c.stuck.length) console.log(`  stuck: ${c.stuck.map((x) => `${x.step} failed ${x.failures}x${x.open ? " (still failing)" : ""}`).join(", ")}`);
      }
      console.log(`\n${r.total} companies · ${r.live} live · median to live ${min(r.medianMinutesToLive)} · ${r.overTarget} over 30 min`);
    }
  }
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await pool.end?.();
}
