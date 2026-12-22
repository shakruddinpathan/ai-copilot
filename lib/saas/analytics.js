// Tenant analytics for a date range: conversations, AI resolution and handoff rates, actions performed,
// most asked questions and unanswered questions (content gaps to fill in Knowledge).
// Reads only the tenant's own tables (db = store.tenant(id)).
import { createHash } from "node:crypto";
import { personalDataIn } from "./personal-data.js";
import { sweepResolved, wantsHuman, saysSolved, HANDOFF_REASONS } from "./inbox.js";

export class AnalyticsError extends Error { constructor(message, status = 422) { super(message); this.status = status; } }
const DAY = 86_400_000, MAX_DAYS = 366;
const ADMIN_CHANNELS = new Set(["playground", "preview", "test"]); // admins testing (incl. the test page), not real users
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ymd = (d) => new Date(d).toISOString().slice(0, 10);
const UNSURE = /\b(i'?m not sure|i am not sure|i can(no|')t help|i'?m unable to help|i (do not|don't) (know|have (that|this|enough) information))\b/i;
// Small talk that isn't a question about the product
const CHATTER = /^\s*(hi|hey|hello|yo|ok(ay)?|yes|no|yep|nope|sure|cool|bye|good (morning|afternoon|evening)|\(confirmed\))\b[\s!.?]*$/i;

// Dates are whole UTC days, both ends inclusive. Default: the last 30 days.
export function parseRange({ from, to } = {}, now = Date.now()) {
  const end = to ? (ISO_DATE.test(to) ? Date.parse(to + "T00:00:00Z") : NaN) : Date.parse(ymd(now) + "T00:00:00Z");
  const start = from ? (ISO_DATE.test(from) ? Date.parse(from + "T00:00:00Z") : NaN) : end - 29 * DAY;
  if (Number.isNaN(start) || Number.isNaN(end)) throw new AnalyticsError("Dates must look like 2026-01-31");
  if (start > end) throw new AnalyticsError("The start date must be on or before the end date");
  const days = Math.round((end - start) / DAY) + 1;
  if (days > MAX_DAYS) throw new AnalyticsError(`Pick a range of at most ${MAX_DAYS} days`);
  return { from: ymd(start), to: ymd(end), start, endExclusive: end + DAY, days };
}

