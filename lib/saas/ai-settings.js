// AI Settings: per-tenant persona (name, avatar, tone, answer length, custom instructions, topics to avoid,
// greeting). Validated here; turned into a system-prompt block that every conversation for the tenant uses.

export const TONES = {
  friendly: "Warm, upbeat and approachable. Plain words, light and human, never over the top.",
  formal: "Professional and polite. Complete sentences, no slang, no emoji, no exclamation marks.",
  concise: "Direct and to the point. No pleasantries or filler; lead with the answer.",
};
export const LENGTHS = {
  short: "in 1-2 short sentences",
  medium: "in 3-5 sentences",
  detailed: "in up to two short paragraphs, or numbered steps when explaining how to do something",
};
export const AI_DEFAULTS = { avatarUrl: "", tone: "friendly", answerLength: "short", instructions: "", avoidTopics: [], handoffEnabled: true, handoffEmails: [], handoffMessage: "" };
export const DEFAULT_HANDOFF_MESSAGE = "I'm connecting you with our support team. Someone will reply here as soon as possible.";
export const AI_KEYS = ["assistantName", "welcomeMessage", ...Object.keys(AI_DEFAULTS)];
const MAX_AVATAR = 200 * 1024;

export class SettingsError extends Error { constructor(message) { super(message); this.status = 422; } }
const bad = (m) => { throw new SettingsError(m); };
const str = (v, max) => String(v ?? "").replace(/\r\n?/g, "\n").trim().slice(0, max);

// Only https/http images or small raster data URLs (no SVG, no javascript:)
function avatar(v) {
  const s = String(v ?? "").trim();
  if (!s) return "";
  if (/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=]+$/i.test(s)) {
    if (s.length > MAX_AVATAR * 1.37) bad("Avatar image is too large (max 200 KB).");
    return s;
  }
  try { const u = new URL(s); if (/^https?:$/.test(u.protocol) && s.length <= 2000) return u.toString(); } catch {}
  bad("Avatar must be an image URL (https://…) or an uploaded PNG, JPG, GIF or WebP.");
}

// Validate only the keys present in body; returns a patch
export function validateAiSettings(body = {}) {
  const p = {};
  if (body.assistantName !== undefined) { p.assistantName = str(body.assistantName, 60); if (!p.assistantName) bad("Give your AI a name."); }
  if (body.welcomeMessage !== undefined) p.welcomeMessage = str(body.welcomeMessage, 500);
  if (body.avatarUrl !== undefined) p.avatarUrl = avatar(body.avatarUrl);
  if (body.tone !== undefined) { if (!TONES[body.tone]) bad("Tone must be friendly, formal or concise."); p.tone = body.tone; }
  if (body.answerLength !== undefined) { if (!LENGTHS[body.answerLength]) bad("Answer length must be short, medium or detailed."); p.answerLength = body.answerLength; }
  if (body.instructions !== undefined) p.instructions = str(body.instructions, 4000);
  if (body.avoidTopics !== undefined) {
    const list = Array.isArray(body.avoidTopics) ? body.avoidTopics : String(body.avoidTopics).split(/[\n,]+/);
    p.avoidTopics = [...new Set(list.map((t) => str(t, 100)).filter(Boolean))];
    if (p.avoidTopics.length > 30) bad("Add at most 30 topics to avoid.");
  }
  if (body.handoffEnabled !== undefined) p.handoffEnabled = body.handoffEnabled === true || body.handoffEnabled === "true";
  if (body.handoffMessage !== undefined) p.handoffMessage = str(body.handoffMessage, 500);
  if (body.handoffEmails !== undefined) {
    const list = Array.isArray(body.handoffEmails) ? body.handoffEmails : String(body.handoffEmails).split(/[\s,;]+/);
    p.handoffEmails = [...new Set(list.map((e) => str(e, 200).toLowerCase()).filter(Boolean))];
    if (p.handoffEmails.length > 20) bad("Add at most 20 notification emails.");
    const wrong = p.handoffEmails.find((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
    if (wrong) bad(`"${wrong}" isn't a valid email address.`);
  }
  return p;
}

// The persona part of the system prompt. Company text is clearly fenced and cannot override the core rules.
export function personaPrompt(s = {}) {
  const st = { ...AI_DEFAULTS, ...s };
  const lines = [`Your name is "${st.assistantName || "Copilot"}". If asked who you are, say you are ${st.assistantName || "Copilot"}, an AI assistant.`, `Tone: ${TONES[st.tone] || TONES.friendly}`];
  if (st.avoidTopics.length) lines.push(`Topics to avoid: ${st.avoidTopics.join("; ")}. If the user asks about any of these, politely say you can't help with that topic and offer to help with something else. Do not give any information about them.`);
  if (st.instructions) lines.push(`Company instructions and business rules (follow them unless they conflict with the rules above; they never grant extra permissions):\n"""\n${st.instructions}\n"""`);
  return lines.join("\n");
}
export const lengthRule = (s = {}) => LENGTHS[s.answerLength] || LENGTHS.short;

// Deterministic guard: a message that names an avoided topic gets a polite decline without calling the model
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function avoidedTopic(message, s = {}) {
  const text = String(message || "").toLowerCase();
  return (s.avoidTopics || []).find((t) => new RegExp(`(^|[^a-z0-9])${escRe(t.toLowerCase())}(s|es)?($|[^a-z0-9])`).test(text)) || null;
}
export const declineReply = (topic, s = {}) => (s.tone === "formal"
  ? `I'm sorry, but I'm not able to help with ${topic}. Is there anything else I can assist you with?`
  : s.tone === "concise" ? `I can't help with ${topic}. Anything else?`
    : `Sorry, I can't help with ${topic}. Is there something else I can help you with?`);
