// Knowledge base: per-tenant sources (website crawl, help-center/docs URLs, uploaded files, Q&A snippets, MCP resources)
// -> plain text -> chunks -> embeddings, stored in the tenant's own tables. Retrieval is hybrid
// (embedding cosine + keyword overlap) so answers can cite the source they came from.
// Zero dependencies: DOCX/PDF text is extracted with node:zlib.
import { inflateRawSync, inflateSync } from "node:zlib";
import { checkUrl } from "./onboarding.js";
import { embed as aiEmbed } from "../ai/provider.js";

export class KnowledgeError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (msg, status = 422) => { throw new KnowledgeError(status, msg); };

export const TYPES = ["website", "docs", "file", "qa"];
export const SCHEDULES = { off: 0, daily: 864e5, weekly: 7 * 864e5 };
export const FILE_TYPES = { pdf: "PDF", docx: "Word", txt: "Text", md: "Markdown" };
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 100, DEFAULT_PAGES = 25, MAX_DEPTH = 3, FETCH_TIMEOUT = 10_000, MAX_PAGE_BYTES = 2 * 1024 * 1024;
const CHUNK_CHARS = 900, CHUNK_OVERLAP = 150, TOP_K = 4;

// ---- Embeddings (pluggable: local hashing by default, Ollama when EMBED_MODEL is set) ----
const STOP = new Set("a an and are as at be but by can do does for from has have how i if in into is it its me my no not of on or our so that the their them then there these they this to was we what when where which who why will with you your".split(" "));
const stem = (w) => w.replace(/(ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1") || w;
export const terms = (text) => (String(text).toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !STOP.has(w) && w.length > 1).map(stem);
const hash = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };

const DIMS = 512;
export const localEmbedder = {
  id: "local-hash-512", minScore: 0.2,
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
export function ollamaEmbedder(model = process.env.EMBED_MODEL) {
  return {
    id: `ollama:${model}`, minScore: 0.45,
    async embed(texts) {
      const out = [];
      for (let i = 0; i < texts.length; i += 32) out.push(...(await aiEmbed(texts.slice(i, i + 32), model)).map(normalize));
      return out;
    },
  };
}
const normalize = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => Math.round((x / n) * 1e4) / 1e4); };
const cosine = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

let embedder = process.env.EMBED_MODEL ? ollamaEmbedder() : localEmbedder;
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

export function deleteSource(db, id) {
  if (!db.remove("knowledgeSources", { id })) bad("Source not found", 404);
  db.remove("knowledgeChunks", { sourceId: id });
  return { deleted: true, id };
}

// ---- Sync: fetch/extract -> chunk -> embed -> replace this source's chunks ----
const running = new Map();
export function syncSource(db, id) {
  const key = `${db.tenantId}:${id}`;
  if (running.has(key)) return running.get(key);
  const p = doSync(db, id).finally(() => running.delete(key));
  running.set(key, p);
  return p;
}
async function doSync(db, id) {
  const s = db.get("knowledgeSources", { id }) || bad("Source not found", 404);
  db.update("knowledgeSources", { id }, { status: "syncing", error: null });
  try {
    let docs, warnings = [];
    if (s.type === "website" || s.type === "docs") {
      const r = await crawl(s.urls, { maxPages: s.maxPages, prefix: s.type === "docs" });
      docs = r.pages; warnings = r.errors.slice(0, 5);
    } else if (s.type === "file") docs = [{ title: s.fileName, url: null, text: s.text }];
    else if (s.type === "mcp") docs = (s.documents || []).map((d) => ({ title: d.title, url: null, text: d.text }));
    else docs = [{ title: s.question, url: null, text: `Q: ${s.question}\nA: ${s.answer}` }];

    const pieces = docs.flatMap((d) => (s.type === "qa" ? [d.text] : chunkText(d.text)).map((text, i) => ({ title: d.title, url: d.url, position: i, text })));
    const vectors = await embedder.embed(pieces.map((c) => `${c.title}\n${c.text}`));
    if (!db.get("knowledgeSources", { id })) return null; // deleted while syncing
    db.remove("knowledgeChunks", { sourceId: id });
    db.insertMany("knowledgeChunks", pieces.map((c, i) => ({ ...c, sourceId: id, sourceType: s.type, embedModel: embedder.id, vector: vectors[i] })));
    const now = new Date();
    const interval = SCHEDULES[db.get("knowledgeSources", { id }).schedule] || 0;
    db.update("knowledgeSources", { id }, { status: "ready", chunkCount: pieces.length, pageCount: docs.length, warnings, lastSyncedAt: now.toISOString(), nextSyncAt: interval ? new Date(+now + interval).toISOString() : null, error: null });
  } catch (e) {
    const interval = SCHEDULES[s.schedule] || 0;
    db.update("knowledgeSources", { id }, { status: "failed", error: e.message, nextSyncAt: interval ? new Date(Date.now() + Math.min(interval, 36e5)).toISOString() : null });
  }
  return publicSource(db.get("knowledgeSources", { id }) || s);
}

// Scheduler tick: sync every source whose nextSyncAt has passed (all tenants)
export async function runDueSyncs(store, now = Date.now()) {
  const jobs = [];
  for (const tid of store.tenantIds()) {
    const db = store.tenant(tid);
    for (const s of db.all("knowledgeSources")) if (SCHEDULES[s.schedule] && s.status !== "syncing" && s.nextSyncAt && Date.parse(s.nextSyncAt) <= now) jobs.push(syncSource(db, s.id));
  }
  return Promise.allSettled(jobs);
}
export function startScheduler(store, everyMs = 5 * 60_000) {
  const t = setInterval(() => runDueSyncs(store).catch(() => {}), everyMs);
  t.unref?.();
  return () => clearInterval(t);
}

// ---- Retrieval ----
export async function search(db, query, { k = TOP_K } = {}) {
  const q = str(query, 2000);
  const chunks = db.all("knowledgeChunks", { embedModel: embedder.id });
  if (!q || !chunks.length) return [];
  const [qv] = await embedder.embed([q]);
  const qt = [...new Set(terms(q))];
  const sources = new Map(db.all("knowledgeSources").map((s) => [s.id, s]));
  const scored = [];
  for (const c of chunks) {
    const src = sources.get(c.sourceId);
    if (!src) continue;
    const ct = new Set(terms(`${c.title} ${c.text}`));
    const kw = qt.length ? qt.filter((t) => ct.has(t)).length / qt.length : 0;
    const score = 0.6 * cosine(qv, c.vector) + 0.4 * kw;
    if (score >= embedder.minScore) scored.push({ score: Math.round(score * 1000) / 1000, chunkId: c.id, sourceId: c.sourceId, sourceName: src.name, sourceType: src.type, title: c.title, url: c.url, text: c.text });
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
  return { sources, totals: { sources: sources.length, chunks: sources.reduce((n, s) => n + (s.chunkCount || 0), 0), ready: sources.filter((s) => s.status === "ready").length, failed: sources.filter((s) => s.status === "failed").length }, embedModel: embedder.id };
}
