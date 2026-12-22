// Knowledge base: per-tenant sources (website crawl, help-center/docs URLs, uploaded files, Q&A snippets, MCP resources)
// -> plain text -> chunks -> embeddings, stored in the tenant's own tables. Retrieval is hybrid
// (embedding cosine + keyword overlap) so answers can cite the source they came from.
// Zero dependencies: DOCX/PDF text is extracted with node:zlib.
import { inflateRawSync, inflateSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { parseMcpUrl } from "../mcp/url-guard.js";
import { scanText } from "../mcp/untrusted.js";
import { knowledgeLimits } from "./plans.js";
import { THRESHOLDS } from "./knowledge-thresholds.js";
import { MAX_PAGES, DEFAULT_PAGES, tidy, decode, chunkText, htmlSections, markdownSections, newCrawlState, crawlStep } from "./knowledge-crawl.js";
export { htmlToText, htmlLinks, chunkText, htmlSections, markdownSections, parseRobots, parseSitemap } from "./knowledge-crawl.js";
import { embed as aiEmbed, embedConfig, AIError } from "../ai/provider.js";

export class KnowledgeError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (msg, status = 422) => { throw new KnowledgeError(status, msg); };

export const TYPES = ["website", "docs", "file", "qa"];
export const SCHEDULES = { off: 0, daily: 864e5, weekly: 7 * 864e5 };
export const FILE_TYPES = { pdf: "PDF", docx: "Word", txt: "Text", md: "Markdown" };
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
const TOP_K = 4;

// ---- Embeddings (EMBED_PROVIDER: local hashing by default, ollama or an OpenAI-compatible API; see provider.js) ----
const STOP = new Set("a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or our so that the their them then there these they this to was we what when where which who why will with you your".split(" "));
const stem = (w) => w.replace(/(ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1") || w;
export const terms = (text) => (String(text).toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !STOP.has(w) && w.length > 1).map(stem);
// Words too common to show a question is about a page: English + Hinglish (Roman script). Dropped, with 1-letter
// tokens, before keyword matching (docs/specs/docs-answers.md §3). terms() already drops the English ones.
const HINGLISH_STOP = new Set(("kaise kya kab kaha kahan kyu kyun kaun ka ki ke ko se me mein main mai hai hain ho tha thi the hota hoti hote mera meri mere tera teri tum aap hum ye yeh wo woh is us iska uska kar karo kare karna karne karte karta karein kijiye ho jaye jata jaati jate bhi aur ya to toh na nahi nahin please pls bata batao bataye" +
  // helper verbs (get/can/should/will/be/give/take/happen…) so keyword-only search works without the rewrite
  " milta milti milte milega milegi milenge sakta sakti sakte sake skta skte chahiye chahie chahte chahta chahti hoga hogi honge hua hui hue hoon hu hun hy raha rahi rahe rha rhe gaya gayi gaye deta deti dete dega degi dena leta leti lete lena padta padti padega lagta lagti lagega jata jati jayega").split(" "));
export const contentTerms = (text) => [...new Set(terms(text).filter((w) => !HINGLISH_STOP.has(w)))];
// Question words that say how much / how long, not what about: they never decide whether a page covers a question
const GENERIC_STOP = new Set("many much long get gets getting got take takes taking need needs needed want wants someone somebody something anyone anything there until till per about".split(" "));
const HINDI_STOP = new Set("का की के को में से है हैं और या कैसे क्या मैं मेरा मेरी मेरे यह वह ये वो पर भी नहीं तो एक हम आप कर करें करना करे कहाँ कब कौन".split(" "));
// Keyword-search terms of a question (any script): stopwords (English, Hinglish, Hindi) and words of fewer than 2
// letters dropped. Latin words of 4+ letters become a stem matched as a prefix ("create" → creat:* finds creating);
// a stem under 3 letters stays the exact word. Everything else (Devanagari, numbers) matches exactly.
export function queryTerms(text) {
  const out = new Map();
  for (const raw of String(text ?? "").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || []) {
    if (STOP.has(raw) || GENERIC_STOP.has(raw) || HINGLISH_STOP.has(raw) || HINDI_STOP.has(raw)) continue;
    if ((raw.match(/[\p{L}\p{N}]/gu) || []).length < 2) continue;
    const st = /^[a-z]{4,}$/.test(raw) ? raw.replace(/(ing|ed|es|s|e)$/, "") : null;
    const t = st && st.length >= 3 ? { word: st, prefix: true } : { word: raw, prefix: false };
    out.set(`${t.word}\u0000${t.prefix}`, t);
  }
  return [...out.values()];
}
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
// ---- Sources ----
const str = (v, max) => String(v ?? "").trim().slice(0, max);
// Admin view: no file text, MCP documents counted, crawl state reduced to its progress
const publicSource = (s) => {
  const { text: _t, documents, crawl, approvedPages: _a, ...rest } = s;
  return { ...rest, ...(documents && { documentCount: documents.length }), ...(crawl && { crawl: { pages: crawl.pages, queued: crawl.queue.length, skipped: crawl.skipped } }) };
};
const COUNTED_TYPES = ["website", "docs", "file"]; // the plan's source limit; Q&A and MCP sources don't count
// Why a source failed, in plain words for the admin panel. The stored error can hold hosts, provider or parser detail,
// so it is never shown (s.error stays in the row; the failure code is in the server log).
const EMBED_REASONS = {
  rate_limited: "The embedding service is busy or out of quota.", auth: "The embedding service isn't set up correctly. Please contact support.",
  missing_key: "The embedding service isn't set up correctly. Please contact support.", missing_config: "The embedding service isn't set up correctly. Please contact support.",
  unreachable: "The embedding service can't be reached right now.", timeout: "The embedding service took too long to answer.",
  upstream: "The embedding service can't be reached right now.", embed_bad_reply: "The embedding service sent an answer we couldn't use.",
};
export function failedReason(s) {
  if (s.status !== "failed") return null;
  if (s.failedPhase === "limit") return s.error; // our own text (limitError): the plan's limit and what is left
  if (s.failedPhase === "index" && EMBED_REASONS[s.errorCode]) return EMBED_REASONS[s.errorCode];
  if (s.errorCode === "robots") return "We couldn't read the site's robots.txt, so nothing was crawled.";
  if (s.errorCode === "no_pages") return "No readable pages were found at that address. They may be blocked by robots.txt, behind a login, or empty.";
  if (s.errorCode === "unreachable_site") return "The site couldn't be reached, or it refused to show its pages.";
  return "Indexing failed. Try Re-sync; if it keeps failing, contact support.";
}
// What the admin routes return for a source: the plain reason instead of the raw error, and whether its embedder is current
export const adminSource = (s) => {
  if (!s) return s;
  const { error: _e, errorCode: _c, ...rest } = s;
  return { ...rest, failedReason: failedReason(s), embedderCurrent: s.embedderId ? s.embedderId === embedder.id : null };
};
export const listSources = (db) => db.all("knowledgeSources").map(publicSource).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

// answersKey: the unanswered question (analytics questionKey) a Q&A was added for; set by the server route, never from body
export function createSource(db, body, { answersKey = null } = {}) {
  const type = body.type;
  if (!TYPES.includes(type)) bad("Choose a source type: website, docs, file or qa.");
  const schedule = SCHEDULES[body.schedule] !== undefined ? body.schedule : "off";
  const base = { type, status: "pending", schedule, chunkCount: 0, error: null, lastSyncedAt: null, nextSyncAt: null };
  if (COUNTED_TYPES.includes(type)) {
    const { sources } = knowledgeLimits(db.info());
    if (db.all("knowledgeSources").filter((x) => COUNTED_TYPES.includes(x.type)).length >= sources)
      bad(`Your plan allows ${sources} knowledge sources (websites, docs and files). Delete one, or ask us to raise the limit.`);
  }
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
  return db.insert("knowledgeSources", { ...base, schedule: "off", name: question.slice(0, 120), question, answer, ...(answersKey && { answersKey }) });
}
// Validate with the SSRF guard (the same policy as the crawl's fetches) but keep the trailing slash: docs crawls are
// scoped to the URL's path. Local addresses only with ALLOW_LOCAL_MCP=true outside production.
const checkUrlSafe = (raw) => {
  const u = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let x; try { x = new URL(u); } catch { bad(`${raw}: enter a full http(s) URL.`); }
  x.hash = "";
  try { parseMcpUrl(x.toString()); } catch (e) {
    bad(`${raw}: ${String(e.message).replace(/^Server URL/, "the URL").replace(/Local MCP servers are blocked\..*$/, "local addresses are blocked (set ALLOW_LOCAL_MCP=true in development).")}`);
  }
  return x.toString();
};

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

// The admin's decision on a flagged page: ok = a false positive, its sentences are kept from the next sync on. Tied to
// the page's content hash: a changed page is scanned (and flagged) again. Owner only (checked by the route); who and
// when are kept on the page and in the audit log (kind "knowledge-flag").
export function markPageOk(db, id, key, ok = true, actor = {}) {
  const s = db.get("knowledgeSources", { id }) || bad("Source not found", 404);
  const page = (s.flaggedPages || []).find((p) => p.key === key) || bad("That page isn't flagged on this source.", 404);
  const approvedPages = { ...(s.approvedPages || {}) };
  if (ok) approvedPages[key] = page.pageHash; else delete approvedPages[key];
  const at = new Date().toISOString(), by = { id: actor.adminId || null, email: actor.email || null };
  db.update("knowledgeSources", { id }, { approvedPages, flaggedPages: s.flaggedPages.map((p) => (p.key === key ? { ...p, approved: !!ok, decidedBy: by, decidedAt: at } : p)) });
  db.insert("auditLog", { time: at, kind: "knowledge-flag", action: ok ? "mark_ok" : "undo_ok", actor: by.id, actorEmail: by.email, target: id, targetLabel: page.url || page.title,
    source: s.name, status: "success", changes: { approved: { from: !!page.approved, to: !!ok }, flags: page.flags, pageHash: page.pageHash } });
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

const sectionOf = (path) => (path || []).join(" › ");
// The text a chunk is embedded as (title › section, then the passage)
export const embedTextOf = (c) => `${c.title}${c.section ? ` › ${c.section}` : ""}\n${c.text}`;
const MAX_FLAGGED = 20;

// Pages → chunk pieces. Each chunk of an untrusted source (not Q&A) is scanned: instruction-like sentences are
// stripped and the chunk marked suspicious, unless the admin marked that page (at this content hash) OK.
function piecesOf(s, id, pages) {
  const pieces = new Map(), flagged = [];
  for (const page of pages) {
    const approved = !!page.pageHash && s.approvedPages?.[page.key] === page.pageHash;
    const flags = new Set();
    page.sections.forEach((sec, si) => {
      const section = sectionOf(sec.path), url = page.url ? (sec.anchor ? `${page.url}#${encodeURIComponent(sec.anchor)}` : page.url) : null;
      (s.type === "qa" ? [sec.text] : chunkText(sec.text)).forEach((raw, i) => {
        let text = raw, chunkFlags = [];
        if (s.type !== "qa") { const r = scanText(raw, { docs: true }); chunkFlags = r.flags; if (chunkFlags.length && !approved) text = r.text; }
        chunkFlags.forEach((f) => flags.add(f));
        const contentHash = contentHashOf(`${page.title}\n${section}`, text), cid = chunkIdOf(id, contentHash);
        if (!pieces.has(cid)) pieces.set(cid, { id: cid, title: page.title, section: section || null, url, position: si * 1000 + i, text, contentHash,
          ...(chunkFlags.length && { flags: chunkFlags, suspicious: !approved }) });
      });
    });
    if (flags.size) {
      const prev = approved ? (s.flaggedPages || []).find((f) => f.key === page.key) : null;
      flagged.push({ key: page.key, url: page.url, title: page.title, flags: [...flags], pageHash: page.pageHash, approved,
        ...(prev?.decidedAt && { decidedBy: prev.decidedBy, decidedAt: prev.decidedAt }) });
    }
  }
  return { pieces, flagged };
}

// Room left under the company's chunk limit for this source (other sources' chunks count against it)
const chunkRoom = (db, id) => knowledgeLimits(db.info()).chunks - db.all("knowledgeChunks").filter((c) => c.sourceId !== id).length;
const limitError = (n, room, limit) => Object.assign(new KnowledgeError(422,
  `This source needs ${n.toLocaleString("en")}+ passages, but only ${Math.max(room, 0).toLocaleString("en")} are left of your plan's ${limit.toLocaleString("en")}-passage limit. Nothing was cut: remove pages or other sources, or ask us to raise the limit.`), { code: "limit", noRetry: true, count: n });

// Finish the fetch phase: only `keep` chunks stay (old rows re-used, so their vectors are too) → status indexing
async function finishFetch(db, id, keep, { pageCount, warnings, flagged, skipped = null }) {
  const s = db.get("knowledgeSources", { id });
  db.remove("knowledgeChunks", { sourceId: id });
  db.insertMany("knowledgeChunks", [...keep.values()].map(({ tenantId: _t, ...c }) => ({ ...c, sourceId: id, sourceType: s.type })));
  await db.vectors?.removeOrphans(id, [...keep.keys()]);
  // Approvals of pages that changed (or are no longer flagged) lapse
  const approvedPages = Object.fromEntries(flagged.filter((f) => f.approved).map((f) => [f.key, f.pageHash]));
  const now = new Date(), interval = SCHEDULES[s.schedule] || 0;
  db.update("knowledgeSources", { id }, { status: "indexing", chunkCount: keep.size, pageCount, warnings, skipped, crawl: null, approvedPages,
    flaggedPages: flagged.slice(0, MAX_FLAGGED), flaggedCount: flagged.length, progress: { done: 0, total: keep.size },
    lastSyncedAt: now.toISOString(), nextSyncAt: interval ? new Date(+now + interval).toISOString() : null, error: null });
}

// Fetch phase. Files, Q&A and MCP documents in one go; websites / docs crawled in resumable steps (state on the
// source as `crawl`), new chunks added as they come, old ones kept until the crawl ends (search never sees a half
// source). → "done" | "more" (crawl continues on the next trigger) | false (source deleted)
async function fetchAndChunk(db, id, { deadline, keepAlive }) {
  let s = db.get("knowledgeSources", { id });
  const { chunks: limit } = knowledgeLimits(db.info());
  if (s.type !== "website" && s.type !== "docs") {
    const pages = s.type === "file" ? [{ key: `file:${s.fileName}`, url: null, title: s.fileName, pageHash: sha(s.text || "").slice(0, 32),
      sections: s.fileType === "md" ? markdownSections(s.text) : [{ path: [], anchor: null, text: s.text }] }]
      : s.type === "mcp" ? (s.documents || []).map((d) => ({ key: `mcp:${d.title}`, url: null, title: d.title, pageHash: sha(d.text || "").slice(0, 32), sections: [{ path: [], anchor: null, text: d.text }] }))
      : [{ key: "qa", url: null, title: s.question, pageHash: null, sections: [{ path: [], anchor: null, text: `Q: ${s.question}\nA: ${s.answer}` }] }];
    const { pieces, flagged } = piecesOf(s, id, pages);
    const room = chunkRoom(db, id);
    if (pieces.size > room) throw limitError(pieces.size, room, limit);
    const old = new Map(db.all("knowledgeChunks", { sourceId: id }).map((c) => [c.id, c]));
    await finishFetch(db, id, new Map([...pieces].map(([k, p]) => [k, old.get(k) || p])), { pageCount: pages.length, warnings: [], flagged });
    return "done";
  }

  const state = s.crawl || { ...newCrawlState(s.urls, { maxPages: s.maxPages, prefix: s.type === "docs" }), chunkIds: [], newIds: [], flagged: [] };
  const { pages, done } = await crawlStep(state, { deadline, keepAlive });
  s = db.get("knowledgeSources", { id });
  if (!s) return false; // deleted while fetching
  const { pieces, flagged } = piecesOf(s, id, pages.map((p) => ({ ...p, key: p.url })));
  const have = new Set(db.all("knowledgeChunks", { sourceId: id }).map((c) => c.id)), ids = new Set(state.chunkIds);
  const fresh = [...pieces.values()].filter((p) => !have.has(p.id));
  for (const p of pieces.values()) ids.add(p.id);
  state.chunkIds = [...ids];
  state.flagged.push(...flagged);
  const room = chunkRoom(db, id);
  if (ids.size > room) {
    // Over the limit: drop what this crawl added, keep the source as it was
    for (const cid of state.newIds) db.remove("knowledgeChunks", { id: cid, sourceId: id });
    db.update("knowledgeSources", { id }, { crawl: null });
    throw limitError(ids.size, room, limit);
  }
  db.insertMany("knowledgeChunks", fresh.map((p) => ({ ...p, sourceId: id, sourceType: s.type })));
  state.newIds.push(...fresh.map((p) => p.id));
  if (!done) {
    db.update("knowledgeSources", { id }, { status: "syncing", crawl: state, progress: { phase: "crawl", pages: state.pages } });
    return "more";
  }
  if (!state.pages) {
    db.update("knowledgeSources", { id }, { crawl: null });
    throw Object.assign(new KnowledgeError(502, state.errors.length ? `I couldn't read any pages. ${state.errors[0]}` : "I couldn't find any readable pages at that address."),
      { code: state.errors.length ? "unreachable_site" : "no_pages" });
  }
  const keepIds = new Set(state.chunkIds);
  const keep = new Map(db.all("knowledgeChunks", { sourceId: id }).filter((c) => keepIds.has(c.id)).map((c) => [c.id, c]));
  await finishFetch(db, id, keep, { pageCount: state.pages, warnings: state.errors.slice(0, 5), flagged: state.flagged, skipped: state.skipped });
  return "done";
}

// → true when every chunk has a vector under the current embedder; false when the budget ran out or the lease was lost
async function embedMissing(db, id, holder, deadline, hardDeadline) {
  const emb = embedder;
  const chunks = db.all("knowledgeChunks", { sourceId: id });
  if (!db.vectors) bad("Knowledge indexing needs the Postgres vector store", 503);
  const doneIds = () => db.vectors.chunkIds({ sourceId: id, embedderId: emb.id });
  let done = emb.dims == null ? new Set() : await doneIds();
  let missing = chunks.filter((c) => !done.has(c.id));
  const total = chunks.length;
  db.update("knowledgeSources", { id }, { status: "indexing", progress: { done: total - missing.length, total } });
  for (let batch = 0; missing.length; batch++) {
    // At least one batch per run, so a slow fetch or a tiny budget still makes progress
    if ((batch > 0 && Date.now() >= deadline) || !(await db.leases.renew(id, holder, LEASE_MS))) return false;
    const part = missing.slice(0, INDEX_BATCH);
    const keepAlive = async () => { if (!(await db.leases.renew(id, holder, LEASE_MS))) throw deferredError("lease_lost"); };
    const vecs = await emb.embed(part.map(embedTextOf), { background: true, deadline: hardDeadline, keepAlive });
    if (!db.get("knowledgeSources", { id })) return false; // deleted meanwhile
    await keepAlive(); // never write after another worker took over
    await db.vectors?.upsert(part.map((c, j) => ({ chunkId: c.id, sourceId: id, embedProvider: emb.provider, embedModel: emb.model, dims: emb.dims,
      embedderId: emb.id, contentHash: c.contentHash || contentHashOf(c.title, c.text), embedding: vecs[j] })));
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
  const failures = (s.failures || 0) + 1, gap = e.noRetry ? null : RETRY_GAPS_MS[failures - 1]; // a limit: retrying can't help
  db.update("knowledgeSources", { id }, { status: "failed", error: e.message, errorCode: e.code || null, failedPhase: e.code === "limit" ? "limit" : phase, failures,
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
      // The crawl runs under the same lease as indexing: renewed before every page, lost → stop without writing
      const keepAlive = async () => { if (!(await db.leases.renew(id, holder, LEASE_MS))) throw deferredError("lease_lost"); };
      if (!db.get("knowledgeSources", { id }).crawl) db.update("knowledgeSources", { id }, { status: "syncing", syncingSince: new Date().toISOString(), error: null });
      const r = await fetchAndChunk(db, id, { deadline, keepAlive });
      if (!r) return null;
      if (r === "more") { const s = db.get("knowledgeSources", { id }); return s ? publicSource(s) : null; }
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
    out = await run(db, id, ["indexing", "needs_reindex"].includes(s.status) ? "index" : "fetch");
  }
  return out;
}
// Phase b only: continue an unfinished index or a re-index
export const indexSource = (db, id, opts) => run(db, id, "index", opts);

// What a source needs now (null = nothing): resumed by the admin page poll and the cron, never by chat
function dueWork(s, now) {
  if (s.status === "indexing" || s.status === "needs_reindex") return s.resumeAt && Date.parse(s.resumeAt) > now ? null : "index";
  if (s.status === "pending") return "fetch";
  if (s.status === "syncing" && s.crawl) return "fetch";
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
// Words alone show that a page covers a question only when every content word is on it (one may be missing from 5 or
// more). A missing word is often the point of the question: "restore a contact I deleted" is not on "Deleting a contact"
export const keywordCovers = (matched, total) => total > 0 && matched >= (total >= 5 ? total - 1 : total);

// Thresholds per embedder id, measured by `npm run docs:calibrate` (knowledge-thresholds.js). An embedder without
// measured values gets strict defaults (and one warning). Tests pin their own with setSearchThresholds.
const STRICT = { minScore: 0.8, rankFloor: 0.1 };
// The chat's gate is only a very low floor (measured too): it drops clearly unrelated pages, and the answerability
// check (copilot/answer-check.js) decides. Unmeasured embedder: only the word part can drop a page.
const OPEN_FLOOR = { similarity: 0, coverage: 0.3 };
let pinned = null;
const warned = new Set();
export const setSearchThresholds = (t) => { pinned = t || null; };
export function thresholdsFor(id = embedder.id) {
  const m = THRESHOLDS[id], floor = m?.floor || OPEN_FLOOR;
  if (pinned) return { floor, ...pinned, from: "pinned" };
  if (m) return { minScore: m.minScore, rankFloor: m.rankFloor, floor, from: "calibrated" };
  if (!warned.has(id)) { warned.add(id); console.warn(`[knowledge] no calibrated threshold for ${id}; using strict defaults. Run npm run docs:calibrate`); }
  return { ...STRICT, floor, from: "default" };
}
const RRF_K = 60, LIST_K = 20, EXCERPT_CHARS = 4000;
const r3 = (x) => (x == null ? null : Math.round(x * 1000) / 1000);

// Hybrid search in Postgres (docs/specs/docs-answers.md §3). Queries: the user's words + rewrite (English, from the
// intent call). Lists: vector top 20 per query (current embedder only) and keyword top 20 per query (tsv, stopwords
// dropped, stem prefixes); merged by reciprocal rank fusion (k = 60). Every hit must pass the gate on its own:
// similarity ≥ minScore, or ts_rank ≥ rankFloor with the question's content words covered (keywordCovers). Then at
// most 2 chunks per page, k hits, 4,000 excerpt characters. Keyword search covers every live chunk, so sources being
// re-indexed (or re-crawled) stay findable. Query embedding failure → keyword lists only (chat never breaks).
// gate: "floor" (the chat, before the answerability check): similarity ≥ floor.similarity or a share of the question's
// content words ≥ floor.coverage; the same caps.
// gate: false (calibration) → every candidate with its raw scores, no caps.
// trace: [] (admin test question) → filled, best first, with the candidates left out and why (missReason).
export async function search(db, query, { rewrite = null, k = TOP_K, gate = true, trace = null } = {}) {
  const queries = [...new Set([str(query, 2000), str(rewrite, 2000)].filter(Boolean))];
  if (!queries.length || !db.vectors || !db.all("knowledgeChunks").length) return [];
  const th = thresholdsFor();
  const lists = [];
  let vectors = null;
  try { vectors = await embedder.embed(queries); } catch (e) { console.warn(`[knowledge] query embedding failed (${e.code || e.name}); keyword-only search`); }
  if (vectors) {
    try { for (const v of vectors) lists.push({ kind: "vector", rows: await db.vectors.search({ embedderId: embedder.id, vector: v, k: LIST_K }) }); }
    catch (e) { vectors = null; console.warn(`[knowledge] vector search failed (${e.code || e.name}); keyword-only search`); }
  }
  for (const q of queries) {
    const t = queryTerms(q);
    if (t.length) lists.push({ kind: "keyword", total: t.length, rows: await db.vectors.keywordSearch({ terms: t, k: LIST_K }) });
  }
  const hits = new Map();
  for (const l of lists) l.rows.forEach((r, i) => {
    const h = hits.get(r.chunkId) || { chunkId: r.chunkId, fused: 0, similarity: null, kw: [] };
    h.fused += 1 / (RRF_K + i + 1);
    if (l.kind === "vector") h.similarity = Math.max(h.similarity ?? -1, r.similarity);
    else h.kw.push({ rank: r.rank, matched: r.matched, total: l.total });
    hits.set(r.chunkId, h);
  });
  const sources = new Map(db.all("knowledgeSources").map((x) => [x.id, x]));
  const ranked = [...hits.values()].sort((a, b) => b.fused - a.fused || a.chunkId.localeCompare(b.chunkId));
  const out = [], perPage = new Map();
  let chars = 0, full = false;
  for (const h of ranked) {
    const passVector = h.similarity != null && h.similarity >= (gate === "floor" ? th.floor.similarity : th.minScore);
    const passKeyword = h.kw.some((e) => (gate === "floor" ? e.matched / e.total >= th.floor.coverage : e.rank >= th.rankFloor && keywordCovers(e.matched, e.total)));
    if (gate && !passVector && !passKeyword && !trace) continue;
    const c = db.get("knowledgeChunks", { id: h.chunkId }), src = c && sources.get(c.sourceId);
    if (!src) continue; // deleted since the last flush
    const best = h.kw.reduce((a, e) => (!a || e.matched / e.total > a.matched / a.total ? e : a), null);
    const hit = { chunkId: c.id, sourceId: c.sourceId, sourceName: src.name, sourceType: src.type, title: c.title, section: c.section || null, url: c.url || null, fileName: src.type === "file" ? src.fileName || null : null,
      text: c.text, mode: h.similarity != null ? "hybrid" : "keyword", similarity: r3(h.similarity), rank: r3(best?.rank ?? null),
      coverage: best ? r3(best.matched / best.total) : null, fused: Math.round(h.fused * 1e5) / 1e5, score: r3(h.similarity ?? (best ? best.matched / best.total : 0)) };
    if (!gate) { out.push({ ...hit, kw: h.kw }); continue; }
    const leaveOut = (missReason) => trace?.push({ ...hit, missReason });
    if (!passVector && !passKeyword) { leaveOut(gate === "floor" ? "floor" : !h.kw.length ? "similarity" : h.kw.some((e) => keywordCovers(e.matched, e.total)) ? "rank" : "coverage"); continue; }
    if (full) { leaveOut("limit"); continue; }
    if (trace) hit.passedBy = passVector ? "similarity" : "keyword";
    const page = (c.url || "").replace(/#.*$/, "") || `${c.sourceId}\u0000${c.title}`;
    if ((perPage.get(page) || 0) >= 2) { leaveOut("page_limit"); continue; }
    if (out.length && chars + c.text.length > EXCERPT_CHARS) { if (!trace) break; full = true; leaveOut("limit"); continue; }
    perPage.set(page, (perPage.get(page) || 0) + 1);
    chars += Math.min(c.text.length, EXCERPT_CHARS);
    out.push({ ...hit, text: c.text.slice(0, EXCERPT_CHARS) });
    if (out.length >= k) { if (!trace) break; full = true; }
  }
  return out;
}

export const knowledgeFor = (db) => ({ search: (q, { rewrite = null } = {}) => search(db, q, { rewrite, gate: "floor" }), size: () => db.all("knowledgeSources").length });

export function overview(db) {
  const sources = listSources(db).map(adminSource);
  return { sources, totals: { sources: sources.length, chunks: sources.reduce((n, s) => n + (s.chunkCount || 0), 0), ready: sources.filter((s) => s.status === "ready").length, failed: sources.filter((s) => s.status === "failed").length, indexing: sources.filter((s) => ["syncing", "indexing", "needs_reindex", "pending"].includes(s.status)).length }, embedModel: embedder.id };
}
