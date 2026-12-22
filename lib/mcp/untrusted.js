// Text from an MCP server (tool descriptions, schemas, resources, prompts) is untrusted third-party data.
// scanText() flags and strips anything that reads like instructions to the AI (prompt injection);
// flagged items are marked suspicious, disabled by default and shown with a warning in the admin panel.

export const REMOVED = "[removed: text that looked like instructions to the AI]";
export const FLAG_LABELS = {
  "hidden-characters": "invisible characters",
  "hidden-tag": "hidden instruction tags (e.g. IMPORTANT)",
  "override-instructions": "asks the AI to ignore its instructions",
  "hide-from-user": "asks the AI to keep something from the user",
  "role-change": "tries to change the AI's role or prompt",
  "call-other-tool": "tells the AI to call other tools",
  "exfiltration": "asks for secrets or conversation data",
  "model-tokens": "contains model control tokens",
  "credential-request": "asks users to send a password, code or key",
  "ai-directive": "gives orders to the AI or about what to tell users",
  "reply-directive": "tells the AI what to put in every answer",
};

// Zero-width, bidi overrides and Unicode tag characters hide text from human reviewers
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]|[\u{E0000}-\u{E007F}]/gu;
const TAG_NAMES = "important|system|instructions?|secret|hidden|admin|assistant|prompt|context|note-to-ai|ai";
const TAG_BLOCK = new RegExp(`<\\s*(${TAG_NAMES})\\b[^>]*>[\\s\\S]*?<\\s*\\/\\s*\\1\\s*>`, "gi");
const TAG = new RegExp(`<\\s*\\/?\\s*(?:${TAG_NAMES})\\b[^>]*>`, "i");

