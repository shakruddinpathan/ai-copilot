// Cached MCP capabilities: tools in mcpTools (one row each), resources / resource templates / prompts on the
// connection row. New, changed or suspicious tools start disabled + confirm-first. Everything from the server is
// size-capped, and its text is scanned for instructions to the AI (untrusted.js). Risk + capability per tool.
import { createHash } from "node:crypto";
import { scanText, sanitizeSchema } from "./untrusted.js";

export const MAX_TOOLS = 2000; // big servers: more than this are skipped (and reported to the admin)
export const MAX_ITEMS = 500;
const MAX_SCHEMA = 64 * 1024;
const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");

// ---- Risk: annotations first, then the tool's name / description, else 'unknown' (treated as destructive) ----
const RISK_ORDER = { read: 0, write: 1, destructive: 2, unknown: 3 };
const DESTRUCTIVE_WORDS = new Set(["delete", "remove", "void", "bulk", "purge", "destroy", "drop", "erase", "wipe", "truncate"]);
const WRITE_WORDS = new Set(["create", "add", "insert", "new", "update", "edit", "set", "patch", "put", "modify", "change", "rename", "mark", "send", "post", "submit", "assign", "upload", "save", "archive", "cancel", "close", "approve", "reject", "publish", "invite", "move", "import", "enable", "disable", "start", "stop", "pay", "charge", "refund", "transfer", "apply", "issue", "reset", "sync", "write", "upsert", "merge", "duplicate", "copy", "restore", "schedule", "notify", "email"]);
const READ_WORDS = new Set(["list", "get", "search", "find", "fetch", "read", "query", "lookup", "show", "view", "describe", "count", "retrieve", "browse", "check", "return", "download", "export", "summarize", "preview", "validate", "lookup"]);
// "list_invoices", "getInvoice", "billing.write-off" → ["list", "invoices"], ["get", "invoice"], ["billing", "write", "off"]
export const nameWords = (s) => String(s || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const verbOf = (w) => w.replace(/(?<=[a-z]{3})(es|s)$/, "").replace(/^(creat|updat|delet|remov|retriev|sav|issu|clos|publish|archiv)$/, "$1e");

export function inferRisk(name, description = "") {
  const classify = (words) => {
    const joined = ` ${words.join(" ")} `;
    if (words.some((w) => DESTRUCTIVE_WORDS.has(w)) || joined.includes(" write off ")) return "destructive";
    if (words.some((w) => WRITE_WORDS.has(w))) return "write";
    if (words.some((w) => READ_WORDS.has(w))) return "read";
    return null;
  };
  // The name decides; the description's first words (its verb, e.g. "Deletes …") only when the name is unclear
  return classify(nameWords(name).map(verbOf)) || classify(nameWords(description).slice(0, 3).map(verbOf)) || "unknown";
}

// Server annotations are untrusted hints. readOnlyHint → read, destructiveHint → destructive, any other hint → write.
// A "read-only" tool whose name says it writes or deletes keeps the higher risk (riskConflict).
export function classifyRisk(name, description, a) {
  const hinted = a && typeof a === "object" && (typeof a.readOnlyHint === "boolean" || typeof a.destructiveHint === "boolean");
  const inferred = inferRisk(name, description);
  if (!hinted) return { level: inferred, source: inferred === "unknown" ? "none" : "inferred", conflict: false };
  const level = a.destructiveHint === true && a.readOnlyHint !== true ? "destructive" : a.readOnlyHint === true ? (a.destructiveHint === true ? "destructive" : "read") : a.destructiveHint === true ? "destructive" : "write";
  if (level === "read" && (inferred === "write" || inferred === "destructive")) return { level: inferred, source: "inferred", conflict: true };
  return { level, source: "annotations", conflict: false };
}
// Back-compat: annotations only
export const riskLevel = (a) => classifyRisk("", "", a).level;
export const effectiveRisk = (level) => (level === "unknown" ? "destructive" : level);
export const higherRisk = (a, b) => (RISK_ORDER[a] >= RISK_ORDER[b] ? a : b);

// ---- Capability: the same shape the analyzer uses for API actions (kind: list/read/create/update/delete/custom) ----
const VERB_KIND = {
  list: "list", search: "list", find: "list", query: "list", browse: "list",
  get: "read", fetch: "read", read: "read", show: "read", view: "read", describe: "read", lookup: "read", retrieve: "read",
  create: "create", add: "create", new: "create", insert: "create",
  update: "update", edit: "update", set: "update", patch: "update", modify: "update", change: "update", rename: "update",
  delete: "delete", remove: "delete", destroy: "delete", purge: "delete", erase: "delete",
};
const STOP = new Set(["a", "an", "the", "by", "for", "of", "to", "from", "in", "on", "all", "my", "one", "many", "multiple", "bulk", "tool", "off"]);
export const singular = (w) => (/ies$/.test(w) ? w.replace(/ies$/, "y") : /(ss|x|ch|sh)es$/.test(w) ? w.replace(/es$/, "") : /[^s]s$/.test(w) ? w.slice(0, -1) : w);
// A word's action kind ("deleting" → delete, "add" → create), or null
export const verbKind = (w) => VERB_KIND[verbOf(String(w).toLowerCase())] || null;
export function toolCapability(name) {
  const words = nameWords(name);
  const i = words.findIndex((w) => VERB_KIND[verbOf(w)]);
  const verb = i >= 0 ? verbOf(words[i]) : words[0] || "";
  const kind = i >= 0 ? VERB_KIND[verb] : "custom";
  const object = words.filter((w, j) => j !== (i >= 0 ? i : 0) && !STOP.has(w)).map(singular);
  return { kind, verb, words: object };
}

// ---- Tool sync ----
const stable = (v) => (Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
const hashOf = (v) => createHash("sha256").update(JSON.stringify(stable(v))).digest("hex");
function schema(v, fallback) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return fallback;
  return JSON.stringify(v).length > MAX_SCHEMA ? { type: "object", truncated: true } : v;
}
function annotations(a) {
  if (!a || typeof a !== "object") return null;
  const out = {};
  for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) if (typeof a[k] === "boolean") out[k] = a[k];
  if (typeof a.title === "string") out.title = a.title.slice(0, 200);
  return out;
}
const FIELDS = ["title", "description", "inputSchema", "outputSchema", "annotations"];

