// Password reset for email/password admins: a random single-use token, valid 30 minutes.
// Only its SHA-256 is stored (table password_resets); the token itself only appears in the emailed link.
import { randomBytes } from "node:crypto";
import { sha256, hashPassword } from "./auth.js";
import { background } from "./background.js";

export const RESET_TTL_MINUTES = 30;
const isDev = () => process.env.NODE_ENV !== "production" && !process.env.VERCEL;

// Always resolves the same way whether or not the email exists, so callers can't probe for accounts
export async function requestReset({ sql, store, email, baseUrl, mailer }) {
  const admin = store.findAdminByEmail(email);
  if (!admin) return;
  const token = randomBytes(32).toString("base64url");
  // A new link replaces any older unused one
  await sql.query("UPDATE password_resets SET used_at = now() WHERE tenant_id = $1 AND admin_id = $2 AND used_at IS NULL", [admin.tenantId, admin.id]);
  await sql.query(`INSERT INTO password_resets (token_hash, tenant_id, admin_id, expires_at) VALUES ($1, $2, $3, now() + interval '${RESET_TTL_MINUTES} minutes')`, [sha256(token), admin.tenantId, admin.id]);
  // The token goes in the URL fragment: never sent to servers or in Referer headers
  const link = `${baseUrl}/admin/reset-password#token=${token}`;
  if (mailer) {
    const text = `Someone asked to reset the password for your Copilot admin account (${admin.email}).\n\nSet a new password here (the link works once, for ${RESET_TTL_MINUTES} minutes):\n${link}\n\nIf this wasn't you, ignore this email: your password won't change.`;
    background(mailer.send({ to: [admin.email], subject: "Reset your Copilot password", text }).catch((e) => console.error("[password-reset] email failed:", e.message)));
  } else if (isDev()) console.log(`[password-reset] No email service configured. Reset link for ${admin.email}: ${link}`);
  else console.warn("[password-reset] No email service configured (SMTP_URL); reset email not sent.");
}

// Consumes the token (atomically, so it works once even across instances) and sets the new password.
// Signs the admin out everywhere. Returns the admin, or null for an unknown/used/expired token.
export async function resetPassword({ sql, store, token, password }) {
  if (!token || typeof token !== "string" || token.length > 200) return null;
  const { rows } = await sql.query("UPDATE password_resets SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING tenant_id, admin_id", [sha256(token)]);
  if (!rows.length) return null;
  let db;
  try { db = store.tenant(rows[0].tenant_id); } catch { return null; }
  const [admin] = db.update("admins", { id: rows[0].admin_id }, { passwordHash: hashPassword(password) });
  if (!admin) return null;
  db.remove("adminSessions", { adminId: admin.id });
  return { db, admin };
}
