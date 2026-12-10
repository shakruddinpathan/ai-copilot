#!/usr/bin/env node
// Scan a host project and print its capability manifest: npm run discover -- --root ../my-saas [--print]
// (debug tool for code-scan discovery; writes .copilot/manifest.json in the current folder)
import path from "node:path";
import { ensureManifest } from "../lib/copilot/discovery.js";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const root = path.resolve(arg("--root") || process.env.HOST_PROJECT_DIR || process.cwd());
const { manifest, file, regenerated } = await ensureManifest({ root, outDir: process.cwd(), force: true, log: console.log });

for (const e of Object.values(manifest.entities)) {
  const acts = Object.entries(e.actions).map(([n, a]) => `${n}${a.permission ? `[${a.permission}]` : ""}`);
  console.log(`- ${e.name}: ${Object.keys(e.fields).length} fields; ${acts.join(", ")}`);
}
console.log(`auth: scheme=${manifest.auth.scheme} me=${manifest.auth.meEndpoint} roles=${Object.keys(manifest.auth.roles).join(",") || "-"}`);
if (process.argv.includes("--print")) console.log(JSON.stringify(manifest, null, 2));
if (!Object.keys(manifest.entities).length) { console.error("No entities discovered."); process.exit(1); }
console.log(regenerated ? `Saved ${file}` : `Unchanged ${file}`);
