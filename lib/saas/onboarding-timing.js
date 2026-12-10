// Setup timing: first-time milestones per company (on the onboarding row) and the "minutes to live" reports.
// Admin/ops data only; never sent to the widget.

export const SETUP_MILESTONES = ["companyAt", "connectionAt", "sourceReadyAt", "actionApprovedAt", "identityAt", "playgroundAt", "liveAt"];
export const TARGET_MINUTES = 30;

// Records a milestone the first time only. `at` = a time already known from older data.
export function markMilestone(db, key, at) {
  const s = db.get("onboarding") || {};
  if (s.milestones?.[key]) return;
  // Companies that went live before milestones existed: "now" is not when it happened
  const backfilled = s.milestones?.backfilled || (!s.milestones && !!s.live?.at);
  if (backfilled && !at) return;
  db.upsert("onboarding", {}, { milestones: { ...s.milestones, ...(backfilled && { backfilled: true }), [key]: at || new Date().toISOString() } });
}

const minutes = (from, to) => Math.round(((Date.parse(to) - Date.parse(from)) / 60000) * 10) / 10;

export function timingFor(db) {
  const s = db.get("onboarding") || {};
  const startedAt = db.info().createdAt;
  // Setups from before milestones were recorded: the closest timestamps we already had
  const older = {
    sourceReadyAt: s.discovery?.at || db.all("mcpConnections").map((c) => c.lastSyncedAt).filter(Boolean).sort()[0],
    identityAt: s.permissions?.savedAt,
    playgroundAt: s.playgroundAt,
    liveAt: s.live?.at,
  };
  const milestones = [...SETUP_MILESTONES, "workingAt"].map((key) => {
    const recorded = s.milestones?.[key];
    const at = recorded || older[key] || null;
    return { key, at, minutes: at ? minutes(startedAt, at) : null, stepMinutes: null, estimated: !recorded && !!at };
  });
  // Time per step = time since the milestone reached just before it (admins can do steps in any order)
  let prev = startedAt;
  for (const m of milestones.filter((x) => x.at && x.key !== "workingAt").sort((a, b) => a.at.localeCompare(b.at))) {
    m.stepMinutes = minutes(prev, m.at);
    prev = m.at;
  }
  const total = (key) => milestones.find((m) => m.key === key).minutes;
  const stuck = Object.entries(s.failures || {}).map(([step, f]) => ({ step, failures: f.count, open: !!s.issues?.[step], lastAt: f.lastAt, lastMessage: f.lastMessage }));
  return { startedAt, milestones, minutesToLive: total("liveAt"), minutesToWorking: total("workingAt"), targetMinutes: TARGET_MINUTES, stuck };
}

// Golden and our own test companies (incl. the retired demo company) never count
export const isInternalTenant = (t) => !!t.internal;

const median = (list) => {
  if (!list.length) return null;
  const v = [...list].sort((a, b) => a - b), mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round(((v[mid - 1] + v[mid]) / 2) * 10) / 10;
};

export function timingReport(store, { since } = {}) {
  const companies = store.tenantIds()
    .map((id) => store.tenant(id))
    .filter((db) => !isInternalTenant(db.info()) && (!since || Date.parse(db.info().createdAt) >= Date.parse(since)))
    .map((db) => ({ id: db.tenantId, name: db.info().name, slug: db.info().slug, ...timingFor(db) }))
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const live = companies.map((c) => c.minutesToLive).filter((m) => m !== null);
  return { companies, total: companies.length, live: live.length, medianMinutesToLive: median(live), overTarget: live.filter((m) => m > TARGET_MINUTES).length };
}
