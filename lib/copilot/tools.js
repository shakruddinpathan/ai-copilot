// The 7 generic tools the AI gets. Every call is permission-checked and validated here, on the server.
// Writes become a pending action that the user must confirm, unless the admin turned confirmation off for that
// action (AI Actions: action.confirm === false; never for deletes). Reads with action.confirm === true ask first.

import { can, deniedMessage, allowedCapabilities } from "./permissions.js";
import { sourceText, lastUserText, isGrounded, askMissing } from "./grounding.js";
import { findEntity, describe, resolveRecord, resolveFieldName, searchRecords, normalizeData, fillPath, errorText, norm, matchEnum } from "./records.js";

const ENTITY = { type: "string", description: "Entity name from the capabilities list, e.g. one of the listed entities" };
const RECORD = { type: "string", description: "The record in the user's own words: an id, number, name, or description like 'latest unpaid'. The server finds the exact record." };
const DATA = { type: "object", description: "Field values in the user's words, e.g. {\"status\": \"paid\"}. Relations may be given by name. For list fields use {\"add\": x} or {\"remove\": x}." };

// Time ranges in English and Hinglish ("today", "this month", "last 7 days", "is mahine", "aaj")
const TIME_PHRASE = /\b(?:today|tonight|yesterday|tomorrow|(?:this|last|next|past|previous|current|coming)\s+(?:day|week|weekend|month|quarter|year)|(?:in\s+)?(?:the\s+)?(?:last|past|next)\s+\d+\s+(?:days?|weeks?|months?|years?)|\d+\s+(?:days?|weeks?|months?|years?)\s+ago|aaj|kal|is\s+(?:hafte|mahine|saal))\b/i;
const TIME_WHOLE = new RegExp(`^(?:${TIME_PHRASE.source})$`, "i");
const TIME_START = new RegExp(`^(${TIME_PHRASE.source})\\s+(\\S.*)$`, "i");
const TIME_END = new RegExp(`^(.*\\S)\\s+(${TIME_PHRASE.source})$`, "i");
const titled = (w) => /^\p{Lu}/u.test(w || "");
// Split a time phrase off free text: only the whole text, or a separate phrase at the start or end, never a word inside.
// Returns the queries to try in order; `time` is set when a stripped query is among them.
// A Title-Cased phrase next to a Title-Cased word ("Aaj Tak", "Today Media") looks like a name: original first.
function splitTime(raw) {
  if (!raw) return { tries: [{ query: "" }] };
  if (TIME_WHOLE.test(raw)) return { tries: [{ query: "", time: raw }] };
  let m = raw.match(TIME_START), time, rest, nameLike;
  if (m) { [, time, rest] = m; nameLike = titled(time) && titled(rest); }
  else if ((m = raw.match(TIME_END))) { [, rest, time] = m; nameLike = titled(time) && titled(rest.split(/\s+/).pop()); }
  if (!time) return { tries: [{ query: raw }] };
  const stripped = { query: rest.trim(), time };
  return { tries: nameLike ? [{ query: raw }, stripped] : [stripped, { query: raw }] };
}

const fn = (name, description, properties, required) => ({ type: "function", function: { name, description, parameters: { type: "object", properties, required } } });
export const TOOL_DEFS = [
  fn("get_capabilities", "What this user can do: entities, fields, allowed actions. Use for 'what can you do?'.", { entity: { type: "string", description: "Optional entity to focus on" } }, []),
  fn("search_records", "Find or list records of an entity.", { entity: ENTITY, query: { type: "string", description: "Optional: only names or words that appear in the records, e.g. 'unpaid', 'latest', 'Acme'. Never time phrases (today, this month, last week)." }, filters: { type: "object", description: "Optional exact field filters. Filter by date only if the entity has a date field." }, limit: { type: "number" } }, ["entity"]),
  fn("get_record", "Get one record.", { entity: ENTITY, record: RECORD }, ["entity", "record"]),
  fn("create_record", "Create a record (the user will be asked to confirm).", { entity: ENTITY, data: DATA }, ["entity", "data"]),
  fn("update_record", "Change fields of one existing record (the user will be asked to confirm).", { entity: ENTITY, record: RECORD, data: DATA }, ["entity", "record", "data"]),
  fn("delete_record", "Delete one record (the user will be asked to confirm).", { entity: ENTITY, record: RECORD }, ["entity", "record"]),
  fn("run_action", "Run a custom action listed for an entity, e.g. mark_paid (the user will be asked to confirm).", { entity: ENTITY, action: { type: "string", description: "Custom action name" }, record: RECORD, data: { type: "object" } }, ["entity", "action"]),
];

