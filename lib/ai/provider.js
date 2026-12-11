// Single AI client: every model call goes through here (server-side only; keys never reach the browser).
// AI_PROVIDER is the only switch: "ollama" (default when unset) or "groq" (OpenAI-compatible chat completions).
// A GROQ_API_KEY or NODE_ENV never selects Groq by itself. Ollama: OLLAMA_URL + OLLAMA_MODEL (default qwen2.5:7b).
// chat() always returns an Ollama-style message: { role, content, tool_calls?: [{ id, function: { name, arguments: object } }] }

const env = (k, d = "") => (process.env[k] ?? "").trim() || d;
const TIMEOUT_MS = () => Number(env("AI_TIMEOUT_MS", "45000"));
const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

export const PROVIDERS = ["ollama", "groq"];
const ollamaUrl = () => env("OLLAMA_URL", env("OLLAMA_BASE_URL", "http://localhost:11434")).replace(/\/+$/, ""); // OLLAMA_BASE_URL: older name
export function aiConfig() {
  const raw = env("AI_PROVIDER", "ollama").toLowerCase();
  const provider = PROVIDERS.includes(raw) ? raw : "ollama";
  return provider === "groq"
    ? { provider, model: env("GROQ_MODEL", "openai/gpt-oss-120b"), apiKey: env("GROQ_API_KEY") }
    : { provider, model: env("OLLAMA_MODEL", "qwen2.5:7b"), baseUrl: ollamaUrl(), apiKey: env("OLLAMA_API_KEY"), ...(raw !== provider && { unknown: raw }) };
}

// Errors carry a friendly message for end users; the raw detail is only logged on the server.
// Startup log: which provider and model is active. Never prints the key.
export function logAiConfig(log = console.log, logError = console.error) {
  const cfg = aiConfig();
  log(`AI provider: ${cfg.provider} · model: ${cfg.model}`);
  if (cfg.unknown) logError(`[ai] ERROR: AI_PROVIDER="${cfg.unknown}" is not one of ${PROVIDERS.join(", ")}; using ollama.`);
  if (cfg.provider === "groq" && !cfg.apiKey) logError("[ai] ERROR: AI_PROVIDER=groq but GROQ_API_KEY is not set. Add it to .env (get one at https://console.groq.com/keys). AI replies will fail until then.");
}

export class AIError extends Error {
  constructor(message, { status = 503, code = "ai_error", detail, httpStatus = null } = {}) {
    super(message);
    Object.assign(this, { status, code, aiError: true, httpStatus });
    if (detail) console.error(`[ai] ${code}: ${detail}`);
  }
}
const MSG = {
  config: "The AI assistant isn't configured yet. Please contact the site administrator.",
  busy: "The AI assistant is busy right now. Please try again in a moment.",
  timeout: "The AI took too long to answer. Please try again.",
  down: "The AI assistant is unavailable right now. Please try again in a moment.",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// POST JSON with a timeout; one short retry on 429 (honours Retry-After up to 5 s)
async function post(url, body, headers, { label, retries = 1 } = {}) {
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS()) });
    } catch (e) {
      if (e.name === "TimeoutError" || e.name === "AbortError") throw new AIError(MSG.timeout, { status: 504, code: "timeout", detail: `${label} timed out after ${TIMEOUT_MS()} ms` });
      throw new AIError(MSG.down, { code: "unreachable", detail: `${label} unreachable (${e.cause?.code || e.message})${label === "ollama" ? " - is Ollama running?" : ""}` });
    }
    if (res.ok) return res.json();
    // A provider may echo the request (incl. the key) in its error body: never log the key
    const secret = String(headers?.Authorization || "").replace(/^Bearer\s+/i, "");
    const raw = await res.text().catch(() => "");
    const text = (secret.length >= 8 ? raw.split(secret).join("****") : raw).slice(0, 500);
    if (res.status === 429 && attempt < retries) {
      const wait = Math.min(5000, (Number(res.headers.get("retry-after")) || 1.5) * 1000);
      await sleep(wait);
      continue;
    }
    if (res.status === 429) throw new AIError(MSG.busy, { status: 503, code: "rate_limited", detail: `${label} 429: ${text}` });
    if (res.status === 401 || res.status === 403) throw new AIError(MSG.config, { code: "auth", detail: `${label} ${res.status}: ${text}` });
    throw new AIError(MSG.down, { status: 502, code: "upstream", httpStatus: res.status, detail: `${label} ${res.status}: ${text}` });
  }
}

