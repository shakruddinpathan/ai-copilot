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
  const e = embedConfig();
  log(`Embeddings: ${e.provider} · ${e.model || "(no model)"}${e.dims ? ` · ${e.dims} dims` : ""}`);
  if (e.unknown) logError(`[ai] ERROR: EMBED_PROVIDER="${e.unknown}" is not one of ${EMBED_PROVIDERS.join(", ")}; using local.`);
  if (e.badDims) logError(`[ai] ERROR: EMBED_DIMS="${e.badDims}" is not a positive whole number; ignored.`);
  if (e.provider === "openai" && (!e.baseUrl || !e.model || !e.apiKey)) logError(`[ai] ERROR: EMBED_PROVIDER=openai needs ${["EMBED_URL", "EMBED_MODEL", "EMBED_API_KEY"].filter((k, i) => ![e.baseUrl, e.model, e.apiKey][i]).join(", ")}. Docs search falls back to keywords until then.`);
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

// POST JSON with a timeout. retries: 429 retries (Retry-After honoured up to maxWaitMs, else 1.5 s doubling);
// retry5xx: 5xx retries (background work only; chat never retries a 5xx). Timeouts are never retried.
// skipLongWait: a 429 that asks for more than maxWaitMs is not retried (it would fail again).
// deadline (ms epoch, background work): every request and wait ends by then; a retry wait that doesn't fit is skipped
// and the call throws out_of_time (deferred: true, retryInMs) so the caller can resume later. keepAlive runs before
// every request and wait (e.g. renew a lease; it may throw to stop).
export const MIN_REQUEST_MS = 5000;
const outOfTime = (label, retryInMs, why) => Object.assign(new AIError(MSG.busy, { status: 503, code: "out_of_time", detail: `${label}: ${why}; left for the next run` }), { deferred: true, retryInMs });
async function post(url, body, headers, { label, retries = 1, maxWaitMs = 5000, retry5xx = 0, deadline = null, keepAlive = null, skipLongWait = false } = {}) {
  let left5xx = retry5xx;
  const left = () => (deadline == null ? Infinity : deadline - Date.now());
  for (let attempt = 0; ; attempt++) {
    if (left() < MIN_REQUEST_MS) throw outOfTime(label, 0, "no time left for a request");
    await keepAlive?.();
    let res;
    try {
      res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(Math.min(TIMEOUT_MS(), left())) });
      if (res.ok) return await res.json(); // the timeout and a dropped connection can also hit while reading the body
    } catch (e) {
      if (e.name === "TimeoutError" || e.name === "AbortError") throw new AIError(MSG.timeout, { status: 504, code: "timeout", detail: `${label} timed out after ${TIMEOUT_MS()} ms` });
      throw new AIError(MSG.down, { code: "unreachable", detail: `${label} unreachable (${e.cause?.code || e.message})${label === "ollama" ? " - is Ollama running?" : ""}` });
    }
    // A provider may echo the request (incl. the key) in its error body: never log the key
    const secret = String(headers?.Authorization || "").replace(/^Bearer\s+/i, "");
    const raw = await res.text().catch(() => "");
    const text = (secret.length >= 8 ? raw.split(secret).join("****") : raw).slice(0, 500);
    if (res.status === 429 && attempt < retries && !(skipLongWait && Number(res.headers.get("retry-after")) * 1000 > maxWaitMs)) {
      const wait = Math.min(maxWaitMs, (Number(res.headers.get("retry-after")) || 1.5 * 2 ** attempt) * 1000);
      if (wait + MIN_REQUEST_MS > left()) throw outOfTime(label, wait, `429, a ${wait} ms wait doesn't fit`);
      await keepAlive?.();
      await sleep(wait);
      continue;
    }
    if (res.status >= 500 && left5xx > 0) {
      const wait = Math.min(maxWaitMs, 1000);
      if (wait + MIN_REQUEST_MS > left()) throw outOfTime(label, wait, `${res.status}, no time for a retry`);
      left5xx--; await keepAlive?.(); await sleep(wait); continue;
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
  const data = await post(`${cfg.baseUrl}/api/chat`, { model: cfg.model, stream: false, messages: toOllama(messages), tools, options, ...(opts.json && { format: opts.schema?.schema || "json" }) }, auth, { label: "ollama", retries: 0 });
  const msg = data.message || { role: "assistant", content: "" };
  if (msg.tool_calls) msg.tool_calls = msg.tool_calls.map((c, i) => ({ id: c.id || `call_${Date.now().toString(36)}_${i}`, type: "function", function: { name: c.function.name, arguments: parseArgs(c.function.arguments) } }));
  return msg;
}
// Ollama wants tool-call arguments as objects and ignores ids
const toOllama = (messages) => messages.map((m) => (m.tool_calls ? { ...m, tool_calls: m.tool_calls.map((c) => ({ function: { name: c.function.name, arguments: parseArgs(c.function.arguments) } })) } : m));