// What we store for one tool: third-party text cleaned + flagged, risk, capability. raw: the server's definition.
export function learnTool(name, raw, otherNames = []) {
  const opts = { otherNames };
  const title = scanText(raw.title || "", opts), desc = scanText(raw.description, opts);
  const input = sanitizeSchema(raw.inputSchema, opts), output = sanitizeSchema(raw.outputSchema, opts);
  const flags = [...new Set([...title.flags, ...desc.flags, ...input.flags, ...output.flags])];
  const risk = classifyRisk(name, desc.text, raw.annotations);
  const ann = raw.annotations ? { ...raw.annotations, ...(raw.annotations.title !== undefined && { title: title.text || null }) } : null;
  return {
    title: title.text || null, description: desc.text, inputSchema: input.schema, outputSchema: output.schema, annotations: ann,
    riskLevel: risk.level, riskSource: risk.source, riskConflict: risk.conflict, capability: toolCapability(name),
    suspicious: flags.length > 0, flags, originalDescription: flags.length ? raw.description : null,
    fieldHashes: Object.fromEntries(FIELDS.map((k) => [k, hashOf(raw[k] ?? null)])),
  };
}

// AI Actions defaults: a read tool is on without confirmation; anything else (or anything flagged) is off and confirms
const defaultState = (t) => (t.riskLevel === "read" && !t.suspicious ? { enabled: true, requiresConfirmation: false } : { enabled: false, requiresConfirmation: true });

