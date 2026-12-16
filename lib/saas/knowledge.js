// Knowledge base: per-tenant sources (website crawl, help-center/docs URLs, uploaded files, Q&A snippets, MCP resources)
// -> plain text -> chunks -> embeddings, stored in the tenant's own tables. Retrieval is hybrid
// (embedding cosine + keyword overlap) so answers can cite the source they came from.
// Zero dependencies: DOCX/PDF text is extracted with node:zlib.
import { inflateRawSync, inflateSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { checkUrl } from "./onboarding.js";
import { embed as aiEmbed, embedConfig, AIError } from "../ai/provider.js";

export class KnowledgeError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (msg, status = 422) => { throw new KnowledgeError(status, msg); };

export const TYPES = ["website", "docs", "file", "qa"];
export const SCHEDULES = { off: 0, daily: 864e5, weekly: 7 * 864e5 };
export const FILE_TYPES = { pdf: "PDF", docx: "Word", txt: "Text", md: "Markdown" };
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 100, DEFAULT_PAGES = 25, MAX_DEPTH = 3, FETCH_TIMEOUT = 10_000, MAX_PAGE_BYTES = 2 * 1024 * 1024;
const CHUNK_CHARS = 900, CHUNK_OVERLAP = 150, TOP_K = 4;

// ---- Embeddings (EMBED_PROVIDER: local hashing by default, ollama or an OpenAI-compatible API; see provider.js) ----
const STOP = new Set("a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or our so that the their them then there these they this to was we what when where which who why will with you your".split(" "));
const stem = (w) => w.replace(/(ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1") || w;
export const terms = (text) => (String(text).toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !STOP.has(w) && w.length > 1).map(stem);
// Words too common to show a question is about a page: English + Hinglish (Roman script). Dropped, with 1-letter
// tokens, before keyword matching (docs/specs/docs-answers.md §3). terms() already drops the English ones.
const HINGLISH_STOP = new Set("kaise kya kab kaha kahan kyu kyun kaun ka ki ke ko se me mein main mai hai hain ho tha thi the hota hoti hote mera meri mere tera teri tum aap hum ye yeh wo woh is us iska uska kar karo kare karna karne karte karta karein kijiye ho jaye jata jaati jate bhi aur ya to toh na nahi nahin please pls bata batao bataye".split(" "));
export const contentTerms = (text) => [...new Set(terms(text).filter((w) => !HINGLISH_STOP.has(w)))];
const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };

const DIMS = 512;
export const localEmbedder = {
  provider: "local", model: "hash", dims: DIMS, id: `local:hash:${DIMS}`, minScore: 0.2,
  async embed(texts) {
    return texts.map((t) => {
      const v = new Array(DIMS).fill(0), ws = terms(t);
      ws.forEach((w, i) => {
        const h = hash(w); v[h % DIMS] += h & 0x80000000 ? -1 : 1;
        if (i) { const b = hash(ws[i - 1] + " " + w); v[b % DIMS] += (b & 0x80000000 ? -1 : 1) * 0.5; }
      });
      return normalize(v);
    });
  },
};
// A remote embedder (ollama | openai). Its id is provider:model:dims; dims come from EMBED_DIMS or the first
// reply and are then fixed: a later reply of another length fails. opts.background: indexing (retries) vs chat.
export function remoteEmbedder(cfg) {
  const e = {
    provider: cfg.provider, model: cfg.model, dims: cfg.dims || null, minScore: 0.45,
    get id() { return `${e.provider}:${e.model}:${e.dims ?? "?"}`; },
    async embed(texts, { background = false, deadline = null, keepAlive = null } = {}) {
      if (!texts.length) return [];
      const r = await aiEmbed(texts, { background, config: cfg, deadline, keepAlive });
      if (e.dims == null) e.dims = r.dims;
      else if (r.dims !== e.dims) throw new AIError("The AI assistant is unavailable right now. Please try again in a moment.", { status: 502, code: "embed_bad_reply", detail: `${e.provider}:${e.model} returned ${r.dims} dims, expected ${e.dims}` });
      return r.vectors.map(normalize);
    },
  };
  return e;
}
export const createEmbedder = (cfg = embedConfig()) => (cfg.provider === "local" ? localEmbedder : remoteEmbedder(cfg));
// Older name, kept for callers that pass an Ollama model
export const ollamaEmbedder = (model = process.env.EMBED_MODEL) => remoteEmbedder({ ...embedConfig(), provider: "ollama", model, dims: null });
const normalize = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => Math.round((x / n) * 1e4) / 1e4); };
const cosine = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

