// Intent check: one small JSON-only model call before tool calling, in any language.
// → { isAction, kind, rewrite, capabilityId, confidence } or null when the call fails / answers badly (callers fall back to word checks).
// Candidates: [{ id, text, allowed, action }] = what this user may do plus what their role may not (never shown as such).

const MAX_CANDIDATES = 40;
const HISTORY_TURNS = 4;
// question = how-to / policy / pricing / product (answered from the docs); lookup = the user's own records; action = do it now
export const INTENT_KINDS = ["question", "lookup", "action", "smalltalk"];
const REWRITE_MAX = 200;
// The user's language, for the fixed not-found reply: en, hi (Hindi in Devanagari), hinglish (Hindi in Roman script)
export const INTENT_LANGUAGES = ["en", "hi", "hinglish"];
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
Answer with ONE JSON object only: {"kind": "question" | "lookup" | "action" | "smalltalk", "is_action_request": boolean, "best_capability_id": string or null, "confidence": number between 0 and 1, "search_query_en": string or null, "language": "en" | "hi" | "hinglish"}.
- kind: "question" = asks HOW to do something, or about policies, pricing, plans, features or setup (answered from the help docs), even when it names an action: "How do I delete a contact?" and "invoice kaise banaye" are questions, and so is anything asked about the product or company ("Do you integrate with Tally?", "Does it work offline?", "Can I export to Excel?", "Is there a mobile app?"); "lookup" = show / list / find the user's OWN records or data in the app ("show my unpaid invoices", "Ravi ka phone number kya hai?"); "action" = the user wants the assistant to DO something now (create, change, delete, send, export, run, mark, book, pay …); "smalltalk" = greetings, thanks, chit-chat, and questions about the assistant itself ("What can you do?", "Who are you?").
- is_action_request: true exactly when kind is "action".
- best_capability_id: the id from the list below that does exactly what the user asks or asks about (for actions, lookups and how-to questions alike), or null when none of them does it. Never pick a capability that only looks similar (a list is not an export, a contact is not an employee).
- If the latest message only answers the assistant's question or adds details, judge it together with the earlier request.
- confidence: how sure you are about best_capability_id (or about "none fits" when it is null).
- search_query_en: the latest message as a short standalone English search query for the company's help docs: translate from any language or script (Hinglish, Hindi …), resolve follow-ups from the conversation, keep names, numbers and product terms as written. null for smalltalk.
- language: "hi" = Hindi written in Devanagari, "hinglish" = Hindi (or Hindi mixed with English) written in Roman letters, "en" = English or any other language.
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
  const kind = INTENT_KINDS.includes(j.kind) ? j.kind : j.is_action_request ? "action" : cap ? "lookup" : "question";
  const rw = kind === "smalltalk" || typeof j.search_query_en !== "string" ? "" : j.search_query_en.replace(/\s+/g, " ").trim().slice(0, REWRITE_MAX).trim();
  return { isAction: kind === "action", kind, rewrite: rw || null, language: INTENT_LANGUAGES.includes(j.language) ? j.language : null, capabilityId: cap ? cap.id : null, capability: cap || null, confidence: Number.isFinite(conf) ? Math.min(1, Math.max(0, conf)) : 0.5 };
}

// model: (messages, tools, opts) => { content }. Returns null on any failure.
export async function checkIntent({ model, message, candidates, history }) {
  if (!model || !String(message || "").trim()) return null;
  try {
    const msg = await model(intentMessages(message, candidates, history), [], { json: true, maxTokens: 200 });
    const intent = parseIntent(msg?.content, candidates);
    // A rewrite that only repeats the message adds nothing to the search
    if (intent.rewrite && intent.rewrite.toLowerCase() === String(message).replace(/\s+/g, " ").trim().toLowerCase()) intent.rewrite = null;
    // The script decides between hi and hinglish (a 7B model mixes them up): Devanagari → hi, Roman "hi" → hinglish
    if (/[\u0900-\u097F]/.test(message)) intent.language = "hi"; else if (intent.language === "hi") intent.language = "hinglish";
    return intent;
  } catch (e) {
    console.warn(`[copilot] intent check failed, using word checks: ${e.message}`);
    return null;
  }
}
