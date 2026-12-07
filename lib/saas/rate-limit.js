// In-memory fixed-window rate limiter. One instance per app; use a shared store (e.g. Redis) when
// running several instances.
export function createRateLimiter() {
  const hits = new Map();
  let lastSweep = Date.now();
  return function hit(bucket, { limit, windowMs }) {
    const now = Date.now();
    if (now - lastSweep > 60_000) { for (const [k, v] of hits) if (v.reset <= now) hits.delete(k); lastSweep = now; }
    let h = hits.get(bucket);
    if (!h || h.reset <= now) hits.set(bucket, (h = { count: 0, reset: now + windowMs }));
    h.count++;
    return { ok: h.count <= limit, retryAfter: Math.ceil((h.reset - now) / 1000) };
  };
}

const n = (v, d) => (Number(v) > 0 ? Number(v) : d);
export const DEFAULT_LIMITS = {
  widgetPerClient: { limit: n(process.env.RL_WIDGET_PER_MIN, 120), windowMs: 60_000 }, // per site key + IP
  chatPerClient: { limit: n(process.env.RL_CHAT_PER_MIN, 30), windowMs: 60_000 },      // per site key + IP
  widgetPerKey: { limit: n(process.env.RL_KEY_PER_MIN, 1200), windowMs: 60_000 },      // per site key, all clients
  adminPerIp: { limit: n(process.env.RL_ADMIN_PER_MIN, 300), windowMs: 60_000 },
  authPerIp: { limit: n(process.env.RL_AUTH_PER_15MIN, 20), windowMs: 15 * 60_000 },   // login + signup
  authPerEmail: { limit: n(process.env.RL_LOGIN_PER_EMAIL, 10), windowMs: 15 * 60_000 },
};

// Client IP; X-Forwarded-For is trusted only behind a known proxy (TRUST_PROXY=1)
export const clientIp = (req) =>
  (process.env.TRUST_PROXY === "1" && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "unknown";