// ---- Groq (OpenAI-compatible) ----
async function groqChat(cfg, messages, tools, opts = {}) {
  if (!cfg.apiKey) throw new AIError(MSG.config, { code: "missing_key", detail: "GROQ_API_KEY is not set" });
  const gptOss = /gpt-oss/i.test(cfg.model); // strict JSON schemas and reasoning_effort
  const body = { model: cfg.model, messages: toOpenAI(messages), temperature: opts.json ? 0 : 0.1, ...(tools?.length && { tools, tool_choice: "auto" }),
    ...(opts.json && { response_format: opts.schema && gptOss ? { type: "json_schema", json_schema: { ...opts.schema, strict: true } } : { type: "json_object" } }), ...(opts.json && gptOss && { reasoning_effort: "low" }) };
  const data = await post(GROQ_URL, body, { Authorization: `Bearer ${cfg.apiKey}` }, { label: "groq", skipLongWait: !!opts.skipLongWait });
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
// opts: { json: true } = answer is one JSON object (no tools, low reasoning on gpt-oss), maxTokens = Ollama output cap,
// schema = { name, schema } the JSON must follow (strict on gpt-oss), skipLongWait = no retry when a 429 asks for > 5 s
export async function chat(messages, tools = [], opts = {}) {
  const cfg = aiConfig();
  return cfg.provider === "groq" ? groqChat(cfg, messages, tools, opts) : ollamaChat(cfg, messages, tools, opts);
}

// ---- Embeddings (docs/specs/docs-answers.md step 3) ----
// EMBED_PROVIDER: local (built-in hashing, the default; computed in knowledge.js), ollama (/api/embed) or openai
// (any OpenAI-compatible /embeddings endpoint). Groq has no embeddings API. EMBED_MODEL alone still means ollama.
export const EMBED_PROVIDERS = ["local", "ollama", "openai"];
export const EMBED_BATCH = 32;
const LOCAL_EMBED = { model: "hash", dims: 512 };
// Background indexing may wait for the provider; chat-time calls fail fast (the caller falls back to keyword search)
const EMBED_RETRY = { background: { retries: 3, maxWaitMs: 20_000, retry5xx: 1 }, chat: { retries: 0, retry5xx: 0 } };

export function embedConfig() {
  const raw = env("EMBED_PROVIDER").toLowerCase();
  const wanted = raw || (env("EMBED_MODEL") ? "ollama" : "local");
  const provider = EMBED_PROVIDERS.includes(wanted) ? wanted : "local";
  const n = Number(env("EMBED_DIMS"));
  const dims = Number.isInteger(n) && n > 0 ? n : null;
  const extra = { ...(raw && raw !== provider && { unknown: raw }), ...(env("EMBED_DIMS") && !dims && { badDims: env("EMBED_DIMS") }) };
  if (provider === "local") return { provider, ...LOCAL_EMBED, ...extra };
  if (provider === "ollama") return { provider, model: env("EMBED_MODEL", "nomic-embed-text"), baseUrl: env("EMBED_URL", ollamaUrl()).replace(/\/+$/, ""), apiKey: env("EMBED_API_KEY", env("OLLAMA_API_KEY")), dims, ...extra };
  return { provider, model: env("EMBED_MODEL"), baseUrl: env("EMBED_URL").replace(/\/+$/, ""), apiKey: env("EMBED_API_KEY"), dims, ...extra };
}

const badReply = (label, why) => new AIError(MSG.down, { status: 502, code: "embed_bad_reply", detail: `${label}: ${why}` });
const isVector = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "number" && Number.isFinite(x));

// texts → { vectors, provider, model, dims, embedderId }. Remote providers only (local is computed in knowledge.js).
// Batches of EMBED_BATCH; every reply is checked (count, numbers, one length = EMBED_DIMS when set) or the call fails.
// background: true = indexing (429 retried 3× up to 20 s, a 5xx once); false = chat time (no retries).
// deadline / keepAlive: see post() (background indexing under a lease and a time limit).
export async function embed(texts, { background = false, config = embedConfig(), deadline = null, keepAlive = null } = {}) {
  const cfg = config;
  if (cfg.provider === "local") throw new Error("Local embeddings are computed in knowledge.js");
  const label = `embed-${cfg.provider}`;
  if (cfg.provider === "openai" && (!cfg.baseUrl || !cfg.model)) throw new AIError(MSG.config, { code: "missing_config", detail: "EMBED_PROVIDER=openai needs EMBED_URL and EMBED_MODEL" });
  const auth = cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
  const retry = { ...EMBED_RETRY[background ? "background" : "chat"], deadline, keepAlive };
  const vectors = [];
  let dims = cfg.dims;
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const input = texts.slice(i, i + EMBED_BATCH).map((t) => String(t ?? ""));
    let out;
    if (cfg.provider === "openai") {
      const data = await post(`${cfg.baseUrl}/embeddings`, { model: cfg.model, input, encoding_format: "float", ...(cfg.dims && { dimensions: cfg.dims }) }, auth, { label, ...retry });
      if (!Array.isArray(data?.data)) throw badReply(label, "no data list");
      out = [...data.data].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)).map((d) => d?.embedding);
    } else {
      const data = await post(`${cfg.baseUrl}/api/embed`, { model: cfg.model, input }, auth, { label, ...retry });
      out = data?.embeddings;
    }
    if (!Array.isArray(out) || out.length !== input.length) throw badReply(label, `${Array.isArray(out) ? out.length : "no"} vectors for ${input.length} texts`);
    for (const v of out) {
      if (!isVector(v)) throw badReply(label, "a vector is not a list of numbers");
      if (dims == null) dims = v.length;
      else if (v.length !== dims) throw badReply(label, `vector length ${v.length}, expected ${dims}${cfg.dims ? " (EMBED_DIMS)" : ""}`);
    }
    vectors.push(...out);
  }
  return { vectors, provider: cfg.provider, model: cfg.model, dims, embedderId: dims ? `${cfg.provider}:${cfg.model}:${dims}` : null };
}