const compact = (entity, r) => {
  const o = {};
  for (const [k, v] of Object.entries(r)) if (entity.fields[k] || k === entity.idField) o[k] = v;
  return o;
};
const fmt = (v) => (Array.isArray(v) ? `[${v.join(", ")}]` : v === null || v === undefined ? "empty" : typeof v === "string" ? `"${v}"` : String(v));

// Accept sloppy model output: JSON strings, fields at the top level instead of in `data`
function normalizeArgs(args) {
  let a = typeof args === "string" ? safeJson(args) || {} : { ...(args || {}) };
  if (typeof a.data === "string") a.data = safeJson(a.data) || {};
  const known = new Set(["entity", "record", "data", "action", "query", "filters", "limit", "sort", "id"]);
  const extra = Object.fromEntries(Object.entries(a).filter(([k]) => !known.has(k)));
  if (Object.keys(extra).length) a.data = { ...extra, ...(a.data || {}) };
  if (a.record === undefined && a.id !== undefined) a.record = a.id;
  return a;
}
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

export function capabilitiesFor(ctx, only) {
  const caps = allowedCapabilities(ctx.manifest, ctx.user);
  const out = [];
  for (const [key, e] of Object.entries(ctx.manifest.entities)) {
    if (only && e !== only) continue;
    const { allowed, denied } = caps[key];
    if (!allowed.length) continue;
    const fields = Object.entries(e.fields).filter(([, f]) => !f.readOnly).map(([k, f]) => `${k}${f.required ? "*" : ""}${f.enum ? `[${f.enum.join("|")}]` : f.ref ? `->${f.ref}${f.many ? "[]" : ""}` : ""}${f.note ? ` (${f.note})` : ""}`);
    const custom = allowed.filter((n) => e.actions[n].kind === "custom").map((n) => `${n}${e.actions[n].description ? ` (${e.actions[n].description})` : ""}`);
    out.push({ entity: key, ...(e.label && e.label !== key.replace(/_/g, " ") && { label: e.label }), allowed: allowed.filter((n) => e.actions[n].kind !== "custom"), custom_actions: custom, not_allowed: denied, fields: fields.join(", ") });
  }
  return out;
}

// Anonymous visitors never reach data or actions, whatever the model asks for
// Short, friendly progress line for the widget while a tool runs (never tool names or JSON)
const label = (manifest, name) => { const e = name && findEntity(manifest, name); return (e?.label || String(name || "record")).replace(/[_-]/g, " "); };
const plural = (manifest, name) => { const e = name && findEntity(manifest, name); return (e?.plural || "records").replace(/[_-]/g, " "); };
export function statusFor(name, args = {}, manifest = { entities: {} }) {
  const a = typeof args === "string" ? safeJson(args) || {} : args || {};
  if (name === "get_capabilities") return "Checking permissions…";
  if (name === "search_records") return `Looking up ${plural(manifest, a.entity)}…`;
  if (name === "get_record") return `Looking up ${label(manifest, a.entity)}…`;
  if (["create_record", "update_record", "delete_record", "run_action"].includes(name)) return "Checking permissions…";
  if (name === "execute") return { create: "Creating", update: "Updating", delete: "Deleting" }[a.action] ? `${{ create: "Creating", update: "Updating", delete: "Deleting" }[a.action]} ${label(manifest, a.entity)}…` : `Working on your ${label(manifest, a.entity)}…`;
  return "Working on it…";
}

