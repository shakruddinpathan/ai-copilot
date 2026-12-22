// Fixed-window rate limits stored in Postgres (table rate_limits), so every serverless instance shares
// the same counters. One round trip per request: all of a request's buckets are counted in one upsert.
const WINDOW_END = "r.window_start + r.window_ms * interval '1 millisecond'";
const HIT_SQL = `
INSERT INTO rate_limits AS r (key, count, window_start, window_ms)
SELECT x->>'key', 1, now(), (x->>'ms')::int FROM json_array_elements($1::json) x
ON CONFLICT (key) DO UPDATE SET
  count = CASE WHEN ${WINDOW_END} <= now() THEN 1 ELSE r.count + 1 END,
  window_start = CASE WHEN ${WINDOW_END} <= now() THEN now() ELSE r.window_start END,
  window_ms = EXCLUDED.window_ms
RETURNING r.key, r.count, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (${WINDOW_END} - now()))))::int AS retry_after`;

// checks: [{ key, limit, windowMs }] → { ok, retryAfter, key } (the first bucket over its limit, if any)
export function createPgRateLimiter(client, { log = console.error } = {}) {
  return async function hit(checks) {
    const uniq = [...new Map(checks.map((c) => [c.key.slice(0, 300), c])).entries()].map(([key, c]) => ({ ...c, key }));
    if (!uniq.length) return { ok: true };
    try {
      const { rows } = await client.query(HIT_SQL, [JSON.stringify(uniq.map((c) => ({ key: c.key, ms: c.windowMs })))]);
      // Now and then, drop windows that ended over an hour ago
      if (Math.random() < 0.01) client.query(`DELETE FROM rate_limits r WHERE ${WINDOW_END} < now() - interval '1 hour'`).catch(() => {});
      const byKey = new Map(rows.map((r) => [r.key, r]));
      for (const c of uniq) {
        const r = byKey.get(c.key);
        if (r && Number(r.count) > c.limit) return { ok: false, retryAfter: Number(r.retry_after), key: c.key };
      }
      return { ok: true };
    } catch (e) {
      // Fail open: a database hiccup must not lock everyone out
      log("[rate-limit] check failed:", e.message);
      return { ok: true };
    }
  };
}

const n = (v, d) => (Number(v) > 0 ? Number(v) : d);
const MIN = 60_000;
export const DEFAULT_LIMITS = {
  widgetPerClient: { limit: n(process.env.RL_WIDGET_PER_MIN, 120), windowMs: MIN },            // any widget call, per site key + IP
  widgetPerKey: { limit: n(process.env.RL_KEY_PER_MIN, 1200), windowMs: MIN },                 // any widget call, per site key
  chatPerClient: { limit: n(process.env.RL_CHAT_PER_MIN, 20), windowMs: MIN },                 // chat messages, per visitor (site key + IP)
  chatPerKeyDay: { limit: n(process.env.RL_CHAT_PER_DAY, 200), windowMs: 24 * 60 * MIN },      // chat messages, per site key
  // Intent calls for anonymous visitors (kind + English search rewrite); past a limit chat searches the message only
  anonIntentPerVisitor: { limit: n(process.env.RL_ANON_INTENT_PER_HOUR, 30), windowMs: 60 * MIN },      // per company + IP
  anonIntentPerCompanyDay: { limit: n(process.env.RL_ANON_INTENT_PER_DAY, 500), windowMs: 24 * 60 * MIN }, // per company
  // Talk to a person from anonymous visitors (POST /copilot/handoff): each one emails the team, so it is capped
  anonHandoffPerVisitor: { limit: n(process.env.RL_ANON_HANDOFF_PER_HOUR, 3), windowMs: 60 * MIN },        // per company + IP
  anonHandoffPerCompanyDay: { limit: n(process.env.RL_ANON_HANDOFF_PER_DAY, 50), windowMs: 24 * 60 * MIN }, // per company
  // "Ask a test question" in the admin panel: each one costs model calls. Per company
  testQuestionPerHour: { limit: n(process.env.RL_TEST_QUESTIONS_PER_HOUR, 30), windowMs: 60 * MIN },
  testQuestionPerDay: { limit: n(process.env.RL_TEST_QUESTIONS_PER_DAY, 100), windowMs: 24 * 60 * MIN },
  adminPerIp: { limit: n(process.env.RL_ADMIN_PER_MIN, 300), windowMs: MIN },
  authPerIp: { limit: n(process.env.RL_AUTH_PER_15MIN, 5), windowMs: 15 * MIN },               // login / signup / password reset, each
  identityFailPerIp: { limit: n(process.env.RL_IDENTITY_FAIL_PER_15MIN, 20), windowMs: 15 * MIN }, // rejected end-user sign-in tokens, per IP
  authPerEmail: { limit: n(process.env.RL_AUTH_PER_EMAIL || process.env.RL_LOGIN_PER_EMAIL, 5), windowMs: 15 * MIN },
};

// Client IP. X-Forwarded-For is trusted on Vercel (its edge overwrites the header) or behind a known proxy (TRUST_PROXY=1).
export const clientIp = (req) =>
  ((process.env.TRUST_PROXY === "1" || process.env.VERCEL) && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket?.remoteAddress || "unknown";