let embedder = createEmbedder();
export const setEmbedder = (e) => { embedder = e || localEmbedder; };
// The current embedder, for other modules that rank text the same way (e.g. MCP tool selection)
export const currentEmbedder = () => embedder;
export { cosine };

// ---- Text extraction ----
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', mdash: "—", ndash: "–", hellip: "…" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENTITIES[e.toLowerCase()] ?? m);
const tidy = (s) => s.replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();

export function htmlToText(html) {
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "").trim());
  const main = /<(main|article)[\s>][\s\S]*<\/\1>/i.exec(html)?.[0] || html;
  const text = main
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|nav|header|footer|form|iframe|template)[\s>][\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/?(p|div|section|article|li|ul|ol|tr|table|h[1-6]|pre|blockquote|dt|dd)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return { title, text: tidy(decode(text)) };
}
export const htmlLinks = (html, base) => [...html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)/gi)].map((m) => { try { return new URL(decode(m[1]), base); } catch { return null; } }).filter(Boolean);

// DOCX = zip; read word/document.xml through the central directory
export function docxToText(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) bad("That Word file looks damaged.");
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = buf.readUInt16LE(eocd + 10); n > 0; n--) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28), extra = buf.readUInt16LE(p + 30), comment = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (name === "word/document.xml") {
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const raw = buf.subarray(start, start + size);
      const xml = (method === 8 ? inflateRawSync(raw) : raw).toString("utf8");
      return tidy(decode(xml.replace(/<w:tab\/>/g, " ").replace(/<\/w:p>/g, "\n").replace(/<w:br\/>/g, "\n").replace(/<[^>]+>/g, "")));
    }
    p += 46 + nameLen + extra + comment;
  }
  bad("That Word file has no document text.");
}

// PDF: inflate content streams and read text-showing operators (Tj, TJ, ', ")
export function pdfToText(buf) {
  const src = buf.toString("latin1"), out = [];
  const re = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length, end = src.indexOf("endstream", start);
    if (end < 0) break;
    let data = buf.subarray(start, end);
    if (/\/FlateDecode/.test(m[1])) { try { data = inflateSync(data); } catch { try { data = inflateRawSync(data.subarray(2)); } catch { continue; } } }
    else if (/\/Filter/.test(m[1])) continue;
    const s = data.toString("latin1");
    if (!/\bBT\b/.test(s)) continue;
    for (const [, block] of s.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)) {
      let line = "";
      for (const t of block.matchAll(/\[((?:\\.|[^\]])*)\]\s*TJ|\(((?:\\.|[^\\)])*)\)\s*(?:Tj|'|")|(T\*|Td|TD|Tm)\b/g)) {
        if (t[3]) { if (t[3] !== "Tm" || line) { out.push(line); line = ""; } continue; }
        if (t[2] !== undefined) line += pdfString(t[2]);
        else for (const [, str, num] of t[1].matchAll(/\(((?:\\.|[^\\)])*)\)|(-?\d+\.?\d*)/g)) str !== undefined ? (line += pdfString(str)) : +num < -200 && (line += " ");
      }
      out.push(line);
    }
  }
  return tidy(out.join("\n"));
}
const pdfString = (s) => s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, c) => ({ n: "\n", r: "", t: " ", b: "", f: "", "(": "(", ")": ")", "\\": "\\" }[c] ?? String.fromCharCode(parseInt(c, 8))));