// Visitors without a verified identity: lookups the admin opened to them, nothing else
export const ANON_TOOLS = new Set(["get_capabilities", "search_records", "get_record"]);
export const signInReply = (ctx) => `Please sign in to ${ctx?.tenant?.name || ctx?.manifest?.app?.name || "your account"} to do this.`;
export async function runTool(name, rawArgs, ctx) {
  if (!ctx.user?.authenticated && !ANON_TOOLS.has(name)) return { stop: true, denied: true, reply: signInReply(ctx) };
  const args = normalizeArgs(rawArgs);
  if (name === "get_capabilities") {
    const only = args.entity ? findEntity(ctx.manifest, args.entity) : null;
    return { data: { user: ctx.user.name, capabilities: capabilitiesFor(ctx, only) } };
  }
  const entity = findEntity(ctx.manifest, args.entity);
  // Not signed in and not one of the lookups opened to anonymous visitors: ask them to sign in
  if (!entity && !ctx.user?.authenticated) return { stop: true, denied: true, reply: signInReply(ctx) };
  if (!entity) return { data: { error: `Unknown entity "${args.entity}". Known: ${Object.keys(ctx.manifest.entities).join(", ")}` } };

  const gate = async (actionName) => {
    const action = entity.actions[actionName];
    if (!action) return { data: { error: `${entity.plural} cannot be ${actionName}d in this app. Available: ${Object.keys(entity.actions).join(", ")}` } };
    if (can(ctx.user, action, ctx.manifest)) {
      // A read the admin wants confirmed: ask first, run it after "yes" (ctx.readConfirmed)
      if (action.confirm === true && (action.kind === "list" || action.kind === "read") && !ctx.readConfirmed) {
        return { stop: true, pending: { kind: "tool", tool: name, args, entity: entity.name, actionName, destructive: false, summary: `Look up ${actionName === "list" ? entity.plural.replace(/[_-]/g, " ") : `a ${entity.label}`}${args.record ? ` (${args.record})` : ""}?` } };
      }
      return null;
    }
    const reply = deniedMessage(entity, actionName);
    await ctx.audit.log({ user: ctx.user.id, userName: ctx.user.name, entity: entity.name, action: actionName, record: args.record ?? null, status: "denied", permission: action.permission });
    return { stop: true, denied: true, reply };
  };
  const findOne = async () => {
    const r = await resolveRecord(entity, args.record, ctx);
    if (r.empty) return { stop: true, ask: true, reply: `Which ${entity.label}?${r.options?.length ? ` For example: ${r.options.slice(0, 5).map((x) => describe(entity, x)).join(", ")}.` : ""}` };
    if (r.error) { console.warn(`[copilot] could not load ${entity.plural}: ${r.error}`); return { stop: true, reply: `I couldn't load ${entity.plural.replace(/[_-]/g, " ")} right now. Please try again in a moment.` }; }
    if (r.notFound) return { stop: true, ask: true, reply: `I couldn't find a ${entity.label} matching "${args.record}". Which one do you mean?` };
    if (r.ambiguous) return { stop: true, ask: true, reply: `I found ${r.ambiguous.length} ${entity.plural} matching "${args.record}": ${r.ambiguous.slice(0, 5).map((x) => describe(entity, x)).join(", ")}. Which one?` };
    return { record: r.record };
  };

  if (name === "search_records") {
    const g = await gate("list"); if (g) return g;
    // Time phrases are not record words or exact values: drop them from the free text and from filter values
    // (no search filters by a time range), and say so in the reply
    // (only a whole value, or a separate phrase at the start/end of the text: "Aaj Tak" stays a name)
    const raw = String(args.query ?? "").trim();
    const { tries } = splitTime(raw);
    const filters = { ...(args.filters && typeof args.filters === "object" ? args.filters : {}) };
    let filterTime;
    for (const [k, v] of Object.entries(filters)) {
      if (typeof v === "string" && TIME_WHOLE.test(v.trim())) { filterTime ||= v.trim(); delete filters[k]; }
    }
    let r, query = raw, time;
    for (const t of tries) { // stripped and original text, in order; first one with records wins
      const x = await searchRecords(entity, { ...args, filters, query: t.query }, ctx);
      if (x.error) return { data: { error: x.error } };
      if (!r || x.total) { r = x; query = t.query; time = t.time; }
      if (x.total) break;
    }
    if (!r.total) ({ query, time } = tries.find((t) => t.time) ?? tries[0]); // nothing either way: report the stripped words
    time ||= filterTime;
    let dropped = false;
    if (query && !r.total) { // free text matched nothing: once more with the same filters only
      const again = await searchRecords(entity, { ...args, filters, query: "" }, ctx);
      if (!again.error) { r = again; dropped = true; }
    }
    const plural = entity.plural.replace(/[_-]/g, " ");
    const notes = [
      time && `${plural} can't be filtered by "${time.toLowerCase()}", so these are not limited to that time range. Tell the user this in one line, then show the records.`,
      dropped && `Nothing matched "${query}", so these are the ${plural} matching the filters only. Say so in one line.`,
    ].filter(Boolean);
    return { data: { total: r.total, records: r.rows.map((x) => compact(entity, x)), ...(notes.length && { note: notes.join(" ") }) } };
  }

  if (name === "get_record") {
    const g = await gate(entity.actions.read ? "read" : "list"); if (g) return g;
    const f = await findOne(); if (!f.record) return f;
    return { data: { record: compact(entity, f.record) } };
  }

  if (name === "create_record") {
    const g = await gate("create"); if (g) return g;
    const n = await normalizeData(entity, args.data, "create", ctx);
    if (n.errors.length) return { data: { error: n.errors.join("; ") } };
    if (n.questions.length) return { stop: true, ask: true, reply: n.questions[0].text };
    // Required business values the user never gave (and no lookup or default supplies) were invented: drop and ask
    for (const k of invented(entity, n.values, Object.keys(n.values).filter((x) => entity.fields[x].required), ctx)) { delete n.values[k]; n.missing.push(k); }
    if (n.missing.length) return { stop: true, ask: true, reply: askMissing(`create the ${entity.label}`, n.missing.map((k) => entity.fields[k].ref || k), lastUserText(ctx.session?.history)) };
    // Check follow-up targets now so the user is asked before anything is created
    for (const f of n.followUps) {
      const r = await resolveRecord(ctx.manifest.entities[f.entity], f.record, ctx);
      const target = ctx.manifest.entities[f.entity];
      if (r.ambiguous) return { stop: true, ask: true, reply: `Which ${target.label} did you mean: ${r.ambiguous.slice(0, 5).map((x) => describe(target, x)).join(", ")}?` };
      if (!r.record) return { stop: true, ask: true, reply: `I couldn't find a ${target.label} matching "${f.record}". Which one do you mean?` };
      f.record = String(r.record[target.idField]); f.label = describe(target, r.record);
    }
    const shown = Object.entries(n.values).map(([k, v]) => `${k} = ${n.display[k] || fmt(v)}`).join(", ");
    const then = n.followUps.length ? ` Then I'll link it to ${n.followUps.map((f) => f.label).join(", ")} (asking you first).` : "";
    const p = pending(ctx, { entity, actionName: "create", body: n.values, summary: `Create ${entity.label} with ${shown || "default values"}?${then}` });
    p.pending.followUps = n.followUps;
    if (n.followUps.length) p.pending.autoRun = false; // linked steps: the user confirms the whole plan
    return p;
  }

  if (name === "update_record") {
    const runnable = Object.values(entity.actions).some((a) => a.kind === "custom" && can(ctx.user, a, ctx.manifest));
    if (!runnable) { const g = await gate("update"); if (g) return g; }
    const f0 = await findOne(); if (!f0.record) return f0;
    const record = f0.record;
    const n = await normalizeData(entity, args.data, "update", ctx, record);
    // Prefer a matching custom action (e.g. status -> "paid" with a "mark_paid" action), it usually carries side effects
    const keys = Object.keys(n.values);
    if (!n.errors.length && !n.questions.length && keys.length === 1 && entity.fields[keys[0]].enum) {
      const val = norm(n.values[keys[0]]);
      const custom = Object.keys(entity.actions).find((a) => entity.actions[a].kind === "custom" && entity.actions[a].scope === "item" && norm(a).split(" ").includes(val));
      if (custom && (can(ctx.user, entity.actions[custom], ctx.manifest) || !can(ctx.user, entity.actions.update || {}, ctx.manifest))) {
        return runTool("run_action", { entity: entity.name, action: custom, record: String(record[entity.idField]) }, ctx);
      }
    }
    const g = await gate("update"); if (g) return g;
    if (n.errors.length) return { data: { error: n.errors.join("; ") } };
    if (n.questions.length) return { stop: true, ask: true, reply: n.questions[0].text };
    // Every value the update changes must come from the user, a lookup or a default
    const made = invented(entity, n.values, Object.keys(n.values), ctx);
    if (made.length) return { stop: true, ask: true, reply: askMissing(`update ${describe(entity, record)}`, made, lastUserText(ctx.session?.history)) };
    const changes = Object.entries(n.values).filter(([k, v]) => JSON.stringify(record[k]) !== JSON.stringify(v));
    if (!changes.length) return { stop: true, reply: keys.length ? `${describe(entity, record)} already has ${keys.map((k) => `${k} = ${fmt(record[k])}`).join(", ")}. Nothing to change.` : "What would you like to change?" };
    const shown = changes.map(([k, v]) => `${k}: ${fmt(record[k])} → ${n.display[k] ? `${fmt(v)} (${n.display[k]})` : fmt(v)}`).join("; ");
    return pending(ctx, { entity, actionName: "update", record, body: Object.fromEntries(changes), summary: `Update ${describe(entity, record)}: ${shown}?` });
  }

  if (name === "delete_record") {
    const g = await gate("delete"); if (g) return g;
    const f = await findOne(); if (!f.record) return f;
    return pending(ctx, { entity, actionName: "delete", record: f.record, destructive: true, summary: `Delete ${describe(entity, f.record)}? This cannot be undone.` });
  }

  if (name === "run_action") {
    const wanted = norm(args.action).replace(/\b(as|the|a)\b/g, "").replace(/\s+/g, " ").trim();
    const customs = Object.keys(entity.actions).filter((a) => entity.actions[a].kind === "custom");
    const actionName = Object.keys(entity.actions).find((a) => norm(a) === norm(args.action)) || customs.find((a) => norm(a) === wanted || norm(a).replace(/ /g, "") === wanted.replace(/ /g, ""));
    if (!actionName) {
      // "pause", "activate", "approve"... -> set the enum field that has a matching value
      for (const [k, f] of Object.entries(entity.fields)) {
        const v = f.enum && !f.readOnly && (entity.actions.update?.fields || []).includes(k) && matchEnum(f.enum, args.action, false).value;
        if (v) return runTool("update_record", { entity: entity.name, record: args.record, data: { [k]: v } }, ctx);
      }
    }
    if (!actionName) return { data: { error: `Unknown action "${args.action}" for ${entity.plural}. Custom actions: ${customs.join(", ") || "none"}. Use update_record to change fields.` } };
    if (!["custom"].includes(entity.actions[actionName].kind)) return runTool({ list: "search_records", read: "get_record", create: "create_record", update: "update_record", delete: "delete_record" }[actionName], args, ctx);
    const g = await gate(actionName); if (g) return g;
    const action = entity.actions[actionName];
    let record = null;
    if (action.scope === "item") { const f = await findOne(); if (!f.record) return f; record = f.record; }
    let body;
    if (action.fields?.length) {
      // The action's fields: required ones must be given, and every value must come from the user, a lookup or a default
      const given = {};
      for (const [rk, v] of Object.entries(args.data || {})) { const k = resolveFieldName(entity, rk); if (k && action.fields.includes(k) && v !== undefined && v !== null && v !== "") given[k] = v; }
      const need = [...action.fields.filter((k) => entity.fields[k]?.required && given[k] === undefined && entity.fields[k].default === undefined), ...invented(entity, given, Object.keys(given), ctx)];
      if (need.length) return { stop: true, ask: true, reply: askMissing(`${action.label}${record ? ` ${describe(entity, record)}` : ""}`, [...new Set(need)], lastUserText(ctx.session?.history)) };
      if (Object.keys(given).length) body = given;
    }
    return pending(ctx, { entity, actionName, record, body, summary: `${action.label[0].toUpperCase() + action.label.slice(1)}: ${describe(entity, record)}?` });
  }
  return { data: { error: `Unknown tool ${name}` } };
}

