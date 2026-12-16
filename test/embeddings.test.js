// Embedding providers (docs/specs/docs-answers.md step 3): EMBED_* config, batching and order, checked replies,
// 429 / 5xx retries (background only), key never leaked, embedder ids with dims. Fake servers only, no real provider.
import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { embed, embedConfig, logAiConfig, EMBED_BATCH, MIN_REQUEST_MS } from "../lib/ai/provider.js";
import { createEmbedder, remoteEmbedder, localEmbedder } from "../lib/saas/knowledge.js";

const KEY = "sk-test-SECRET-123";
const EMBED_VARS = ["EMBED_PROVIDER", "EMBED_MODEL", "EMBED_URL", "EMBED_API_KEY", "EMBED_DIMS", "OLLAMA_API_KEY"];
const saved = Object.fromEntries(EMBED_VARS.map((k) => [k, process.env[k]]));
const setEnv = (vars) => { for (const k of EMBED_VARS) delete process.env[k]; Object.assign(process.env, vars); };
afterEach(() => { for (const k of EMBED_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

// Fake provider: each request is answered by the next scripted reply (default: a good one)
let server, url, calls = [], script = [];
const vec = (text, dims) => Array.from({ length: dims }, (_, i) => ((String(text).length + i) % 7) + 1);
before(async () => {
  server = http.createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const body = JSON.parse(raw || "{}");
    calls.push({ path: req.url, auth: req.headers.authorization, body });
    const next = script.shift() || {};
    const status = next.status || 200;
    res.writeHead(status, { "content-type": "application/json", ...(next.headers || {}) });
    if (status !== 200) return res.end(JSON.stringify({ error: next.error || "nope", echo: req.headers.authorization }));
    const dims = next.dims || body.dimensions || 4;
    if (req.url === "/v1/embeddings") {
      const data = body.input.map((t, index) => ({ index, embedding: vec(t, dims) }));
      return res.end(JSON.stringify(next.reply || { data: next.shuffle ? data.reverse() : data }));
    }
    if (req.url === "/api/embed") return res.end(JSON.stringify(next.reply || { embeddings: body.input.map((t) => vec(t, dims)) }));
    res.end("{}");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
const reset = (s = []) => { calls = []; script = s; };
const openai = (extra = {}) => setEnv({ EMBED_PROVIDER: "openai", EMBED_URL: `${url}/v1/`, EMBED_MODEL: "emb-small", EMBED_API_KEY: KEY, ...extra });

test("config: local by default; EMBED_MODEL alone still means ollama; unknown provider and bad dims are flagged", () => {
  setEnv({});
  assert.deepEqual(embedConfig(), { provider: "local", model: "hash", dims: 512 });
  assert.equal(createEmbedder(), localEmbedder);
  assert.equal(localEmbedder.id, "local:hash:512");
  setEnv({ EMBED_MODEL: "nomic-embed-text", OLLAMA_API_KEY: "ok" });
  const o = embedConfig();
  assert.equal(o.provider, "ollama"); assert.equal(o.model, "nomic-embed-text"); assert.equal(o.apiKey, "ok");
  setEnv({ EMBED_PROVIDER: "OpenAI", EMBED_URL: "https://api.example.com/v1/", EMBED_MODEL: "m", EMBED_DIMS: "768" });
  assert.deepEqual({ ...embedConfig(), apiKey: undefined }, { provider: "openai", model: "m", baseUrl: "https://api.example.com/v1", apiKey: undefined, dims: 768 });
  setEnv({ EMBED_PROVIDER: "cohere", EMBED_DIMS: "abc" });
  const u = embedConfig();
  assert.equal(u.provider, "local"); assert.equal(u.unknown, "cohere"); assert.equal(u.badDims, "abc");
});

test("openai: batches of 32 in input order, dimensions sent, bearer key, id from the returned length", async () => {
  openai({ EMBED_DIMS: "6" });
  reset([{}, { shuffle: true }, {}]);
  const texts = Array.from({ length: 70 }, (_, i) => `text number ${i}${"x".repeat(i)}`);
  const r = await embed(texts);
  assert.deepEqual(calls.map((c) => c.body.input.length), [EMBED_BATCH, EMBED_BATCH, 6]);
  assert.ok(calls.every((c) => c.path === "/v1/embeddings" && c.auth === `Bearer ${KEY}` && c.body.dimensions === 6 && c.body.model === "emb-small" && c.body.encoding_format === "float"));
  assert.equal(r.vectors.length, 70);
  assert.deepEqual(r.vectors.map((v, i) => v[0]), texts.map((t) => vec(t, 6)[0]), "order restored from data[].index");
  assert.deepEqual({ provider: r.provider, model: r.model, dims: r.dims, embedderId: r.embedderId }, { provider: "openai", model: "emb-small", dims: 6, embedderId: "openai:emb-small:6" });
});

test("ollama: /api/embed, OLLAMA_API_KEY as fallback key", async () => {
  setEnv({ EMBED_PROVIDER: "ollama", EMBED_URL: url, EMBED_MODEL: "bge-m3", OLLAMA_API_KEY: "ollama-key" });
  reset([{ dims: 5 }]);
  const r = await embed(["a", "b"]);
  assert.equal(calls[0].path, "/api/embed"); assert.equal(calls[0].auth, "Bearer ollama-key");
  assert.equal(r.embedderId, "ollama:bge-m3:5");
});

test("bad replies fail the whole call: wrong count, not numbers, mixed lengths, length ≠ EMBED_DIMS", async () => {
  openai();
  const bad = async (reply, env = {}, pattern = /./) => {
    openai(env); reset([{ reply }]);
    await assert.rejects(embed(["one", "two"]), (e) => e.code === "embed_bad_reply" && pattern.test(String(e.message)) || assert.fail(`${e.code} ${e.message}`));
  };
  await bad({ data: [{ index: 0, embedding: [1, 2] }] });
  await bad({ data: [{ index: 0, embedding: [1, "x"] }, { index: 1, embedding: [1, 2] }] });
  await bad({ data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [1, 2, 3] }] });
  await bad({ data: [{ index: 0, embedding: [1, 2] }, { index: 1, embedding: [1, 2] }] }, { EMBED_DIMS: "3" });
  await bad({ nothing: true });
});

test("429: background retries (Retry-After honoured), chat time fails at once", async () => {
  openai();
  reset([{ status: 429, headers: { "retry-after": "0.01" } }, { status: 429, headers: { "retry-after": "0.01" } }, {}]);
  assert.equal((await embed(["x"], { background: true })).vectors.length, 1);
  assert.equal(calls.length, 3);
  reset([{ status: 429, headers: { "retry-after": "0.01" } }, {}]);
  await assert.rejects(embed(["x"]), (e) => e.code === "rate_limited");
  assert.equal(calls.length, 1, "chat never retries");
});

test("5xx: background retries once, chat never", async () => {
  openai();
  reset([{ status: 503 }, {}]);
  assert.equal((await embed(["x"], { background: true })).vectors.length, 1);
  assert.equal(calls.length, 2);
  reset([{ status: 500 }, { status: 502 }, {}]);
  await assert.rejects(embed(["x"], { background: true }), (e) => e.code === "upstream");
  assert.equal(calls.length, 2, "only one 5xx retry");
  reset([{ status: 500 }, {}]);
  await assert.rejects(embed(["x"]), (e) => e.code === "upstream");
  assert.equal(calls.length, 1);
});

test("deadline: a retry wait that doesn't fit is skipped (out_of_time, deferred); keepAlive runs before each request and wait", async () => {
  openai();
  // Retry-After 20 s with 8 s left: one request, no wait, deferred with the provider's wait
  reset([{ status: 429, headers: { "retry-after": "20" } }]);
  let t = Date.now();
  let err = await embed(["a"], { background: true, deadline: Date.now() + 8000 }).catch((e) => e);
  assert.equal(err.code, "out_of_time"); assert.equal(err.deferred, true); assert.equal(err.retryInMs, 20000);
  assert.equal(calls.length, 1); assert.ok(Date.now() - t < 1500, "did not wait");
  // Less than MIN_REQUEST_MS left: nothing is sent
  reset();
  err = await embed(["a"], { background: true, deadline: Date.now() + MIN_REQUEST_MS - 100 }).catch((e) => e);
  assert.equal(err.code, "out_of_time"); assert.equal(calls.length, 0);
  // A short wait that fits: keepAlive before the request, before the wait and before the retry
  reset([{ status: 429, headers: { "retry-after": "1" } }]);
  let kept = 0;
  const r = await embed(["a"], { background: true, deadline: Date.now() + 30_000, keepAlive: async () => { kept++; } });
  assert.equal(r.vectors.length, 1); assert.equal(calls.length, 2); assert.equal(kept, 3);
  // keepAlive throwing (lease lost) stops before anything is sent
  reset();
  err = await embed(["a"], { background: true, deadline: Date.now() + 30_000, keepAlive: async () => { throw Object.assign(new Error("lease_lost"), { deferred: true }); } }).catch((e) => e);
  assert.equal(err.message, "lease_lost"); assert.equal(calls.length, 0);
});

test("the API key never appears in errors or logs, even when the provider echoes it", async () => {
  openai();
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(" "));
  try {
    for (const status of [401, 500]) {
      reset([{ status }]);
      const err = await embed(["x"]).catch((e) => e);
      assert.ok(err instanceof Error);
      assert.ok(!String(err.message).includes(KEY));
    }
    logAiConfig(() => {}, (m) => logged.push(m));
  } finally { console.error = orig; }
  assert.ok(logged.length >= 2);
  assert.ok(logged.every((l) => !l.includes(KEY)), logged.join("\n"));
});

test("startup log names the embedder and what openai is missing", () => {
  setEnv({ EMBED_PROVIDER: "openai", EMBED_URL: "https://api.example.com/v1" });
  const out = [], errs = [];
  logAiConfig((m) => out.push(m), (m) => errs.push(m));
  assert.ok(out.some((m) => /^Embeddings: openai/.test(m)));
  assert.ok(errs.some((m) => /EMBED_MODEL, EMBED_API_KEY/.test(m)), errs.join("\n"));
});

test("remote embedder: dims fixed by the first reply; a later reply of another length fails", async () => {
  openai();
  const e = remoteEmbedder(embedConfig());
  assert.equal(e.id, "openai:emb-small:?");
  reset([{ dims: 3 }]);
  const [v] = await e.embed(["hello"]);
  assert.equal(e.id, "openai:emb-small:3");
  assert.ok(Math.abs(Math.hypot(...v) - 1) < 1e-3, "vectors are normalized");
  reset([{ dims: 4 }]);
  await assert.rejects(e.embed(["again"]), (err) => err.code === "embed_bad_reply");
  assert.deepEqual(await e.embed([]), []);
});