export function extractFile(name, buf) {
  const ext = String(name).toLowerCase().split(".").pop();
  if (!FILE_TYPES[ext]) bad("Upload a PDF, DOCX, TXT or MD file.");
  if (buf.length > MAX_FILE_BYTES) bad(`File is too large (max ${MAX_FILE_BYTES / 1024 / 1024} MB).`, 413);
  let text;
  if (ext === "pdf") { if (buf.toString("latin1", 0, 5) !== "%PDF-") bad("That file isn't a valid PDF."); text = pdfToText(buf); }
  else if (ext === "docx") { if (buf[0] !== 0x50 || buf[1] !== 0x4b) bad("That file isn't a valid DOCX."); text = docxToText(buf); }
  else text = tidy(buf.toString("utf8").replace(/^﻿/, ""));
  if (!text || text.replace(/\s/g, "").length < 20) bad(ext === "pdf" ? "I couldn't read text from this PDF. It may be scanned images; please upload a text-based PDF or a DOCX." : "That file has no readable text.");
  return text;
}

// ---- Chunking: paragraph-aware windows with overlap ----
export function chunkText(text, size = CHUNK_CHARS, overlap = CHUNK_OVERLAP) {
  const paras = String(text).split(/\n{2,}|\n(?=[#*\-\d])/).map((p) => p.trim()).filter(Boolean);
  const out = [];
  let cur = "";
  const push = () => { if (cur.trim()) out.push(cur.trim()); cur = cur.length > overlap ? cur.slice(-overlap).replace(/^\S*\s/, "") : ""; };
  for (const p of paras) {
    if (p.length > size) {
      for (const s of p.match(/[^.!?]+[.!?]*\s*/g) || [p]) { if (cur.length + s.length > size && cur) push(); cur += s.length > size ? s.slice(0, size) : s; }
      continue;
    }
    if (cur.length + p.length + 2 > size && cur) push();
    cur += (cur ? "\n\n" : "") + p;
  }
  if (cur.trim() && (!out.length || !out.at(-1).endsWith(cur.trim()))) out.push(cur.trim());
  return out;
}

// ---- Crawler (same host; docs sources also stay under the given path) ----
async function fetchPage(url) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT);
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: "follow", headers: { "User-Agent": "CopilotKnowledgeBot/1.0", Accept: "text/html,text/plain;q=0.9" } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const type = r.headers.get("content-type") || "";
    if (!/html|text\/plain/i.test(type)) return null;
    const body = await r.text();
    return { url: r.url || url, html: body.slice(0, MAX_PAGE_BYTES), plain: !/html/i.test(type) };
  } finally { clearTimeout(timer); }
}

export async function crawl(startUrls, { maxPages = DEFAULT_PAGES, prefix = false } = {}) {
  const roots = startUrls.map((u) => new URL(u));
  const allowed = (u) => /^https?:$/.test(u.protocol) && roots.some((r) => r.host === u.host && (!prefix || u.pathname.startsWith(r.pathname.replace(/[^/]*$/, ""))))
    && !/\.(png|jpe?g|gif|svg|webp|ico|css|js|zip|pdf|docx?|xlsx?|mp4|mp3|woff2?)$/i.test(u.pathname);
  const key = (u) => `${u.host}${u.pathname.replace(/\/$/, "")}${u.search}`;
  const seen = new Set(roots.map(key)), queue = roots.map((u) => ({ url: u.toString(), depth: 0 })), pages = [], errors = [];
  while (queue.length && pages.length < maxPages) {
    const { url, depth } = queue.shift();
    try {
      const page = await fetchPage(url);
      if (!page || !allowed(new URL(page.url))) continue;
      const { title, text } = page.plain ? { title: "", text: tidy(page.html) } : htmlToText(page.html);
      if (text.length >= 40) pages.push({ url: page.url, title: title || new URL(page.url).pathname, text });
      if (page.plain || depth >= MAX_DEPTH) continue;
      for (const link of htmlLinks(page.html, page.url)) {
        link.hash = "";
        if (!allowed(link) || seen.has(key(link))) continue;
        seen.add(key(link)); queue.push({ url: link.toString(), depth: depth + 1 });
      }
    } catch (e) { errors.push(`${url}: ${e.name === "AbortError" ? "timed out" : e.message}`); }
  }
  if (!pages.length) bad(errors.length ? `I couldn't read any pages. ${errors[0]}` : "I couldn't find any readable pages at that address.", 502);
  return { pages, errors };
}

