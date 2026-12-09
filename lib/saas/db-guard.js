// Production database guard: migrations and the demo seed refuse a database whose URL matches
// PRODUCTION_DATABASE_URL unless ALLOW_PROD_MIGRATIONS=true. Same database = same host (Neon's "-pooler" endpoint
// counts as the same), port and database name; user, password and query options are ignored. URLs are never printed.

export class DbGuardError extends Error { constructor(message) { super(message); this.status = 500; } }

// "host:port/db" for a postgres URL, or null when it can't be read
export function dbKey(url) {
  try {
    const u = new URL(String(url || "").trim());
    if (!/^postgres(ql)?:$/.test(u.protocol)) return null;
    const host = u.hostname.toLowerCase().replace(/-pooler(?=\.)/, "");
    return `${host}:${u.port || "5432"}/${decodeURIComponent(u.pathname.slice(1)) || "postgres"}`;
  } catch { return null; }
}

export function isProductionDb(url, env = process.env) {
  const prod = dbKey(env.PRODUCTION_DATABASE_URL), mine = dbKey(url);
  return !!prod && !!mine && prod === mine;
}

// what: "run migrations", "seed the demo data" … Throws unless the database is not production or the override is set.
export function assertNotProduction(url, what = "run migrations", env = process.env) {
  if (!isProductionDb(url, env) || env.ALLOW_PROD_MIGRATIONS === "true") return;
  throw new DbGuardError(`Refusing to ${what}: DATABASE_URL points to the production database (it matches PRODUCTION_DATABASE_URL). Use a dev database (Neon dev branch) locally, or set ALLOW_PROD_MIGRATIONS=true if you really mean to change production.`);
}
