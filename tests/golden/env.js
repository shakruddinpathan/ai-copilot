// Golden suite environment: loads .env.golden before the app's own .env, forces safe settings (no demo seed,
// local mock MCP servers allowed), and refuses any database that is not a dedicated dev/golden Neon branch.

import { existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GOLDEN_ENV_FILE = join(ROOT, ".env.golden");
const PROVIDERS = ["groq", "ollama"];

export class GoldenEnvError extends Error {}

// → reason the URL is refused, or null when it is safe to use
export function checkGoldenDb(goldenUrl, appUrl) {
  if (!goldenUrl) return "GOLDEN_DATABASE_URL is missing (set it in .env.golden).";
  if (appUrl && goldenUrl.trim() === appUrl.trim()) return "GOLDEN_DATABASE_URL equals DATABASE_URL: golden runs never use the app's database.";
  let u;
  try { u = new URL(goldenUrl); } catch { return "GOLDEN_DATABASE_URL is not a valid URL."; }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return "GOLDEN_DATABASE_URL must be a postgres:// URL.";
  if (!/\.neon\.tech$/i.test(u.hostname)) return "GOLDEN_DATABASE_URL must point to a Neon branch (host *.neon.tech).";
  // A Neon URL does not carry the branch name: the host or the database name must say dev/golden
  const where = `${u.hostname} ${decodeURIComponent(u.pathname.slice(1))}`;
  if (!/dev|golden/i.test(where)) return "GOLDEN_DATABASE_URL must be a dev/golden branch: its host or database name must contain \"dev\" or \"golden\".";
  return null;
}

// Call before importing server.js. provider: optional --provider override. → { databaseUrl, provider }
export async function loadGoldenEnv({ provider } = {}) {
  if (!existsSync(GOLDEN_ENV_FILE)) throw new GoldenEnvError("Missing .env.golden (copy .env.golden.example and fill it in).");
  dotenv.config({ path: GOLDEN_ENV_FILE, quiet: true });
  if (provider) {
    if (!PROVIDERS.includes(provider)) throw new GoldenEnvError(`--provider must be one of: ${PROVIDERS.join(", ")}`);
    process.env.AI_PROVIDER = provider;
  }
  process.env.SEED_DEMO = "0";
  process.env.ALLOW_LOCAL_MCP = "true";
  // The app's .env (only to compare DATABASE_URL; values from .env.golden already set win)
  await import("../../lib/load-env.js");
  const reason = checkGoldenDb(process.env.GOLDEN_DATABASE_URL, process.env.DATABASE_URL);
  if (reason) throw new GoldenEnvError(reason);
  return { databaseUrl: process.env.GOLDEN_DATABASE_URL, provider: (process.env.AI_PROVIDER || "ollama").toLowerCase() };
}
