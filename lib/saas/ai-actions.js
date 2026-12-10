// AI Actions: one switchboard for everything the copilot can do (API actions and MCP tools), grouped by module.
// Per action: enabled, requires confirmation, allowed end-user roles. Defaults by risk: read = on, no confirmation;
// write = off, confirmation on; destructive / unknown = off, confirmation always on. Every change is audited.
// allowAnonymous (API read actions only, default off): visitors without a verified identity may use it.
import { capabilityList } from "./mcp-learning.js";
import { effectiveRisk } from "../mcp/catalog.js";
import { flagText } from "../mcp/untrusted.js";
import { ACTION_OPTIONS } from "./training.js";
import { markMilestone } from "./onboarding-timing.js";

export class AiActionError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (m, status = 422) => { throw new AiActionError(status, m); };
const ROLE = /^[\w .:@-]{1,60}$/;
const MAX_ROLES = 50;
const KIND_TRAINING = { create: "create", update: "update", delete: "delete", custom: "submit" };

export const defaultsFor = (risk) => (risk === "read" ? { enabled: true, requiresConfirmation: false } : { enabled: false, requiresConfirmation: true });
// Destructive, unclassified and flagged actions always ask the user first
export const confirmationLocked = (risk, suspicious) => effectiveRisk(risk) === "destructive" || !!suspicious;

// The saved state of one capability (API: aiActionSettings row or the defaults; MCP: its mcpTools row)
function stateOf(c, saved, tools) {
  if (c.source === "mcp") {
    const t = tools.get(c.toolId) || {};
    return { enabled: !!t.enabled, requiresConfirmation: t.requiresConfirmation !== false, allowedRoles: t.allowedRoles || [], updatedAt: t.settingsUpdatedAt || null, updatedBy: t.settingsUpdatedBy || null };
  }
  const s = saved.get(c.id);
  return { ...defaultsFor(c.risk), allowedRoles: [], allowAnonymous: false, updatedAt: null, updatedBy: null, ...(s && { enabled: s.enabled, requiresConfirmation: s.requiresConfirmation, allowedRoles: s.allowedRoles || [], allowAnonymous: s.allowAnonymous === true, updatedAt: s.updatedAt, updatedBy: s.updatedByEmail || null }) };
}

export const roleOptions = (manifest) => Object.keys(manifest?.auth?.roles || {}).slice(0, MAX_ROLES);

// Grouped by source and product: API actions by entity, MCP tools by server (· product · group when discovered)
function moduleOf(c, manifest, conns) {
  if (c.source === "mcp" && c.product) return [conns.get(c.connectionId)?.name || "MCP", c.product, c.group].filter(Boolean).join(" · ");
  if (c.source === "openapi" || c.matchedEntity) { const e = manifest.entities?.[c.entity]; return e?.plural ? title(e.plural) : title(e?.label || c.entity); }
  return conns.get(c.connectionId)?.name || "MCP";
}
const title = (s) => String(s || "").replace(/[_-]+/g, " ").replace(/^./, (x) => x.toUpperCase());

// Everything the screen needs. training: trainingFor(db) (its allowed-actions answer also limits what runs).
export function listActions(db, manifest, training = null) {
  const caps = capabilityList(db, manifest);
  const saved = new Map(db.all("aiActionSettings").map((s) => [s.capabilityId, s]));
  const tools = new Map(db.all("mcpTools").map((t) => [t.id, t]));
  const conns = new Map(db.all("mcpConnections").map((c) => [c.id, c]));
  const allowedKinds = training?.actions ? new Set(training.actions) : null;
  const actions = caps.map((c) => {
    const st = stateOf(c, saved, tools), locked = confirmationLocked(c.risk, c.suspicious);
    const t = c.source === "mcp" ? tools.get(c.toolId) : null;
    const trainingKind = KIND_TRAINING[c.kind];
    return {
      id: c.id, source: c.source, sourceRef: c.sourceRef, module: moduleOf(c, manifest, conns), label: c.label, description: c.description, kind: c.kind,
      risk: c.risk, ...st, requiresConfirmation: locked || st.requiresConfirmation, confirmationLocked: locked,
      suspicious: !!c.suspicious, warning: c.suspicious ? `Possible prompt injection: ${flagText(c.flags)}.` : null,
      reviewState: c.reviewState || null, duplicateOf: c.duplicateOf || null, preferred: c.preferred,
      blockedByTraining: !!(allowedKinds && trainingKind && !allowedKinds.has(trainingKind)),
      ...(t && { riskConflict: !!t.riskConflict, origin: t.origin || "server", product: t.product || null, group: t.group || null, check: t.check || null }),
    };
  });
  const modules = [...new Set(actions.map((a) => a.module))].sort((a, b) => a.localeCompare(b));
  return { roles: roleOptions(manifest), modules, actions, trainingActions: training?.actions ? ACTION_OPTIONS.filter((o) => training.actions.includes(o.id)).map((o) => o.label) : null };
}