// ---- Sources ----
const str = (v, max) => String(v ?? "").trim().slice(0, max);
const publicSource = (s) => { const { text: _t, documents, ...rest } = s; return documents ? { ...rest, documentCount: documents.length } : rest; };
export const listSources = (db) => db.all("knowledgeSources").map(publicSource).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

export function createSource(db, body) {
  const type = body.type;
  if (!TYPES.includes(type)) bad("Choose a source type: website, docs, file or qa.");
  const schedule = SCHEDULES[body.schedule] !== undefined ? body.schedule : "off";
  const base = { type, status: "pending", schedule, chunkCount: 0, error: null, lastSyncedAt: null, nextSyncAt: null };
  if (type === "website" || type === "docs") {
    const raw = (Array.isArray(body.urls) ? body.urls : String(body.urls || body.url || "").split(/[\s,]+/)).map((u) => str(u, 2000)).filter(Boolean);
    if (!raw.length) bad("Enter at least one URL.");
    if (raw.length > 20) bad("Add at most 20 URLs per source.");
    const urls = [...new Set(raw.map(checkUrlSafe))];
    const maxPages = Math.min(MAX_PAGES, Math.max(1, Number(body.maxPages) || (type === "docs" ? 50 : DEFAULT_PAGES)));
    return db.insert("knowledgeSources", { ...base, name: str(body.name, 120) || new URL(urls[0]).host + (type === "docs" ? " docs" : ""), urls, maxPages });
  }
  if (type === "file") {
    const name = str(body.fileName, 200);
    const buf = Buffer.from(String(body.contentBase64 || ""), "base64");
    if (!buf.length) bad("Choose a file to upload.");
    const text = extractFile(name, buf);
    return db.insert("knowledgeSources", { ...base, schedule: "off", name: str(body.name, 120) || name, fileName: name, fileType: name.split(".").pop().toLowerCase(), fileSize: buf.length, text });
  }
  const question = str(body.question, 500), answer = str(body.answer, 5000);
  if (!question || !answer) bad("Write both a question and an answer.");
  return db.insert("knowledgeSources", { ...base, schedule: "off", name: question.slice(0, 120), question, answer });
}
// Validate (SSRF guard) but keep the trailing slash: docs crawls are scoped to the URL's path
const checkUrlSafe = (raw) => { const u = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`; checkUrl(u, "URL"); const x = new URL(u); x.hash = ""; return x.toString(); };

export function updateSource(db, id, body) {
  const s = db.get("knowledgeSources", { id }) || bad("Source not found", 404);
  const patch = {};
  if (body.name !== undefined) patch.name = str(body.name, 120) || s.name;
  if (body.schedule !== undefined && s.type !== "file" && s.type !== "qa" && s.type !== "mcp") {
    if (SCHEDULES[body.schedule] === undefined) bad("Schedule must be off, daily or weekly.");
    patch.schedule = body.schedule;
    patch.nextSyncAt = SCHEDULES[body.schedule] ? new Date(Date.parse(s.lastSyncedAt || new Date().toISOString()) + SCHEDULES[body.schedule]).toISOString() : null;
  }
  if (s.type === "qa" && (body.question !== undefined || body.answer !== undefined)) {
    patch.question = str(body.question ?? s.question, 500); patch.answer = str(body.answer ?? s.answer, 5000);
    if (!patch.question || !patch.answer) bad("Write both a question and an answer.");
    patch.name = patch.question.slice(0, 120); patch.status = "pending";
  }
  if ((s.type === "website" || s.type === "docs") && body.maxPages !== undefined) patch.maxPages = Math.min(MAX_PAGES, Math.max(1, Number(body.maxPages) || DEFAULT_PAGES));
  db.update("knowledgeSources", { id }, patch);
  return publicSource(db.get("knowledgeSources", { id }));
}

export async function deleteSource(db, id) {
  if (!db.remove("knowledgeSources", { id })) bad("Source not found", 404);
  db.remove("knowledgeChunks", { sourceId: id });
  await db.vectors?.removeBySource(id); // its vectors and its indexing lease
  return { deleted: true, id };
}

// ---- Sync (docs/specs/docs-answers.md step 4) ----
// Phase a (fetchAndChunk): fetch/extract → chunks with stable ids (sha256 of source + content), so an unchanged
//   chunk keeps its id and its vector; removed chunks and their vectors (any embedder) are deleted.
// Phase b (embedMissing): embed only the chunks with no vector under the current embedder, batch by batch,
//   within INDEX_BUDGET_MS; the next trigger continues (admin page poll, cron). Re-index needs no re-fetch.
// One worker per source across instances: a DB lease (db.leases), renewed before every batch, request and retry wait.
// A run ends within HARD_MS (under Vercel's 60 s), and the lease (LEASE_MS) outlasts it. A provider retry wait that
// doesn't fit is skipped: the source stays "indexing" with resumeAt (no failure); 3 such deferrals in a row = a failure.
// Failures: retried automatically at most 3 times (2, 10, 60 min later), then the source stays failed until
// the admin presses Re-sync. Nothing here runs during chat.
export const INDEX_BATCH = 32, LEASE_MS = 60_000, HARD_MS = 50_000, MAX_DEFERRALS = 3;
export const RETRY_GAPS_MS = [2 * 60_000, 10 * 60_000, 60 * 60_000];
const indexBudget = () => Math.min(Number(process.env.INDEX_BUDGET_MS) || 40_000, HARD_MS);
const deferredError = (code, retryInMs = 0) => Object.assign(new Error(code), { code, deferred: true, retryInMs });
const STUCK_MS = 5 * 60_000; // "syncing" this long without a worker → started again
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let flushStore = async () => {};
// The app's store.flush: chunk rows must be in Postgres before another instance can pick up the work
export const setKnowledgeFlush = (fn) => { flushStore = fn || (async () => {}); };

const sha = (t) => createHash("sha256").update(t).digest("hex");
const norm = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
export const contentHashOf = (title, text) => sha(`${norm(title)}\n${norm(text)}`);
export const chunkIdOf = (sourceId, contentHash) => sha(`${sourceId}\u0000${contentHash}`).slice(0, 32);

// Does an embedder id (provider:model:dims; the model may contain ":") belong to the current embedder?
// Unknown dims (remote, before its first reply) compare provider + model only.
export function sameEmbedder(id, emb = embedder) {
  if (!id || typeof id !== "string") return false;
  const first = id.indexOf(":"), last = id.lastIndexOf(":");
  if (first < 0 || last <= first) return false;
  const [provider, model, dims] = [id.slice(0, first), id.slice(first + 1, last), id.slice(last + 1)];
  return provider === emb.provider && model === emb.model && (emb.dims == null || String(emb.dims) === dims);
}

// Ready sources indexed by another embedder (or before step 4, with no embedderId) → needs_reindex
export function markReindex(db) {
  let n = 0;
  for (const s of db.all("knowledgeSources")) {
    if (s.status !== "ready" || sameEmbedder(s.embedderId)) continue;
    if (!db.all("knowledgeChunks", { sourceId: s.id }).length) continue;
    db.update("knowledgeSources", { id: s.id }, { status: "needs_reindex", progress: null }); n++;
  }
  return n;
}

async function fetchAndChunk(db, id) {
  const s = db.get("knowledgeSources", { id });
  let docs, warnings = [];
  if (s.type === "website" || s.type === "docs") {
    const r = await crawl(s.urls, { maxPages: s.maxPages, prefix: s.type === "docs" });
    docs = r.pages; warnings = r.errors.slice(0, 5);
  } else if (s.type === "file") docs = [{ title: s.fileName, url: null, text: s.text }];
  else if (s.type === "mcp") docs = (s.documents || []).map((d) => ({ title: d.title, url: null, text: d.text }));
  else docs = [{ title: s.question, url: null, text: `Q: ${s.question}\nA: ${s.answer}` }];
  if (!db.get("knowledgeSources", { id })) return false; // deleted while fetching

  const pieces = new Map(); // id → piece; identical chunks of one source are kept once
  for (const d of docs) (s.type === "qa" ? [d.text] : chunkText(d.text)).forEach((text, i) => {
    const contentHash = contentHashOf(d.title, text), cid = chunkIdOf(id, contentHash);
    if (!pieces.has(cid)) pieces.set(cid, { id: cid, title: d.title, url: d.url, position: i, text, contentHash });
  });
  const old = new Map(db.all("knowledgeChunks", { sourceId: id }).map(({ tenantId: _t, ...c }) => [c.id, c]));
  db.remove("knowledgeChunks", { sourceId: id });
  db.insertMany("knowledgeChunks", [...pieces.values()].map((p) => old.get(p.id) || { ...p, sourceId: id, sourceType: s.type }));
  await db.vectors?.removeOrphans(id, [...pieces.keys()]);
  const now = new Date(), interval = SCHEDULES[s.schedule] || 0;
  db.update("knowledgeSources", { id }, { status: "indexing", chunkCount: pieces.size, pageCount: docs.length, warnings, progress: { done: 0, total: pieces.size },
    lastSyncedAt: now.toISOString(), nextSyncAt: interval ? new Date(+now + interval).toISOString() : null, error: null });
  return true;
}

// → true when every chunk has a vector under the current embedder; false when the budget ran out or the lease was lost
async function embedMissing(db, id, holder, deadline, hardDeadline) {
  const emb = embedder;
  const chunks = db.all("knowledgeChunks", { sourceId: id });
  const doneIds = async () => (db.vectors
    ? db.vectors.chunkIds({ sourceId: id, embedderId: emb.id })
    : new Set(chunks.filter((c) => c.embedModel === emb.id && Array.isArray(c.vector)).map((c) => c.id)));
  let done = emb.dims == null ? new Set() : await doneIds();
  let missing = chunks.filter((c) => !done.has(c.id));
  const total = chunks.length;
  db.update("knowledgeSources", { id }, { status: "indexing", progress: { done: total - missing.length, total } });
  for (let batch = 0; missing.length; batch++) {
    // At least one batch per run, so a slow fetch or a tiny budget still makes progress
    if ((batch > 0 && Date.now() >= deadline) || !(await db.leases.renew(id, holder, LEASE_MS))) return false;
    const part = missing.slice(0, INDEX_BATCH);
    const keepAlive = async () => { if (!(await db.leases.renew(id, holder, LEASE_MS))) throw deferredError("lease_lost"); };
    const vecs = await emb.embed(part.map((c) => `${c.title}\n${c.text}`), { background: true, deadline: hardDeadline, keepAlive });
    if (!db.get("knowledgeSources", { id })) return false; // deleted meanwhile
    await keepAlive(); // never write after another worker took over
    await db.vectors?.upsert(part.map((c, j) => ({ chunkId: c.id, sourceId: id, embedProvider: emb.provider, embedModel: emb.model, dims: emb.dims,
      embedderId: emb.id, contentHash: c.contentHash || contentHashOf(c.title, c.text), embedding: vecs[j] })));
    // The in-memory search reads these until step 6 moves search to pgvector
    part.forEach((c, j) => db.update("knowledgeChunks", { id: c.id }, { vector: vecs[j], embedModel: emb.id }));
    missing = missing.slice(part.length);
    if (done.size === 0 && db.vectors && total > part.length) { done = await doneIds(); missing = missing.filter((c) => !done.has(c.id)); } // dims now known
    db.update("knowledgeSources", { id }, { progress: { done: total - missing.length, total }, deferrals: 0, resumeAt: null });
  }
  await db.vectors?.removeOtherEmbedders(id, emb.id);
  db.update("knowledgeSources", { id }, { status: "ready", embedderId: emb.id, progress: null, error: null, failures: 0, retryAt: null, failedPhase: null, deferrals: 0, resumeAt: null });
  return true;
}

function recordFailure(db, id, e, phase, now = Date.now()) {
  const s = db.get("knowledgeSources", { id });
  if (!s) return;
  const failures = (s.failures || 0) + 1, gap = RETRY_GAPS_MS[failures - 1];
  db.update("knowledgeSources", { id }, { status: "failed", error: e.message, failedPhase: phase, failures,
    retryAt: gap ? new Date(now + gap).toISOString() : null }); // past the last gap: only the admin's Re-sync
  console.warn(`[knowledge] ${phase} failed (${failures}${gap ? "" : ", no more automatic retries"}): ${e.code || e.message}`);
}

// Out of time (not a failure): resume after the provider's wait; MAX_DEFERRALS in a row count as a failure.
// A lost lease: another worker has the source, nothing to record.
function recordDeferral(db, id, e, now = Date.now()) {
  const s = db.get("knowledgeSources", { id });
  if (!s || e.code === "lease_lost") return;
  const deferrals = (s.deferrals || 0) + 1;
  if (deferrals >= MAX_DEFERRALS) {
    db.update("knowledgeSources", { id }, { deferrals: 0, resumeAt: null });
    return recordFailure(db, id, Object.assign(new Error("The embedding provider kept rate-limiting indexing. It will be retried later."), { code: "rate_limited" }), "index", now);
  }
  db.update("knowledgeSources", { id }, { deferrals, resumeAt: new Date(now + Math.max(e.retryInMs || 0, 1000)).toISOString() });
}

// One run under the source's lease. phase "fetch" = a + b, "index" = b only. → the public source (busy: true when
// another worker holds the lease)
async function run(db, id, phase, { now } = {}) {
  if (!db.get("knowledgeSources", { id })) bad("Source not found", 404);
  const holder = randomUUID();
  if (!(await db.leases.acquire(id, holder, LEASE_MS))) return { ...publicSource(db.get("knowledgeSources", { id })), busy: true };
  const start = Date.now(), deadline = start + indexBudget(), hardDeadline = start + HARD_MS;
  let step = phase;
  try {
    if (phase === "fetch") {
      db.update("knowledgeSources", { id }, { status: "syncing", syncingSince: new Date().toISOString(), error: null });
      if (!(await fetchAndChunk(db, id))) return null;
      await flushStore();
      step = "index";
    }
    await embedMissing(db, id, holder, deadline, hardDeadline);
  } catch (e) {
    if (e.deferred) recordDeferral(db, id, e, now);
    else recordFailure(db, id, e, step, now);
  } finally {
    await flushStore().catch((e) => console.warn("[knowledge] flush:", e.message));
    await db.leases.release(id, holder).catch(() => {});
  }
  const s = db.get("knowledgeSources", { id });
  return s ? publicSource(s) : null;
}

// Fetch + index. manual: the admin pressed Re-sync (resets the failure count). untilDone: keep going (other
// triggers' leases waited for) until ready or failed: setup flows that need the source now (golden, analyzer, MCP).
export async function syncSource(db, id, { manual = false, untilDone = false } = {}) {
  if (manual) db.update("knowledgeSources", { id }, { failures: 0, retryAt: null, deferrals: 0, resumeAt: null });
  let out = await run(db, id, "fetch");
  for (let rounds = 0; untilDone && rounds < 400; rounds++) {
    const s = db.get("knowledgeSources", { id });
    if (!s || ["ready", "failed"].includes(s.status) && !out?.busy) break;
    if (out?.busy) await sleep(250);
    else if (s.resumeAt) await sleep(Math.min(Math.max(Date.parse(s.resumeAt) - Date.now(), 0), 20_000));
    out = await run(db, id, out?.busy && s.status !== "indexing" && s.status !== "needs_reindex" ? "fetch" : "index");
  }
  return out;
}
// Phase b only: continue an unfinished index or a re-index
export const indexSource = (db, id, opts) => run(db, id, "index", opts);

// What a source needs now (null = nothing): resumed by the admin page poll and the cron, never by chat
function dueWork(s, now) {
  if (s.status === "indexing" || s.status === "needs_reindex") return s.resumeAt && Date.parse(s.resumeAt) > now ? null : "index";
  if (s.status === "pending") return "fetch";
  if (s.status === "syncing") return s.syncingSince && now - Date.parse(s.syncingSince) > STUCK_MS ? "fetch" : null;
  if (s.status === "failed") return s.retryAt && Date.parse(s.retryAt) <= now ? (s.failedPhase === "index" ? "index" : "fetch") : null;
  if (s.status === "ready" && SCHEDULES[s.schedule] && s.nextSyncAt && Date.parse(s.nextSyncAt) <= now) return "fetch";
  return null;
}
// One tenant: re-index check, then every due source → [promise]
export function resumeDue(db, { now = Date.now() } = {}) {
  markReindex(db);
  const jobs = [];
  for (const s of db.all("knowledgeSources")) { const w = dueWork(s, now); if (w) jobs.push(run(db, s.id, w, { now })); }
  return jobs;
}

// Scheduler / cron tick: every tenant
export async function runDueSyncs(store, now = Date.now()) {
  const jobs = [];
  for (const tid of store.tenantIds()) jobs.push(...resumeDue(store.tenant(tid), { now }));
  return Promise.allSettled(jobs);
}
export function startScheduler(store, everyMs = 5 * 60_000) {
  const t = setInterval(() => runDueSyncs(store).catch(() => {}), everyMs);
  t.unref?.();
  return () => clearInterval(t);
}

// ---- Retrieval ----
// A keyword-only hit must match at least half of the question's content words, and 2 when it has 2 or more
export const keywordCovers = (matched, total) => total > 0 && matched >= Math.max(Math.ceil(total / 2), Math.min(2, total));

export async function search(db, query, { k = TOP_K } = {}) {
  const q = str(query, 2000);
  if (!q || !db.all("knowledgeChunks").length) return [];
  // Chat time: if the provider is down, rate-limited or slow, search by keywords only (never break the chat)
  let qv = null;
  try { [qv] = await embedder.embed([q]); } catch (e) { console.warn(`[knowledge] query embedding failed (${e.code || e.name}); keyword-only search`); }
  const mode = qv ? "hybrid" : "keyword";
  // Hybrid: only chunks embedded by the current embedder. Keyword-only: every chunk, stopwords dropped, coverage rule.
  const chunks = qv ? db.all("knowledgeChunks", { embedModel: embedder.id }) : db.all("knowledgeChunks");
  const qt = qv ? [...new Set(terms(q))] : contentTerms(q);
  if (!qv && !qt.length) return [];
  const sources = new Map(db.all("knowledgeSources").map((s) => [s.id, s]));
  const scored = [];
  for (const c of chunks) {
    const src = sources.get(c.sourceId);
    if (!src) continue;
    const ct = new Set(terms(`${c.title} ${c.text}`));
    const matched = qt.filter((t) => ct.has(t)).length;
    const kw = qt.length ? matched / qt.length : 0;
    const ok = qv ? (Array.isArray(c.vector) && c.vector.length === qv.length) : keywordCovers(matched, qt.length);
    if (!ok) continue;
    const score = qv ? 0.6 * cosine(qv, c.vector) + 0.4 * kw : kw;
    if (score >= (qv ? embedder.minScore : 0.5)) scored.push({ score: Math.round(score * 1000) / 1000, mode, chunkId: c.id, sourceId: c.sourceId, sourceName: src.name, sourceType: src.type, title: c.title, url: c.url, text: c.text });
  }
  scored.sort((a, b) => b.score - a.score);
  // At most two chunks from the same page, so several sources can be cited
  const per = new Map(), out = [];
  for (const h of scored) { const kk = h.url || h.sourceId; if ((per.get(kk) || 0) >= 2) continue; per.set(kk, (per.get(kk) || 0) + 1); out.push(h); if (out.length >= k) break; }
  return out;
}

// What the agent gets: a tenant-scoped search function
export const knowledgeFor = (db) => ({ search: (q) => search(db, q), size: () => db.all("knowledgeSources").length });

export function overview(db) {
  const sources = listSources(db);
  return { sources, totals: { sources: sources.length, chunks: sources.reduce((n, s) => n + (s.chunkCount || 0), 0), ready: sources.filter((s) => s.status === "ready").length, failed: sources.filter((s) => s.status === "failed").length, indexing: sources.filter((s) => ["syncing", "indexing", "needs_reindex", "pending"].includes(s.status)).length }, embedModel: embedder.id };
}
