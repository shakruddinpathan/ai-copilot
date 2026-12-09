// Intent check: one small JSON-only model call before tool calling, in any language.
// → { isAction, capabilityId, confidence } or null when the call fails / answers badly (callers fall back to word checks).
// Candidates: [{ id, text, allowed, action }] = what this user may do plus what their role may not (never shown as such).

const MAX_CANDIDATES = 40;
const HISTORY_TURNS = 4;
export const INTENT_MIN_CONFIDENCE = 0.7;

export class IntentError extends Error {}

const clip = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// API capabilities from the manifest: allowed actions of this user + actions their role/permissions exclude
export function apiCandidates(manifest, denied = []) {
  const out = [], no = new Set(denied.map((d) => `api:${d.entity}.${d.action}`));
  for (const [key, e] of Object.entries(manifest?.entities || {})) {
    for (const [name, a] of Object.entries(e.actions || {})) {
      if (no.has(`api:${key}.${name}`)) continue;
      out.push({ id: `api:${key}.${name}`, allowed: true, action: actionPhrase(key, name, a, e), text: `${actionPhrase(key, name, a, e)}${a.description ? `: ${clip(a.description, 120)}` : ""}` });
    }
  }
  for (const d of denied) out.push({ id: `api:${d.entity}.${d.action}`, allowed: false, action: d.phrase, text: `${d.phrase}${d.description ? `: ${clip(d.description, 120)}` : ""}` });
  return out;
}

const KIND_VERB = { list: "list", read: "view", create: "create", update: "update", delete: "delete" };
export function actionPhrase(key, name, a = {}, e = {}) {
  const label = String(e.label || key).replace(/[_-]+/g, " ").toLowerCase();
  const verb = KIND_VERB[a.kind];
  const plural = String(e.plural || `${label}s`).replace(/[_-]+/g, " ").toLowerCase();
  return verb ? (a.kind === "list" ? `list ${plural}` : `${verb} ${label}`) : `${String(name).replace(/[_-]+/g, " ").toLowerCase()} (${label})`;
}

export function intentMessages(message, candidates, history = []) {
  const list = candidates.slice(0, MAX_CANDIDATES).map((c) => `- ${c.id}: ${clip(c.text, 200)}`).join("\n") || "- (none)";
  const recent = history.filter((m) => (m.role === "user" || m.role === "assistant") && m.content).slice(-HISTORY_TURNS)
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${clip(m.content, 300)}`).join("\n");
  return [
    { role: "system", content: `You classify one chat message for an assistant inside a business app. The message may be in any language or a mix of languages.
Answer with ONE JSON object only: {"is_action_request": boolean, "best_capability_id": string or null, "confidence": number between 0 and 1}.
- is_action_request: true when the user wants the assistant to DO something (create, change, delete, send, export, run, mark, book, pay …); false for lookups ("show / list / find …"), questions about policies, pricing or how-to, greetings, thanks and small talk.
- best_capability_id: the id from the list below that does exactly what the user asks (for actions and lookups alike), or null when none of them does it. Never pick a capability that only looks similar (a list is not an export, a contact is not an employee).
- If the latest message only answers the assistant's question or adds details, judge it together with the earlier request.
- confidence: how sure you are about best_capability_id (or about "none fits" when it is null).
Capabilities:
${list}` },
    { role: "user", content: `${recent ? `Conversation so far:\n${recent}\n\n` : ""}Latest message: ${clip(message, 1000)}` },
  ];
}

// Lenient parse: the first {...} in the reply
export function parseIntent(text, candidates) {
  const s = String(text || ""), start = s.indexOf("{"), end = s.lastIndexOf("}");
  if (start < 0 || end <= start) throw new IntentError("no JSON in the intent reply");
  let j;
  try { j = JSON.parse(s.slice(start, end + 1)); } catch { throw new IntentError("bad JSON in the intent reply"); }
  if (typeof j.is_action_request !== "boolean") throw new IntentError("is_action_request missing");
  const raw = j.best_capability_id == null || j.best_capability_id === "" || /^(null|none)$/i.test(String(j.best_capability_id)) ? null : String(j.best_capability_id).trim();
  const cap = raw ? candidates.find((c) => c.id === raw) : null;
  if (raw && !cap) throw new IntentError(`unknown capability id "${clip(raw, 60)}"`);
  const conf = Number(j.confidence);
  return { isAction: j.is_action_request, capabilityId: cap ? cap.id : null, capability: cap || null, confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0.5 };
}

// model: (messages, tools, opts) => { content }. Returns null on any failure.
export async function checkIntent({ model, message, candidates, history }) {
  if (!model || !String(message || "").trim()) return null;
  try {
    const msg = await model(intentMessages(message, candidates, history), [], { json: true, maxTokens: 120 });
    return parseIntent(msg?.content, candidates);
  } catch (e) {
    console.warn(`[copilot] intent check failed, using word checks: ${e.message}`);
    return null;
  }
}
