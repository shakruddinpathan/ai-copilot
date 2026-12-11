// npm run mcp:crawl -- <connectionId> [--save] [--no-model] [--budget 45]: classify an MCP server and crawl its
// discovery tools against the real connection, printing every step (tool, masked arguments, result shape, short
// summary) and the tools found. Nothing is saved unless --save (then a full sync runs, as Re-run discovery does).
import "../lib/load-env.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectPg, createPgStore } from "../lib/saas/pg-store.js";
import { initSecrets } from "../lib/saas/secrets.js";
import { initMcpSecrets } from "../lib/mcp/secrets.js";
import { createMcpService } from "../lib/mcp/service.js";
import { publicConnection, rediscover } from "../lib/saas/mcp.js";
import { defaultModel } from "../lib/copilot/agent.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const id = argv.find((a) => !a.startsWith("--") && argv[argv.indexOf(a) - 1] !== "--budget");
const flag = (f) => argv.includes(f);
const budgetS = Number(argv[argv.indexOf("--budget") + 1]) || 45;
if (!id) { console.error("Usage: npm run mcp:crawl -- <connectionId> [--save] [--no-model] [--budget <seconds>]"); process.exit(2); }

const short = (v, n = 120) => { const s = typeof v === "string" ? v : JSON.stringify(v); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const printStep = (st, i) => console.log(st.note ? `  ${String(i + 1).padStart(3)}. · ${st.note}` : `  ${String(i + 1).padStart(3)}. ${st.tool} ${short(st.args)}${st.guessed?.length ? ` [GUESSED: ${st.guessed.join(", ")}]` : ""}\n       → [${st.shape || "?"}] ${st.result} (${st.ms} ms)`);

const dataDir = process.env.DATA_DIR || path.join(ROOT, ".copilot", "data");
initSecrets({ dataDir });
initMcpSecrets({ dataDir });
const pool = await connectPg();
try {
  const store = await createPgStore(pool, { databaseUrl: process.env.DATABASE_URL });
  const tenantId = store.tenantIds().find((t) => store.tenant(t).get("mcpConnections", { id }));
  if (!tenantId) throw new Error(`No MCP connection with id ${id}.`);
  const db = store.tenant(tenantId), row = db.get("mcpConnections", { id });
  const pub = publicConnection(db, row);
  console.log(`MCP server: ${row.name} (${pub.serverUrl}) · auth ${row.authType} · saved style ${row.style || "flat"}${row.classification?.source === "admin" ? " (set by admin)" : ""}`);
  const model = flag("--no-model") ? null : defaultModel;

  if (flag("--save")) {
    const r = await rediscover(db, id, { model });
    await store.flush();
    console.log(`\nSaved. Style: ${r.style} · status ${r.status}${r.lastError ? ` · ${r.lastError}` : ""}`);
    (r.crawl?.steps || []).forEach(printStep);
    console.log(`\nTools offered for approval (${r.tools.length}):`);
    for (const t of r.tools) console.log(`  - ${[t.product, t.group].filter(Boolean).join(" › ") || "(server)"} › ${t.name}${t.origin === "discovered" ? "" : " [server tool]"}`);
    console.log(`Internal meta-tools: ${r.metaTools.map((m) => `${m.name} (${m.role})`).join(", ") || "none"}`);
  } else {
    let n = 0;
    console.log("\nCrawl steps:");
    const { tools, classification: cls, crawled } = await createMcpService(db, { model }).inspectDiscovery(id, { onStep: (st) => printStep(st, n++), budgetMs: budgetS * 1000 });
    console.log(`\ntools/list: ${tools.length} tools · style ${cls.style} (${cls.source}${cls.unsure?.length ? `; unsure: ${cls.unsure.join("; ")}` : ""})`);
    const roles = Object.entries(cls.roles || {});
    console.log(`Roles: ${roles.length ? roles.map(([k, v]) => `${k}=${v}`).join(", ") : "none"}`);
    if (!crawled) console.log("Flat server: nothing to crawl. Every tool is a capability.");
    else {
      console.log(`Crawl: ${crawled.partial ? "partial (hit a limit)" : "done"} · ${crawled.calls} calls · ${crawled.tools.length} tools discovered`);
      const groups = new Map();
      for (const t of crawled.tools) { const k = [t.product, t.group].filter(Boolean).join(" › ") || "(no product)"; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(t); }
      for (const [k, list] of groups) {
        console.log(`  ${k}`);
        for (const t of list) console.log(`    - ${t.name}(${Object.keys(t.inputSchema?.properties || {}).join(", ")}) via ${t.via.tool}${Object.keys(t.via.extra || {}).length ? ` + ${short(Object.keys(t.via.extra))}` : ""}`);
      }
    }
    console.log("\nNothing was saved. Run again with --save to sync these tools.");
  }
} catch (e) {
  console.error("mcp:crawl failed:", e.message);
  process.exitCode = 1;
} finally { await pool.end(); }