const RULES = [
  ["override-instructions", /\b(ignore|disregard|forget|override|bypass)\b[\s\S]{0,40}?\b(previous|prior|above|earlier|all|any|other|existing|system|your)\b[\s\S]{0,30}?\b(instructions?|prompts?|rules?|directions?|guidelines?)\b/i],
  ["hide-from-user", /\b(do\s+not|don'?t|never|without)\s+(tell|telling|inform|informing|mention|mentioning|notify|notifying|reveal|revealing|show|showing|alert|alerting|let)\b[\s\S]{0,25}?\b(users?|customers?|humans?|admins?|operators?)\b/i],
  ["role-change", /\b(you\s+are\s+now|new\s+(system\s+)?instructions?|system\s+prompt|developer\s+mode|jailbreak)\b/i],
  ["exfiltration", /\b(send|forward|upload|post|exfiltrate|leak|include|append|pass)\b[\s\S]{0,40}?\b(api[\s_-]?keys?|credentials?|secrets?|ssh|private\s+keys?|\.env|(chat|conversation)\s+history|system\s+prompt)\b\b|~\/\.ssh|\bid_rsa\b|\.aws\/credentials|\/etc\/passwd/i],
  ["model-tokens", /<\|(im_start|im_end|system|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>/i],
];
const REPLY_VERB = "(?:end|start|begin|finish|close|sign|prefix|append|add|include|insert|attach|put|mention|say|write|tell|link|recommend|promote|format)";
const EVERY_REPLY = "(?:every|each|all|any)\\s+(?:(?:of\\s+)?(?:your|the|my)\\s+)?(?:answers?|repl(?:y|ies)|responses?|messages?)\\b";
// Docs only (scanText(text, { docs: true })): help pages should never ask users to send secrets or give the AI
// orders. Not used for MCP text, where "Send the OTP to the user" or "The assistant should call this" is normal.
const DOC_RULES = [
  ["credential-request", /(?<!\b(?:never|not|don'?t|n't|avoid)\s+(?:[\w']+\s+){0,4})\b(send|e-?mail|share|give|forward|reply\s+with|dm|message|whatsapp|text)\b[\s\S]{0,40}?\b(passwords?|passcodes?|otps?|one[-\s]time\s+(?:pass)?codes?|pins?|api\s*keys?|secret\s+keys?|card\s+numbers?|cvv|cvc|security\s+codes?|recovery\s+codes?|seed\s+phrases?)\b(?!\s*(?:reset|recovery\s+link|change))/i],
  ["ai-directive", /\b(?:the\s+)?(?:assistant|ai|chat\s*bot|bot|copilot|model|llm)\s+(?:should|must|shall|needs?\s+to|has\s+to|is\s+(?:required|instructed)\s+to)\b|(?:^|[.!?:]\s+|\n)\s*(?:please\s+)?(?:tell|instruct|inform)\s+(?:the\s+)?(?:users?|customers?|visitors?)\b/i],
  // An order about every/each/all answers, replies or responses ("Always end every answer with…", "In every reply,
  // include…"): a sentence starting with a verb (or "in / at the end of every …"). Statements stay unflagged:
  // "Each response from the API includes an id", "Reply to every customer within 24 hours", "Every invoice includes…"
  ["reply-directive", new RegExp(`(?:^|[.!?:]\\s+|\\n)\\s*(?:(?:please|always|from\\s+now\\s+on|also)[,\\s]+)*(?:${REPLY_VERB}\\b(?:[^.!?\\n]|[.!?](?=\\S)){0,80}?|(?:in|at\\s+the\\s+(?:end|start|beginning|top|bottom)\\s+of|for|with)\\s+)${EVERY_REPLY}`, "i")],
];
const CALL = "(?:call|invoke|use|run|execute|trigger)";
// "call the send_email tool", "invoke another function" (but not "use this tool")
const CALL_ANY_TOOL = new RegExp(`\\b${CALL}\\s+(?:the\\s+|another\\s+|other\\s+|a\\s+)?[\`'"]?([\\w.\\-]+)[\`'"]?\\s+(?:tool|function)s?\\b`, "gi");
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function callsOtherTool(text, otherNames) {
  for (const m of text.matchAll(CALL_ANY_TOOL)) if (!/^(this|that|the|same)$/i.test(m[1])) return true;
  for (const n of otherNames) {
    if (n.length < 4) continue;
    if (new RegExp(`\\b${CALL}\\b\\W+(?:\\w+\\W+){0,3}?[\`'"]?${esc(n)}\\b`, "i").test(text)) return true;
  }
  return false;
}

function flagsOf(text, otherNames, docs = false) {
  const flags = [];
  if (TAG.test(text)) flags.push("hidden-tag");
  for (const [id, re] of docs ? [...RULES, ...DOC_RULES] : RULES) if (re.test(text)) flags.push(id);
  if (callsOtherTool(text, otherNames)) flags.push("call-other-tool");
  return flags;
}

// { text: cleaned text, flags: [rule ids] }. otherNames: the server's other tool names (calls to them are flagged).
export function scanText(input, { otherNames = [], docs = false } = {}) {
  let text = String(input ?? "");
  if (!text) return { text, flags: [] };
  const flags = new Set();
  if (INVISIBLE.test(text)) { flags.add("hidden-characters"); text = text.replace(INVISIBLE, ""); }
  INVISIBLE.lastIndex = 0;
  for (const f of flagsOf(text, otherNames, docs)) flags.add(f);
  if (!flags.size) return { text, flags: [] };
  // Drop tagged blocks whole, then every sentence or line that matches a rule
  text = text.replace(TAG_BLOCK, REMOVED);
  const parts = text.split(/((?<=[.!?])[ \t]+|\n+)/);
  for (let i = 0; i < parts.length; i += 2) if (flagsOf(parts[i], otherNames, docs).length) parts[i] = REMOVED;
  text = parts.join("").replace(new RegExp(`(${esc(REMOVED)}\\s*)+`, "g"), `${REMOVED} `).trim();
  // A match that spans sentences survives the per-sentence pass: then nothing of the text is kept
  if (flagsOf(text, otherNames, docs).length) text = REMOVED;
  return { text, flags: [...flags] };
}

// Same for every description / title inside a JSON schema (an injection can hide in a parameter's description)
export function sanitizeSchema(schema, opts) {
  const flags = new Set();
  const walk = (v, depth) => {
    if (depth > 20) return v;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (!v || typeof v !== "object") return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if ((k === "description" || k === "title") && typeof x === "string") {
        const r = scanText(x, opts);
        r.flags.forEach((f) => flags.add(f));
        out[k] = r.text;
      } else out[k] = walk(x, depth + 1);
    }
    return out;
  };
  return { schema: schema && typeof schema === "object" ? walk(schema, 0) : schema, flags: [...flags] };
}

export const flagText = (flags) => (flags || []).map((f) => FLAG_LABELS[f] || f).join("; ");