function cleanRoles(v) {
  if (!Array.isArray(v)) bad("Allowed roles must be a list (empty = every role).");
  const out = [...new Set(v.map((r) => String(r ?? "").trim()).filter(Boolean))];
  if (out.length > MAX_ROLES) bad(`At most ${MAX_ROLES} roles.`);
  for (const r of out) if (!ROLE.test(r)) bad(`"${r.slice(0, 40)}" isn't a valid role name.`);
  return out;
}

// Apply one patch { enabled?, requiresConfirmation?, allowedRoles?, acknowledgeWarning? } to the given ids.
// actor: { adminId, email }. Every field that actually changes is written to the audit log (one row per action).
export function updateActions(db, manifest, ids, patch = {}, actor = {}, { via = "PATCH /ai-actions" } = {}) {
  if (!Array.isArray(ids) || !ids.length) bad("Choose at least one action.");
  if (ids.length > 1000) bad("Too many actions at once.");
  const want = {};
  if (patch.enabled !== undefined) { if (typeof patch.enabled !== "boolean") bad("enabled must be true or false."); want.enabled = patch.enabled; }
  if (patch.requiresConfirmation !== undefined) { if (typeof patch.requiresConfirmation !== "boolean") bad("requiresConfirmation must be true or false."); want.requiresConfirmation = patch.requiresConfirmation; }
  if (patch.allowedRoles !== undefined) want.allowedRoles = cleanRoles(patch.allowedRoles);
  if (patch.allowAnonymous !== undefined) { if (typeof patch.allowAnonymous !== "boolean") bad("allowAnonymous must be true or false."); want.allowAnonymous = patch.allowAnonymous; }
  if (!Object.keys(want).length) bad("Nothing to change.");

  const { actions } = listActions(db, manifest);
  const byId = new Map(actions.map((a) => [a.id, a]));
  const targets = [...new Set(ids.map(String))].map((id) => byId.get(id) || bad(`Unknown action ${id.slice(0, 120)}`, 404));
  // Validate everything first: a bulk change is all or nothing
  for (const a of targets) {
    if (want.requiresConfirmation === false && a.confirmationLocked) bad(`“${a.label}” is ${a.suspicious ? "flagged" : "destructive or unclassified"}: it always asks the user to confirm first.`);
    if (want.allowAnonymous === true && (a.source !== "openapi" || a.risk !== "read")) bad(`“${a.label}” can't be opened to anonymous visitors: only reading actions of your API can.`);
    if (want.enabled === true && a.suspicious && patch.acknowledgeWarning !== true) bad(`“${a.label}” looked like it contained instructions to the AI. Review it, then confirm you want to turn it on anyway.`);
  }
  const at = new Date().toISOString(), changed = [];
  for (const a of targets) {
    const diff = {};
    for (const [k, v] of Object.entries(want)) if (JSON.stringify(a[k]) !== JSON.stringify(v)) diff[k] = { from: a[k], to: v };
    if (!Object.keys(diff).length) continue;
    const next = Object.fromEntries(Object.entries(diff).map(([k, d]) => [k, d.to]));
    if (a.source === "mcp") {
      const toolId = capabilityToolId(db, a.id);
      db.update("mcpTools", { id: toolId }, { ...next, settingsUpdatedAt: at, settingsUpdatedBy: actor.email || null,
        ...(next.enabled === true && { reviewState: "approved", approvedAt: at, approvedHash: db.get("mcpTools", { id: toolId })?.schemaHash, changedFields: [] }) });
    } else {
      const base = { enabled: a.enabled, requiresConfirmation: a.requiresConfirmation, allowedRoles: a.allowedRoles, allowAnonymous: !!a.allowAnonymous };
      db.upsert("aiActionSettings", { capabilityId: a.id }, { ...base, ...next, updatedAt: at, updatedBy: actor.adminId || null, updatedByEmail: actor.email || null });
    }
    db.insert("auditLog", { time: at, kind: "ai-action", action: via, actor: actor.adminId || null, actorEmail: actor.email || null, target: a.id, targetLabel: a.label, source: a.source, status: "success", changes: diff });
    if (diff.enabled?.to === true && a.risk !== "read") markMilestone(db, "actionApprovedAt");
    changed.push({ id: a.id, label: a.label, changes: diff });
  }
  return { changed };
}
const capabilityToolId = (db, id) => {
  const [, connectionId, ...name] = id.split(":");
  return db.get("mcpTools", { connectionId, name: name.join(":") })?.id || bad("Tool not found", 404);
};

