// Grounding for writes: a required business value the model proposes must come from the user's own words in this
// conversation, from a lookup result, or from a schema default; otherwise it is dropped and the user is asked.
// Also the one short "I also need …" question, in English or Hinglish to match the user.

const HINGLISH = /\b(karo|kar\s*do|kardo|karna|karni|banao|bana\s*do|banado|banana|chahiye|mujhe|mera|meri|mere|hai|hain|nahi|nahin|kya|kitna|kitne|kitni|aur|wala|wali|wale|bhejo|dikhao|batao|liye|ka|ki|ke|ko|se)\b/gi;
const NUM = /((?<![\w-])-)?(\d[\d,]*(?:\.\d+)?)\s*(k|lakh|lac|l|m|mn|cr|crore)?(?![a-z])/gi;
const MULT = { k: 1e3, l: 1e5, lac: 1e5, lakh: 1e5, m: 1e6, mn: 1e6, cr: 1e7, crore: 1e7 };
const DATEISH = /\d|\b(today|tomorrow|yesterday|tonight|next|last|this|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|aaj|kal|parso|agle|pichle|hafte|mahine)/i;
const norm = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Text the values may come from: the user's messages and tool results (lookups), never the model's own words
export function sourceText(history = []) {
  return history.filter((m) => m.role === "user" || m.role === "tool").map((m) => String(m.content ?? "")).join("\n");
}

export function lastUserText(history = []) {
  for (let i = history.length - 1; i >= 0; i--) if (history[i].role === "user") return String(history[i].content ?? "");
  return "";
}

// "₹8,000", "8k", "1.5 lakh", "-5" → numbers
export function numbersIn(text) {
  const out = new Set();
  for (const m of String(text).matchAll(NUM)) {
    const n = (m[1] ? -1 : 1) * Number(m[2].replace(/,/g, ""));
    if (Number.isFinite(n)) { out.add(n); if (m[3]) out.add(n * MULT[m[3].toLowerCase()]); }
  }
  return out;
}

function asNumber(v) {
  if (typeof v === "number") return v;
  const m = String(v).trim().toLowerCase().replace(/[,₹$€£\s]|inr|usd|rs\.?/g, "").match(/^(-?\d+(?:\.\d+)?)(k|lakh|lac|l|m|mn|cr|crore)?$/);
  return m ? Number(m[1]) * (MULT[m[2]] || 1) : NaN;
}

// Does this value appear in the source text? type: number | integer | string | boolean | date
// enumMatch(word) → enum value: an enum value is also grounded when one of the user's words maps to it ("pause" → paused)
export function isGrounded(value, type, text, enumMatch = null) {
  if (value === undefined || value === null || value === "") return true;
  if (type === "boolean" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.every((v) => isGrounded(v, type, text, enumMatch));
  if (enumMatch && norm(text).split(" ").some((w) => w.length >= 3 && enumMatch(w) === value)) return true;
  if (typeof value === "object") return true; // nested objects: their own fields are checked where they are known
  if (type === "date" || /date|time/.test(type || "")) return DATEISH.test(text);
  const n = asNumber(value), numeric = type === "number" || type === "integer" || typeof value === "number";
  if (Number.isFinite(n) && [...numbersIn(text)].some((x) => Math.abs(x - n) < 1e-9)) return true;
  if (numeric) return false;
  const v = norm(value);
  if (!v) return true;
  const t = ` ${norm(text)} `;
  // Free text: the user's own words, possibly tidied ("zed" → "Zed Shoes"); invented text shares no real word
  return t.includes(` ${v} `) || v.split(" ").some((w) => (w.length >= 3 || /\d/.test(w)) && t.includes(` ${w} `));
}

export const isHinglish = (text) => (String(text).match(HINGLISH) || []).length >= 2;

// One short question for the missing fields, matching the user's language
export function askMissing(what, labels, userText) {
  labels = labels.map((l) => String(l).replace(/_/g, " "));
  const list = labels.length > 1 ? `${labels.slice(0, -1).join(", ")} aur ${labels.at(-1)}` : labels[0];
  if (isHinglish(userText)) return `Iske liye mujhe ${list} bhi chahiye. ${labels.length > 1 ? "Ye kya hone chahiye" : `${list[0].toUpperCase()}${list.slice(1)} kya hona chahiye`}?`;
  return `To ${what} I also need: ${labels.join(", ")}. What should ${labels.length > 1 ? "they" : "it"} be?`;
}
