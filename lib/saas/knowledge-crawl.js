// Website / docs crawl for the knowledge base (docs/specs/docs-answers.md step 5): SSRF-guarded fetch with every
// redirect hop re-checked, robots.txt, sitemap seeding, login-page skip, a resumable queue (state saved on the
// source), boilerplate lines, and heading-aware sections (title › section path, #anchor). No database access here.
import { createHash } from "node:crypto";
import { createGuardedFetch } from "../mcp/guarded-fetch.js";

export const MAX_PAGES = 100, DEFAULT_PAGES = 25, MAX_DEPTH = 3, FETCH_TIMEOUT = 10_000, MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const CHUNK_CHARS = 900, CHUNK_OVERLAP = 150;
const MAX_REDIRECTS = 5, BOILERPLATE_SAMPLE = 20, MIN_PAGE_TIME_MS = 1500;
export const USER_AGENT = "CopilotKnowledgeBot/1.0";
const sha = (t) => createHash("sha256").update(t).digest("hex");

// ---- HTML → text ----
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', mdash: "—", ndash: "–", hellip: "…" };
export const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENTITIES[e.toLowerCase()] ?? m);
export const tidy = (s) => s.replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
const STRIP = /<(script|style|noscript|svg|nav|header|footer|form|iframe|template)[\s>][\s\S]*?<\/\1>/gi;
const fragmentText = (html) => tidy(decode(html
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(STRIP, " ")
  .replace(/<(br|hr)\s*\/?>/gi, "\n")
  .replace(/<\/?(p|div|section|article|li|ul|ol|tr|table|h[1-6]|pre|blockquote|dt|dd)[^>]*>/gi, "\n")
  .replace(/<[^>]+>/g, " ")));
const titleOf = (html) => decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || "").trim());
const mainOf = (html) => /<(main|article)[\s>][\s\S]*<\/\1>/i.exec(html)?.[0] || /<body[\s>][\s\S]*<\/body>/i.exec(html)?.[0] || html;