// Fields (of `keys`) whose value has no source: not in the user's messages, a lookup result or the schema default.
// References are resolved by lookup, so they are never "invented".
function invented(entity, values, keys, ctx) {
  const said = sourceText(ctx.session?.history || []);
  return keys.filter((k) => {
    const f = entity.fields[k], v = values[k];
    if (!f || f.ref || v === undefined) return false;
    if (f.default !== undefined && JSON.stringify(v) === JSON.stringify(f.default)) return false;
    return !isGrounded(v, f.type, said, f.enum ? (w) => matchEnum(f.enum, w).value : null);
  });
}

function pending(ctx, p) {
  const action = p.entity.actions[p.actionName];
  return {
    stop: true,
    pending: {
      entity: p.entity.name, actionName: p.actionName, destructive: !!p.destructive,
      method: action.method, path: p.record ? fillPath(action.path, p.record[p.entity.idField]) : action.path,
      recordId: p.record?.[p.entity.idField] ?? null, recordLabel: p.record ? describe(p.entity, p.record) : null,
      body: p.body, summary: p.summary,
      autoRun: action.confirm === false && !p.destructive,
    },
  };
}

const PAST = { create: "Created", update: "Updated", delete: "Deleted" };

// Run a confirmed action: re-check permission, call the host API (which validates again), audit it
export async function executePending(p, ctx) {
  if (!ctx.user?.authenticated) return { ok: false, reply: signInReply(ctx) };
  const entity = ctx.manifest.entities[p.entity];
  const action = entity?.actions[p.actionName];
  const base = { user: ctx.user.id, userName: ctx.user.name, entity: p.entity, action: p.actionName, record: p.recordId };
  if (!action || !can(ctx.user, action, ctx.manifest)) {
    await ctx.audit.log({ ...base, status: "denied" });
    return { ok: false, reply: deniedMessage(entity, p.actionName) };
  }
  const res = await ctx.http(p.method, p.path, { body: p.body });
  ctx.cache.clear();
  await ctx.audit.log({ ...base, status: res.ok ? "success" : "failed", httpStatus: res.status, changes: p.body ?? null, ...(res.ok ? {} : { error: errorText(res) }) });
  if (res.status === 403) return { ok: false, reply: deniedMessage(entity, p.actionName) };
  if (!res.ok) {
    const why = errorText(res);
    // Validation messages (4xx) are written for users; anything else stays in the logs
    return { ok: false, error: why, reply: res.status >= 400 && res.status < 500 && why.length <= 200 && !/[{}<>]|exception|stack|sql/i.test(why) ? `That didn't go through: ${why}` : "Sorry, that didn't go through. Please try again, or contact your admin if it keeps happening." };
  }
  const rec = res.data && typeof res.data === "object" && res.data[entity.idField] !== undefined ? res.data : null;
  const what = rec && p.actionName !== "delete" ? describe(entity, rec) : p.recordLabel || entity.label;
  const verb = PAST[p.actionName] || `Done: ${action.label} on`;
  return { ok: true, record: rec, reply: `${verb} ${what}.`, entity: p.entity, followUps: p.followUps };
}

// Next step after a confirmed create: e.g. add the new publisher to the campaign the user named
export async function nextFollowUp(done, ctx) {
  const [f, ...rest] = done.followUps || [];
  if (!f || !done.record) return null;
  const created = String(done.record[ctx.manifest.entities[done.entity].idField]);
  const out = await runTool("update_record", { entity: f.entity, record: f.record, data: { [f.field]: f.many ? { add: created } : created } }, ctx);
  if (out.pending) out.pending.followUps = rest;
  return out;
}