// ---- Ollama ----
async function ollamaChat(cfg, messages, tools, opts = {}) {
  const auth = cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
  const options = { temperature: opts.json ? 0 : 0.1, ...(opts.maxTokens && { num_predict: opts.maxTokens }) };
  const data = await post(`${cfg.baseUrl}/api/chat`, { model: cfg.model, stream: false, messages: toOllama(messages), tools, options, ...(opts.json && { format: "json" }) }, auth, { label: "ollama", retries: 0 });
  const msg = data.message || { role: "assistant", content: "" };
  if (msg.tool_calls) msg.tool_calls = msg.tool_calls.map((c, i) => ({ id: c.id || `call_${Date.now().toString(36)}_${i}`, type: "function", function: { name: c.function.name, arguments: parseArgs(c.function.arguments) } }));
  return msg;
}
// Ollama wants tool-call arguments as objects and ignores ids
const toOllama = (messages) => messages.map((m) => (m.tool_calls ? { ...m, tool_calls: m.tool_calls.map((c) => ({ function: { name: c.function.name, arguments: parseArgs(c.function.arguments) } })) } : m));

// ---- Groq (OpenAI-compatible) ----
async function groqChat(cfg, messages, tools, opts = {}) {
  if (!cfg.apiKey) throw new AIError(MSG.config, { code: "missing_key", detail: "GROQ_API_KEY is not set" });
  const body = { model: cfg.model, messages: toOpenAI(messages), temperature: opts.json ? 0 : 0.1, ...(tools?.length && { tools, tool_choice: "auto" }),
    ...(opts.json && { response_format: { type: "json_object" } }), ...(opts.json && /gpt-oss/i.test(cfg.model) && { reasoning_effort: "low" }) };
  const data = await post(GROQ_URL, body, { Authorization: `Bearer ${cfg.apiKey}` }, { label: "groq" });
  const m = data.choices?.[0]?.message || {};
  return { role: "assistant", content: m.content || "", ...(m.tool_calls?.length && { tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: "function", function: { name: c.function.name, arguments: parseArgs(c.function.arguments) } })) }) };
}

// History is stored Ollama-style; convert to OpenAI shape: string arguments, ids, tool_call_id on results.
export function toOpenAI(messages) {
  const out = [];
  let open = []; // tool-call ids still waiting for a result, in order
  messages.forEach((m, mi) => {
    if (m.role === "assistant" && m.tool_calls?.length) {
      const calls = m.tool_calls.map((c, i) => ({ id: c.id || `call_${mi}_${i}`, type: "function", function: { name: c.function.name, arguments: typeof c.function.arguments === "string" ? c.function.arguments : JSON.stringify(c.function.arguments ?? {}) } }));
      open = calls.map((c) => ({ id: c.id, name: c.function.name }));
      out.push({ role: "assistant", content: m.content || null, tool_calls: calls });
    } else if (m.role === "tool") {
      let idx = open.findIndex((c) => c.id === m.tool_call_id);
      if (idx < 0) idx = open.findIndex((c) => c.name === m.tool_name);
      const match = idx >= 0 ? open.splice(idx, 1)[0] : open.shift();
      // A tool result without a native call (model printed the call as text) becomes plain context
      out.push(match ? { role: "tool", tool_call_id: match.id, content: String(m.content ?? "") } : { role: "user", content: `Tool result${m.tool_name ? ` (${m.tool_name})` : ""}: ${m.content}` });
    } else {
      out.push({ role: m.role, content: String(m.content ?? "") });
    }
  });
  return out;
}

function parseArgs(a) {
  if (a && typeof a === "object") return a;
  try { return JSON.parse(a || "{}"); } catch { return {}; }
}

// Default model function used by the agent: (messages, tools, opts?) => assistant message.
// opts: { json: true } = answer is one JSON object (no tools, low reasoning on gpt-oss), maxTokens = Ollama output cap
export async function chat(messages, tools = [], opts = {}) {
  const cfg = aiConfig();
  return cfg.provider === "groq" ? groqChat(cfg, messages, tools, opts) : ollamaChat(cfg, messages, tools, opts);
}

// Embeddings via Ollama (used only when EMBED_MODEL is set; Groq has no embeddings API)
export async function embed(texts, model) {
  const cfg = aiConfig();
  const baseUrl = cfg.baseUrl || ollamaUrl();
  const apiKey = env("OLLAMA_API_KEY");
  const data = await post(`${baseUrl}/api/embed`, { model, input: texts }, apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, { label: "ollama-embed", retries: 0 });
  return data.embeddings;
}