export function htmlToText(html) {
  return { title: titleOf(html), text: fragmentText(mainOf(html)) };
}
export const htmlLinks = (html, base) => [...html.matchAll(/<a\s[^>]*href\s*=\s*["']([^"'#]+)/gi)].map((m) => { try { return new URL(decode(m[1]), base); } catch { return null; } }).filter(Boolean);

// Sections split at h1–h3: [{ path: ["Billing", "Invoices"], anchor, text }]. A first h1 equal to the title is
// not repeated in the path.
export function htmlSections(html) {
  const title = titleOf(html);
  const main = mainOf(html).replace(/<!--[\s\S]*?-->/g, "").replace(STRIP, " ");
  const parts = main.split(/(<h[1-3]\b[^>]*>[\s\S]*?<\/h[1-3]>)/i);
  const sections = [], stack = [];
  let cur = { path: [], anchor: null, html: "" };
  const close = () => { const text = fragmentText(cur.html); if (text) sections.push({ path: cur.path, anchor: cur.anchor, text }); };
  for (const part of parts) {
    const h = /^<h([1-3])\b([^>]*)>([\s\S]*?)<\/h[1-3]>$/i.exec(part);
    if (!h) { cur.html += part; continue; }
    close();
    const level = Number(h[1]), heading = fragmentText(h[3]).replace(/\s+/g, " ");
    const anchor = /\bid\s*=\s*["']([^"']+)/i.exec(h[2])?.[1] || /<a\s[^>]*(?:id|name)\s*=\s*["']([^"']+)/i.exec(h[3])?.[1] || null;
    while (stack.length && stack.at(-1).level >= level) stack.pop();
    if (heading && !(level === 1 && !stack.length && heading.toLowerCase() === title.toLowerCase())) stack.push({ level, heading });
    cur = { path: stack.map((x) => x.heading), anchor, html: "" };
  }
  close();
  return { title: title || stack[0]?.heading || "", sections };
}

// Markdown sections at #, ## and ### headings (uploaded .md files)
export function markdownSections(text) {
  const sections = [], stack = [];
  let cur = { path: [], anchor: null, lines: [] };
  const close = () => { const t = tidy(cur.lines.join("\n")); if (t) sections.push({ path: cur.path, anchor: null, text: t }); };
  for (const line of String(text).split("\n")) {
    const h = /^(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!h) { cur.lines.push(line); continue; }
    close();
    const level = h[1].length;
    while (stack.length && stack.at(-1).level >= level) stack.pop();
    stack.push({ level, heading: h[2] });
    cur = { path: stack.map((x) => x.heading), anchor: null, lines: [] };
  }
  close();
  return sections;
}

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

// ---- Boilerplate: a line on more than half the pages (at least 4 pages) ----
const lineKey = (l) => sha(l.trim().toLowerCase()).slice(0, 16);
export function boilerplateOf(pages) {
  if (pages.length < 4) return [];
  const counts = new Map();
  for (const p of pages) for (const k of new Set(p.sections.flatMap((s) => s.text.split("\n")).filter((l) => l.trim().length > 2).map(lineKey))) counts.set(k, (counts.get(k) || 0) + 1);
  return [...counts].filter(([, n]) => n > pages.length / 2).map(([k]) => k).slice(0, 300);
}
export function dropBoilerplate(sections, keys) {
  if (!keys?.length) return sections;
  const set = new Set(keys);
  return sections.map((s) => ({ ...s, text: tidy(s.text.split("\n").filter((l) => !set.has(lineKey(l))).join("\n")) })).filter((s) => s.text);
}

// ---- robots.txt ----
// → { allows(path), sitemaps }. Group for our user agent, else "*"; longest match wins, Allow wins a tie.
export function parseRobots(text, ua = USER_AGENT) {
  const groups = [], sitemaps = [];
  let cur = null, lastWasAgent = false;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const [key, value] = [m[1].toLowerCase(), m[2].trim()];
    if (key === "sitemap") { if (value) sitemaps.push(value); continue; }
    if (key === "user-agent") {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(value.toLowerCase()); lastWasAgent = true; continue;
    }
    lastWasAgent = false;
    if (cur && (key === "allow" || key === "disallow")) cur.rules.push({ allow: key === "allow", path: value });
  }
  const name = ua.toLowerCase().split("/")[0];
  const group = groups.find((g) => g.agents.some((a) => a !== "*" && name.includes(a))) || groups.find((g) => g.agents.includes("*"));
  const rules = (group?.rules || []).filter((r) => r.path);
  const toRe = (p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$")}`);
  const compiled = rules.map((r) => ({ ...r, re: toRe(r.path), len: r.path.length }));
  return {
    sitemaps,
    allows(path) {
      let best = null;
      for (const r of compiled) if (r.re.test(path) && (!best || r.len > best.len || (r.len === best.len && r.allow))) best = r;
      return !best || best.allow;
    },
  };
}

// ---- sitemap.xml ----
export function parseSitemap(xml) {
  const locs = [...String(xml).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1]));
  return /<sitemapindex[\s>]/i.test(xml) ? { urls: [], sitemaps: locs } : { urls: locs, sitemaps: [] };
}

// ---- Login pages ----
const LOGIN_PATH = /\/(log-?in|sign-?in|signon|auth|sso|account\/login|users\/sign_in)(\/|$|\?)/i;
export const isLoginPage = (html, url) => LOGIN_PATH.test(new URL(url).pathname + new URL(url).search) || /<input\b[^>]*type\s*=\s*["']?password/i.test(html);

// ---- Fetching ----
// guard: url-guard options (production / env / lookup); fetchImpl: injected in tests. One GET with redirects
// followed by hand (≤ 5), each hop checked by check(url) (host / prefix scope) and by the SSRF guard.
// → { status, url, type, body } | { skipped: "login" | "redirect" | "type" }
export async function fetchPage(url, { guard = {}, check = () => true, deadline = Infinity, fetchImpl, accept = "text/html,text/plain;q=0.9" } = {}) {
  const fetcher = fetchImpl || createGuardedFetch({ guard, maxBytes: MAX_PAGE_BYTES });
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const timeout = Math.max(500, Math.min(FETCH_TIMEOUT, deadline - Date.now()));
    const r = await fetcher(current, { method: "GET", headers: { "User-Agent": USER_AGENT, Accept: accept }, signal: AbortSignal.timeout(timeout) });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
      await r.body?.cancel().catch(() => {});
      const next = new URL(r.headers.get("location"), current);
      if (LOGIN_PATH.test(next.pathname)) return { skipped: "login", url: next.toString() };
      if (!check(next)) return { skipped: "redirect", url: next.toString() };
      current = next.toString();
      continue;
    }
    if (r.status === 401 || r.status === 403) { await r.body?.cancel().catch(() => {}); return { skipped: "login", url: current }; }
    const type = r.headers.get("content-type") || "";
    if (r.status >= 200 && r.status < 300 && !/html|text\/plain|xml/i.test(type)) { await r.body?.cancel().catch(() => {}); return { skipped: "type", url: current }; }
    const body = await r.text();
    return { status: r.status, url: current, type, body: body.slice(0, MAX_PAGE_BYTES) };
  }
  return { skipped: "redirect", url: current };
}

const blockedMessage = (e) => (e?.code === "EMCPBLOCKED" ? "blocked: not a public address" : e?.code === "EMCPTOOLARGE" ? "page larger than 2 MB" : e?.name === "TimeoutError" || e?.name === "AbortError" ? "timed out" : e?.message || String(e));

// ---- Resumable crawl ----
// State (JSON, saved on the source between runs): { roots, prefix, maxPages, queue: [{ url, depth }], seen: [key],
// robots: { host: text | "" }, pages: n, boilerplate: [lineKey] | null, skipped: { login, robots, redirect }, errors: [] }
const keyOf = (u) => `${u.host}${u.pathname.replace(/\/$/, "")}${u.search}`;
const ASSET = /\.(png|jpe?g|gif|svg|webp|ico|css|js|zip|pdf|docx?|xlsx?|mp4|mp3|woff2?|xml)$/i;
export function scopeOf(state) {
  const roots = state.roots.map((u) => new URL(u));
  return (u) => /^https?:$/.test(u.protocol) && roots.some((r) => r.host === u.host && (!state.prefix || u.pathname.startsWith(r.pathname.replace(/[^/]*$/, ""))));
}

export function newCrawlState(urls, { maxPages = DEFAULT_PAGES, prefix = false } = {}) {
  const roots = urls.map((u) => new URL(u));
  return { roots: roots.map(String), prefix, maxPages: Math.min(MAX_PAGES, maxPages), queue: roots.map((u) => ({ url: u.toString(), depth: 0 })), seen: roots.map(keyOf),
    robots: {}, sitemapsDone: false, pages: 0, boilerplate: null, skipped: { login: 0, robots: 0, redirect: 0 }, errors: [] };
}

// Fetch robots.txt for every root host (4xx = allow all; 5xx / unreachable → throws: the fetch phase fails and the
// normal retry rules apply) and seed the queue from sitemaps (failures ignored). Runs once per crawl.
async function prepare(state, opts) {
  const inScope = scopeOf(state);
  for (const root of state.roots.map((u) => new URL(u))) {
    if (state.robots[root.host] !== undefined) continue;
    let r;
    try { r = await fetchPage(`${root.origin}/robots.txt`, { ...opts, accept: "text/plain", check: (u) => u.host === root.host }); }
    catch (e) { throw Object.assign(new Error(`robots.txt of ${root.host}: ${blockedMessage(e)}`), { code: "robots" }); }
    if (r.skipped || r.status >= 400 && r.status < 500) state.robots[root.host] = "";
    else if (r.status >= 500) throw Object.assign(new Error(`robots.txt of ${root.host} answered HTTP ${r.status}`), { code: "robots" });
    else state.robots[root.host] = r.body.slice(0, 100_000);
  }
  if (state.sitemapsDone) return;
  state.sitemapsDone = true;
  const seen = new Set(state.seen);
  const maps = [...new Set(state.roots.flatMap((u) => { const x = new URL(u); return [`${x.origin}/sitemap.xml`, ...parseRobots(state.robots[x.host] || "").sitemaps]; }))];
  const add = (loc) => {
    let u; try { u = new URL(loc); } catch { return; }
    u.hash = "";
    if (!inScope(u) || ASSET.test(u.pathname) || seen.has(keyOf(u)) || state.queue.length >= state.maxPages * 2) return;
    seen.add(keyOf(u)); state.seen.push(keyOf(u)); state.queue.push({ url: u.toString(), depth: 1 });
  };
  for (const [i, map] of maps.slice(0, 10).entries()) {
    try {
      const host = new URL(map).host;
      if (!state.roots.some((u) => new URL(u).host === host)) continue;
      const r = await fetchPage(map, { ...opts, accept: "application/xml,text/xml", check: (u) => u.host === host });
      if (r.skipped || r.status !== 200) continue;
      const { urls, sitemaps } = parseSitemap(r.body);
      urls.forEach(add);
      if (i < 10) for (const child of sitemaps.slice(0, 5)) {
        const c = await fetchPage(child, { ...opts, accept: "application/xml,text/xml", check: (u) => u.host === host }).catch(() => null);
        if (c && !c.skipped && c.status === 200) parseSitemap(c.body).urls.forEach(add);
      }
    } catch { /* a sitemap is optional */ }
  }
}

// One step of the crawl: fetch pages until the queue is empty, maxPages is reached or the deadline passes.
// keepAlive() runs before each page (lease). → { pages: [{ url, title, sections, pageHash }], done }
export async function crawlStep(state, { deadline = Infinity, guard = {}, fetchImpl, keepAlive = async () => {} } = {}) {
  const opts = { guard, fetchImpl, deadline };
  await keepAlive();
  await prepare(state, opts);
  const inScope = scopeOf(state), seen = new Set(state.seen), pages = [];
  const robotsOf = {};
  const allowedByRobots = (u) => (robotsOf[u.host] ||= parseRobots(state.robots[u.host] || "")).allows(u.pathname + u.search);
  // At least one page per step (as indexing does one batch), so a slow robots / sitemap fetch still makes progress
  for (let n = 0; state.queue.length && state.pages < state.maxPages && (n === 0 || deadline - Date.now() > MIN_PAGE_TIME_MS); n++) {
    await keepAlive();
    const { url, depth } = state.queue.shift();
    const u = new URL(url);
    if (!allowedByRobots(u)) { state.skipped.robots++; continue; }
    try {
      const page = await fetchPage(url, { ...opts, check: (x) => inScope(x) && allowedByRobots(x) });
      if (page.skipped) { if (page.skipped !== "type") state.skipped[page.skipped]++; continue; }
      if (page.status >= 400) throw new Error(`HTTP ${page.status}`);
      if (/html/i.test(page.type) && isLoginPage(page.body, page.url)) { state.skipped.login++; continue; }
      const plain = !/html/i.test(page.type);
      const parsed = plain ? { title: "", sections: [{ path: [], anchor: null, text: tidy(page.body) }] } : htmlSections(page.body);
      const text = parsed.sections.map((s) => s.text).join("\n");
      if (text.length >= 40) {
        state.pages++;
        pages.push({ url: page.url, title: parsed.title || new URL(page.url).pathname, sections: parsed.sections, pageHash: sha(text).slice(0, 32) });
      }
      if (plain || depth >= MAX_DEPTH) continue;
      for (const link of htmlLinks(page.body, page.url)) {
        link.hash = "";
        if (!inScope(link) || ASSET.test(link.pathname) || seen.has(keyOf(link))) continue;
        seen.add(keyOf(link)); state.seen.push(keyOf(link)); state.queue.push({ url: link.toString(), depth: depth + 1 });
      }
    } catch (e) {
      if (e.deferred) throw e; // lease lost
      if (state.errors.length < 20) state.errors.push(`${url}: ${blockedMessage(e)}`);
    }
  }
  // Boilerplate lines are chosen once per crawl, from the first pages fetched
  if (!state.boilerplate && (pages.length >= Math.min(BOILERPLATE_SAMPLE, 4) || !state.queue.length)) state.boilerplate = boilerplateOf(pages.slice(0, BOILERPLATE_SAMPLE));
  const done = !state.queue.length || state.pages >= state.maxPages;
  return { pages: pages.map((p) => ({ ...p, sections: dropBoilerplate(p.sections, state.boilerplate) })), done };
}