// Bulk actions: "enable-read" (flagged tools are skipped), "disable-destructive" (includes unknown risk) and
// "enable-safe-writes" (writes that aren't destructive, unclassified or flagged; they keep asking the user to confirm).
// module: only that group (the setup wizard's per-group button).
export function bulk(db, manifest, op, actor, { module } = {}) {
  const { actions: all } = listActions(db, manifest);
  const actions = module ? all.filter((a) => a.module === module) : all;
  if (module && !actions.length) bad("No actions in that group.", 404);
  let ids, patch;
  if (op === "enable-read") { ids = actions.filter((a) => a.risk === "read" && !a.suspicious && !a.enabled).map((a) => a.id); patch = { enabled: true }; }
  else if (op === "enable-safe-writes") { ids = actions.filter((a) => effectiveRisk(a.risk) === "write" && !a.suspicious && !a.confirmationLocked && !a.enabled).map((a) => a.id); patch = { enabled: true, requiresConfirmation: true }; }
  else if (op === "disable-destructive") { ids = actions.filter((a) => effectiveRisk(a.risk) === "destructive" && a.enabled).map((a) => a.id); patch = { enabled: false }; }
  else bad("Unknown bulk action.");
  if (!ids.length) return { changed: [] };
  return updateActions(db, manifest, ids, patch, actor, { via: `POST /ai-actions/bulk ${op}${module ? ` (${module})` : ""}` });
}

export const history = (db, limit = 100) => db.all("auditLog", { kind: "ai-action" }).sort((a, b) => String(b.time).localeCompare(String(a.time))).slice(0, limit)
  .map((r) => ({ time: r.time, actorEmail: r.actorEmail, target: r.target, label: r.targetLabel, source: r.source, via: r.action, changes: r.changes }));

// ---- Runtime: the manifest one end user's copilot may act with ----
// Disabled actions and actions limited to other roles are removed (the model never sees them); the rest carry
// confirm: true/false for the tools runtime. ignoreRoles: the admin's preview.
export const rolesOf = (user) => [user?.role, ...(Array.isArray(user?.roles) ? user.roles : [])].flat().filter((r) => r !== undefined && r !== null && r !== "").map((r) => String(typeof r === "object" ? r.name : r));
export function applyAiActions(manifest, db, user, { ignoreRoles = false } = {}) {
  const saved = new Map(db.all("aiActionSettings").map((s) => [s.capabilityId, s]));
  const roles = rolesOf(user);
  const m = structuredClone(manifest);
  for (const [key, e] of Object.entries(m.entities || {})) {
    for (const [name, a] of Object.entries(e.actions || {})) {
      const risk = { list: "read", read: "read", delete: "destructive" }[a.kind] || "write";
      const s = saved.get(`openapi:${key}.${name}`);
      const st = { ...defaultsFor(risk), allowedRoles: [], allowAnonymous: false, ...(s && { enabled: s.enabled, requiresConfirmation: s.requiresConfirmation, allowedRoles: s.allowedRoles || [], allowAnonymous: s.allowAnonymous === true }) };
      // No verified identity: only enabled read actions the admin opened to anonymous visitors
      if (!ignoreRoles && !user?.authenticated) {
        if (!st.enabled || risk !== "read" || !st.allowAnonymous) { delete e.actions[name]; continue; }
        a.anonymous = true; a.confirm = false;
        continue;
      }
      if (!st.enabled || (!ignoreRoles && st.allowedRoles.length && !roles.some((r) => st.allowedRoles.includes(r)))) { delete e.actions[name]; continue; }
      a.confirm = confirmationLocked(risk) || st.requiresConfirmation;
    }
    if (!Object.keys(e.actions).length) delete m.entities[key];
  }
  return m;
}
