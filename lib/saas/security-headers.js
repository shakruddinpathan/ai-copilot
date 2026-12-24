// Security headers. On Vercel the static pages (admin.html, …) get the same values from vercel.json; keep both in sync.
// The admin panel gets a CSP and may not be framed (clickjacking). The widget (/copilot/*, /copilot-widget.js)
// runs inside customers' sites, so it gets no frame protection.
export const ADMIN_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'", // the admin page and the widget preview use inline scripts
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:", // avatars and logos may be any https URL
  "connect-src 'self'",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const COMMON = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin" };
const ADMIN = { ...COMMON, "Content-Security-Policy": ADMIN_CSP, "X-Frame-Options": "DENY" };

export const isAdminPath = (p) => p === "/admin" || p === "/admin.html" || p.startsWith("/admin/") || p === "/admin-next" || p.startsWith("/admin-next/") || p === "/app/admin.html" || p.startsWith("/auth/");
export const securityHeaders = (pathname) => (isAdminPath(pathname) ? ADMIN : COMMON);