// Sync the server's tools into mcpTools. New read tools start on; other new, changed and suspicious tools are off
// until the admin approves them. Each tool may carry resolution-layer fields: internal (a meta-tool: never offered
// to the admin or the model), role, origin ("server" | "discovered"), via (executor route), product, group.
// keep(row): rows missing from this list that stay (a partial crawl must not delete discovered tools).
// Returns counts plus the diff (names; changed tools with the fields that changed) for the admin; internal
// tools are not part of the diff.
const META_FIELDS = (t) => ({ internal: t.internal === true, role: t.role || null, origin: t.origin || "server", via: t.via || null, product: t.product || null, group: t.group || null });
export function syncTools(db, connectionId, tools, { keep = null } = {}) {
  const existing = new Map(db.all("mcpTools", { connectionId }).map((t) => [t.name, t]));
  const seen = new Map(), at = new Date().toISOString();
  let invalid = 0;
  for (const t of tools.slice(0, MAX_TOOLS)) {
    const name = typeof t?.name === "string" ? t.name.trim() : "";
    if (/^[A-Za-z0-9_.\-/]{1,128}$/.test(name) && !seen.has(name)) seen.set(name, t); else invalid++;
  }
  const names = [...seen.keys()];
  const diff = { added: [], changed: [], removed: [] };
  for (const [name, t] of seen) {
    const raw = {
      title: str(t.title || t.annotations?.title, 200) || null, description: str(t.description, 4000),
      inputSchema: schema(t.inputSchema, { type: "object" }), outputSchema: schema(t.outputSchema, null), annotations: annotations(t.annotations),
    };
    const schemaHash = hashOf({ name, ...raw });
    const learned = learnTool(name, raw, names.filter((n) => n !== name));
    const meta = META_FIELDS(t);
    const internalState = { enabled: false, requiresConfirmation: true, reviewState: "internal" };
    const prev = existing.get(name);
    if (!prev) {
      db.insert("mcpTools", { connectionId, name, ...learned, ...meta, ...(meta.internal ? internalState : { ...defaultState(learned), reviewState: "new" }), changedFields: [], schemaHash, updatedAt: at });
      if (!meta.internal) diff.added.push(name);
    } else if (prev.schemaHash !== schemaHash) {
      const fields = prev.fieldHashes ? FIELDS.filter((k) => prev.fieldHashes[k] !== learned.fieldHashes[k]) : FIELDS.filter((k) => hashOf(prev[k] ?? null) !== hashOf(raw[k] ?? null));
      db.update("mcpTools", { id: prev.id }, { ...learned, ...meta, schemaHash, previousHash: prev.schemaHash, ...(meta.internal ? internalState : { enabled: false, requiresConfirmation: defaultState(learned).requiresConfirmation, reviewState: "changed" }), changedFields: fields, updatedAt: at });
      if (!meta.internal) diff.changed.push({ name, fields });
    } else if (!prev.capability || !prev.fieldHashes || prev.suspicious !== learned.suspicious || prev.riskLevel !== learned.riskLevel || JSON.stringify(META_FIELDS(prev)) !== JSON.stringify(meta)) {
      // Same definition; derived data or its role changed: refresh (a newly flagged tool is switched off; a tool that
      // stopped being internal starts like a new one)
      const role = meta.internal ? internalState : prev.internal ? { ...defaultState(learned), reviewState: "new" } : learned.suspicious ? { enabled: false, requiresConfirmation: true } : {};
      db.update("mcpTools", { id: prev.id }, { ...learned, ...meta, ...role, updatedAt: at });
    }
  }
  for (const [name, t] of existing) {
    if (seen.has(name) || keep?.(t)) continue;
    db.remove("mcpTools", { id: t.id });
    if (!t.internal) diff.removed.push(name);
  }
  return { total: seen.size, added: diff.added.length, changed: diff.changed.length, removed: diff.removed.length, diff, skipped: invalid, capped: tools.length > MAX_TOOLS };
}

// ---- Resources (text only, for the knowledge base) ----
export const MAX_LEARN_RESOURCES = 50;
export const MAX_RESOURCE_TEXT = 20 * 1024;
export const isTextMime = (m) => !m || /^text\/|[/+](json|xml|yaml|x-yaml|markdown|csv|javascript)\b/i.test(m);
const capBytes = (s, n) => { const b = Buffer.from(s, "utf8"); return b.length <= n ? s : b.subarray(0, n).toString("utf8").replace(/�$/, ""); };
// [{ uri, title, text }] read from the server → cleaned documents with flags
export const cleanDocuments = (docs) => docs.slice(0, MAX_LEARN_RESOURCES).filter((d) => typeof d?.text === "string" && d.text.trim()).map((d) => {
  const r = scanText(capBytes(d.text, MAX_RESOURCE_TEXT)), t = scanText(str(d.title, 200));
  const flags = [...new Set([...r.flags, ...t.flags])];
  return { uri: String(d.uri).slice(0, 2048), title: t.text || "Resource", text: r.text, suspicious: flags.length > 0, flags };
});

export const cleanResources = (list) => list.slice(0, MAX_ITEMS).filter((r) => typeof r?.uri === "string").map((r) => ({ uri: r.uri.slice(0, 2048), name: str(r.name, 200), title: str(r.title, 200) || null, description: str(r.description, 1000), mimeType: str(r.mimeType, 100) || null }));
export const cleanTemplates = (list) => list.slice(0, MAX_ITEMS).filter((r) => typeof r?.uriTemplate === "string").map((r) => ({ uriTemplate: r.uriTemplate.slice(0, 2048), name: str(r.name, 200), title: str(r.title, 200) || null, description: str(r.description, 1000), mimeType: str(r.mimeType, 100) || null }));
// Prompts become suggested workflows; their text is untrusted too
export const cleanPrompts = (list) => list.slice(0, MAX_ITEMS).filter((p) => typeof p?.name === "string").map((p) => {
  const flags = new Set(), clean = (v, max) => { const r = scanText(str(v, max)); r.flags.forEach((f) => flags.add(f)); return r.text; };
  const out = {
    name: p.name.slice(0, 200), title: clean(p.title, 200) || null, description: clean(p.description, 1000),
    arguments: (Array.isArray(p.arguments) ? p.arguments : []).slice(0, 50).map((a) => ({ name: str(a?.name, 100), description: clean(a?.description, 500), required: a?.required === true })),
  };
  return { ...out, suspicious: flags.size > 0, flags: [...flags] };
});