export const normalizeQuestion = (t) => String(t || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
// Links a Q&A to the question it answers even when the admin rewords it. A hash: the original may hold personal data
export const questionKey = (t) => createHash("sha256").update(normalizeQuestion(t)).digest("hex");
const isQuestion = (t) => { const s = String(t || "").trim(); return s.length >= 3 && !CHATTER.test(s) && !wantsHuman(s) && !saysSolved(s); };

// Groups texts that only differ in case/punctuation; keeps the most recent wording as the label
function groupQuestions(rows, limit) {
  const groups = new Map();
  for (const r of rows) {
    const k = normalizeQuestion(r.text);
    if (!k) continue;
    const g = groups.get(k) || { question: r.text.trim().slice(0, 300), text: r.text, count: 0, lastAskedAt: r.createdAt };
    g.count++;
    if (r.createdAt >= g.lastAskedAt) Object.assign(g, { question: r.text.trim().slice(0, 300), text: r.text, lastAskedAt: r.createdAt });
    groups.set(k, g);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.lastAskedAt.localeCompare(a.lastAskedAt)).slice(0, limit);
}

// Unanswered list: why the last one failed, personal data in the wording, and the Q&A added for it. state: open |
// answered (a Q&A exists, not missed since) | still (missed again after the newest Q&A was added)
function withAnswers(db, groups, missed) {
  const reason = new Map(missed.map((m) => [questionKey(m.text), m.reason])), added = new Map();
  for (const s of db.all("knowledgeSources", { type: "qa" })) for (const k of [s.answersKey, questionKey(s.question)]) {
    if (k && !(added.get(k) > s.createdAt)) added.set(k, s.createdAt);
  }
  return groups.map((g) => {
    const key = questionKey(g.text), at = added.get(key) || null;
    return { question: g.question, count: g.count, lastAskedAt: g.lastAskedAt, key, reason: reason.get(key) || null, personal: personalDataIn(g.question),
      answerAddedAt: at, state: !at ? "open" : g.lastAskedAt > at ? "still" : "answered" };
  });
}

export function compute(db, query = {}, now = Date.now()) {
  const range = parseRange(query, now);
  const inRange = (iso) => { const t = Date.parse(iso); return t >= range.start && t < range.endExclusive; };
  sweepResolved(db, now);

  const convs = db.all("conversations").filter((c) => !c.isTest && inRange(c.createdAt));
  const handedOff = convs.filter((c) => c.handoffAt);
  const aiResolved = convs.filter((c) => c.status === "resolved" && !c.handoffAt);
  const rate = (n) => (convs.length ? Math.round((n / convs.length) * 1000) / 10 : 0);

  // Actions = changes the copilot made in the customer's product (confirmed writes that succeeded)
  const actions = db.all("auditLog").filter((e) => e.kind === "copilot" && !ADMIN_CHANNELS.has(e.channel) && e.action && e.status === "success" && inRange(e.time || e.createdAt));
  const byAction = new Map();
  for (const a of actions) { const k = `${a.action} ${a.entity || ""}`.trim(); byAction.set(k, (byAction.get(k) || 0) + 1); }

  // Questions come from the chat log; each assistant row directly follows the user row it answers
  const logs = db.all("chatLogs").filter((l) => !l.isTest);
  const asked = [], unanswered = [];
  for (let i = 0; i < logs.length; i++) {
    const l = logs[i];
    if (l.role === "user" && inRange(l.createdAt) && isQuestion(l.text)) asked.push(l);
    if (l.role !== "assistant" || !inRange(l.createdAt)) continue;
    const q = logs[i - 1];
    const missed = l.unanswered ?? UNSURE.test(l.text || ""); // older rows have no flag
    if (missed && q?.role === "user" && q.sessionId === l.sessionId && isQuestion(q.text)) unanswered.push({ ...q, reason: l.reason || null });
  }

  const daily = Array.from({ length: range.days }, (_, i) => ({ date: ymd(range.start + i * DAY), conversations: 0, aiResolved: 0, handoffs: 0, actions: 0, unanswered: 0 }));
  const bump = (iso, key) => { const d = daily[Math.floor((Date.parse(iso) - range.start) / DAY)]; if (d) d[key]++; };
  for (const c of convs) { bump(c.createdAt, "conversations"); if (c.handoffAt) bump(c.createdAt, "handoffs"); else if (c.status === "resolved") bump(c.createdAt, "aiResolved"); }
  for (const a of actions) bump(a.time || a.createdAt, "actions");
  for (const q of unanswered) bump(q.createdAt, "unanswered");

  const reasons = {};
  for (const c of handedOff) reasons[c.handoffReason || "teammate"] = (reasons[c.handoffReason || "teammate"] || 0) + 1;

  return {
    range: { from: range.from, to: range.to, days: range.days },
    summary: {
      conversations: convs.length,
      aiResolved: aiResolved.length, aiResolutionRate: rate(aiResolved.length),
      handoffs: handedOff.length, handoffRate: rate(handedOff.length),
      inProgress: convs.filter((c) => c.status === "open" && !c.handoffAt).length,
      actions: actions.length, questions: asked.length, unanswered: unanswered.length,
      // Docs answers (chatLogs reason): no gated hit vs a model reply replaced for having no valid citation
      docsNotFound: logs.filter((l) => l.role === "assistant" && l.reason === "no_docs_answer" && inRange(l.createdAt)).length,
      repliesReplaced: logs.filter((l) => l.role === "assistant" && l.reason === "replaced_no_citation" && inRange(l.createdAt)).length,
      citedByOverlap: logs.filter((l) => l.role === "assistant" && l.citation === "cited_by_overlap" && inRange(l.createdAt)).length,
    },
    daily,
    handoffReasons: Object.entries(reasons).map(([reason, count]) => ({ reason, label: HANDOFF_REASONS[reason] || "A teammate stepped in", count })).sort((a, b) => b.count - a.count),
    topActions: [...byAction].map(([action, count]) => ({ action, count })).sort((a, b) => b.count - a.count).slice(0, 10),
    topQuestions: groupQuestions(asked, 10).map(({ text: _t, ...g }) => g),
    unansweredQuestions: withAnswers(db, groupQuestions(unanswered, 25), unanswered),
  };
}
