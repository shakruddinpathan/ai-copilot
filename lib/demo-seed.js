// Demo data: the "demo" tenant (admin login + widget site key) and the Demo Ad Panel's rows.
// Idempotent: the tenant is created only if missing, and each panel table is filled only while it is empty.
import { signupTenant } from "./saas/admin-api.js";
import { ensureManifest } from "./copilot/discovery.js";
import { hasIdentitySecret, rotateIdentitySecret } from "./saas/widget.js";
import { encrypt } from "./saas/secrets.js";

export const DEMO_PANEL = {
  // The panel's own users (its sign-in is a bearer token per user)
  panelUsers: [
    { id: 1, name: "Asha", role: "admin", token: "admin-token" },
    { id: 2, name: "Farhan", role: "finance", token: "finance-token" },
    { id: 3, name: "Meera", role: "manager", token: "manager-token" },
    { id: 4, name: "Vik", role: "viewer", token: "viewer-token" },
  ],
  advertisers: [
    { id: 1, name: "Acme Shoes", email: "ads@acme.in", createdAt: "2026-10-01T10:00:00Z" },
    { id: 2, name: "Nykaa", email: "ads@nykaa.com", createdAt: "2026-10-05T10:00:00Z" },
  ],
  publishers: [
    { id: 1, name: "TechBlog India", email: "team@techblog.in", website: "techblog.in", status: "approved", createdAt: "2026-10-02T10:00:00Z" },
    { id: 2, name: "ABC Media", email: "hi@abc.media", website: "abc.media", status: "pending", createdAt: "2026-11-02T10:00:00Z" },
  ],
  campaigns: [
    { id: 1, name: "Winter Sale", advertiserId: 1, publisherIds: [1], payout: 50, status: "active", createdAt: "2026-11-01T10:00:00Z" },
    { id: 2, name: "Summer Sale", advertiserId: 2, publisherIds: [], payout: 40, status: "paused", createdAt: "2026-06-01T10:00:00Z" },
  ],
  invoices: [
    { id: 1, number: "INV-1021", advertiserId: 1, amount: 12000, month: "2026-09", status: "paid", paidAt: "2026-10-03T10:00:00Z", createdAt: "2026-10-01T10:00:00Z" },
    { id: 2, number: "INV-1022", advertiserId: 2, amount: 8000, month: "2026-10", status: "unpaid", paidAt: null, createdAt: "2026-11-01T10:00:00Z" },
    { id: 3, number: "INV-1023", advertiserId: 1, amount: 15000, month: "2026-10", status: "unpaid", paidAt: null, createdAt: "2026-11-02T10:00:00Z" },
    { id: 4, number: "INV-1024", advertiserId: 2, amount: 9500, month: "2026-11", status: "unpaid", paidAt: null, createdAt: "2026-12-01T10:00:00Z" },
  ],
};

// root: the host project to discover the manifest from; outDir: where the manifest cache file goes
export async function seedDemo(store, { root, outDir = root, apiKey, log = () => {} }) {
  let t = store.findTenantBySlug("demo");
  const created = !t;
  if (!t) t = signupTenant(store, { company: "Demo Ad Panel", name: "Demo Admin", email: process.env.DEMO_EMAIL || "demo@example.com", password: process.env.DEMO_PASSWORD || "demo-password" }, { demo: true, apiKey, slug: "demo" }).tenant;
  const db = store.tenant(t.id);
  // The demo panel's backend signs copilot identities with this company's widget secret (GET /demo-identity)
  if (!hasIdentitySecret(db)) rotateIdentitySecret(db);
  // Service credentials (as a company sets in onboarding): used when no end-user credentials come with a request,
  // e.g. the test page or anonymous lookups. The copilot still checks the end user's own role first.
  if (!db.get("onboarding")?.connection) db.upsert("onboarding", {}, { connection: { baseUrl: "", specUrl: "", specText: "", specName: "", endpointsText: "", authType: "bearer", credentials: { token: encrypt(DEMO_PANEL.panelUsers[0].token) } } });
  const { manifest } = await ensureManifest({ root, outDir, log });
  if (JSON.stringify(db.get("manifests")?.manifest) !== JSON.stringify(manifest)) db.upsert("manifests", {}, { manifest });
  // AI Actions: the demo shows the copilot creating and changing records, so its actions start on (writes still confirm)
  if (!db.all("aiActionSettings").length) {
    const at = new Date().toISOString();
    db.insertMany("aiActionSettings", Object.entries(manifest.entities || {}).flatMap(([key, e]) => Object.entries(e.actions || {})
      .filter(([, a]) => a.kind !== "list" && a.kind !== "read").map(([name]) => ({ capabilityId: `openapi:${key}.${name}`, enabled: true, requiresConfirmation: true, allowedRoles: [], updatedAt: at, updatedByEmail: "demo seed" }))));
  }
  const filled = [];
  for (const [table, rows] of Object.entries(DEMO_PANEL)) {
    if (db.all(table).length) continue;
    db.insertMany(table, structuredClone(rows));
    filled.push(`${table} (${rows.length})`);
  }
  return { tenant: t, created, filled };
}
