// Widget appearance (brand color, logo, position, launcher icon, page rules) and identity verification.
// Identity verification: the company's backend signs the logged-in user with the tenant's secret,
//   userHash = HMAC-SHA256(secret, `${userId}|${email}|${role}`)   (hex; empty string for a missing part)
// and the widget sends { id, email, role, name, hash }. A valid hash makes the visitor a verified user whose
// permissions come from the role map. No identity (or enforcement on, without one) = anonymous: knowledge only.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { encrypt, decrypt } from "./secrets.js";

export const LAUNCHER_ICONS = ["chat", "spark", "help", "message"];
export const WIDGET_DEFAULTS = { position: "right", launcherIcon: "chat", launcherImageUrl: "", logoUrl: "", showOn: "all", pagePatterns: [], identityEnforced: false, identityDefaultRole: "", debugMode: "off" };
// Raw tool calls in the widget: off (end users only see friendly messages), url (only on pages opened with ?debug=1), on (always)
export const DEBUG_MODES = ["off", "url", "on"];
export class WidgetError extends Error { constructor(message, status = 422) { super(message); this.status = status; } }
const bad = (m, s) => { throw new WidgetError(m, s); };
const MAX_IMG = 200 * 1024;

function image(v, label) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(s)) { if (s.length > MAX_IMG * 1.37) bad(`${label} is too large (max 200 KB).`); return s; }
  try { const u = new URL(s); if (/^https?:$/.test(u.protocol) && s.length <= 2000) return u.toString(); } catch {}
  bad(`${label} must be an image URL (https://…) or an uploaded PNG, JPG, GIF or WebP.`);
}
// "/pricing", "/docs/*", "*/checkout" (path only, * = anything)
function pattern(p) {
  let s = String(p).trim();
  if (!s) return null;
  try { if (/^https?:\/\//i.test(s)) s = new URL(s).pathname; } catch {}
  if (!s.startsWith("/") && !s.startsWith("*")) s = "/" + s;
  if (s.length > 200 || /\s/.test(s)) bad(`"${s}" isn't a valid page path.`);
  return s;
}
export function matchPage(pathname, patterns) {
  return patterns.some((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}/?$`).test(pathname));
}
export const widgetVisible = (pathname, { showOn = "all", pagePatterns = [] } = {}) =>
  showOn === "all" || (showOn === "only" ? matchPage(pathname, pagePatterns) : !matchPage(pathname, pagePatterns));

// Validate only keys present; roles = the tenant's known role names (for identityDefaultRole)
export function validateWidgetSettings(body = {}, roles = []) {
  const p = {};
  if (body.position !== undefined) { if (!["right", "left"].includes(body.position)) bad("Position must be bottom-right or bottom-left."); p.position = body.position; }
  if (body.launcherIcon !== undefined) { if (![...LAUNCHER_ICONS, "custom"].includes(body.launcherIcon)) bad("Unknown launcher icon."); p.launcherIcon = body.launcherIcon; }
  if (body.launcherImageUrl !== undefined) p.launcherImageUrl = image(body.launcherImageUrl, "Launcher image");
  if (body.logoUrl !== undefined) p.logoUrl = image(body.logoUrl, "Logo");
  if ((p.launcherIcon ?? body.launcherIcon) === "custom" && body.launcherImageUrl !== undefined && !p.launcherImageUrl) bad("Upload a launcher image or pick one of the icons.");
  if (body.debugMode !== undefined) { if (!DEBUG_MODES.includes(body.debugMode)) bad("Debug mode must be off, url or on."); p.debugMode = body.debugMode; }
  if (body.showOn !== undefined) { if (!["all", "only", "except"].includes(body.showOn)) bad("Show the widget on all pages, only some pages, or all except some pages."); p.showOn = body.showOn; }
  if (body.pagePatterns !== undefined) {
    const list = Array.isArray(body.pagePatterns) ? body.pagePatterns : String(body.pagePatterns).split(/[\n,]+/);
    p.pagePatterns = [...new Set(list.map(pattern).filter(Boolean))];
    if (p.pagePatterns.length > 50) bad("Add at most 50 page rules.");
  }
  if (p.showOn && p.showOn !== "all" && body.pagePatterns !== undefined && !p.pagePatterns.length) bad("Add at least one page path, like /pricing or /docs/*.");
  if (body.identityEnforced !== undefined) p.identityEnforced = body.identityEnforced === true || body.identityEnforced === "true";
  if (body.identityDefaultRole !== undefined) {
    p.identityDefaultRole = String(body.identityDefaultRole || "").trim().slice(0, 80);
    if (p.identityDefaultRole && !roles.includes(p.identityDefaultRole)) bad(`Unknown role "${p.identityDefaultRole}".`);
  }
  return p;
}

// ---- Identity secret (stored encrypted in the tenant's settings row, never returned by GET /settings) ----
export const hasIdentitySecret = (db) => !!db.get("settings")?.identitySecret;
export const identitySecret = (db) => { const v = db.get("settings")?.identitySecret; return v ? decrypt(v) : null; };
export function rotateIdentitySecret(db) {
  const secret = `ivs_${randomBytes(32).toString("base64url")}`;
  db.upsert("settings", {}, { identitySecret: encrypt(secret), identitySecretAt: new Date().toISOString() });
  return secret;
}

export const identityPayload = ({ id, email, role } = {}) => `${id ?? ""}|${email ?? ""}|${role ?? ""}`;
export const signIdentity = (secret, user) => createHmac("sha256", secret).update(identityPayload(user)).digest("hex");

// X-Copilot-Identity: base64(url)-encoded JSON { id, email, role, name, hash }
export function parseIdentity(header) {
  if (!header) return null;
  const raw = String(header);
  if (raw.length > 4096) bad("Identity is too large.", 400);
  let j;
  try { j = JSON.parse(Buffer.from(raw, "base64").toString("utf8")); } catch { bad("Identity header is not valid.", 400); }
  if (!j || typeof j !== "object") bad("Identity header is not valid.", 400);
  const str = (v, max) => (v === undefined || v === null ? "" : String(v).trim().slice(0, max));
  const out = { id: str(j.id, 200), email: str(j.email, 200).toLowerCase(), role: str(j.role, 80), name: str(j.name, 120), hash: str(j.hash, 128) };
  if (!out.id) bad("Identity needs a user id.", 400);
  return out;
}

// A claimed identity must carry a valid hash; anything else is rejected (never silently downgraded)
export function verifyIdentity(db, ident, roles = {}) {
  const secret = identitySecret(db);
  if (!secret) bad("Identity verification isn't set up for this site.", 401);
  const expect = Buffer.from(signIdentity(secret, ident), "hex");
  const got = Buffer.from(/^[0-9a-f]{64}$/i.test(ident.hash) ? ident.hash : "", "hex");
  if (got.length !== expect.length || !timingSafeEqual(got, expect)) bad("We couldn't verify who you are. Please sign in again.", 401);
  const role = ident.role || db.get("settings")?.identityDefaultRole || "";
  return { id: ident.id, name: ident.name || ident.email || `User ${ident.id}`, email: ident.email || null, role: role || undefined, permissions: [...(roles[role] || [])], authenticated: true, verified: true };
}

export const ANONYMOUS = Object.freeze({ id: "anonymous", name: "Visitor", permissions: [], authenticated: false, anonymous: true });
