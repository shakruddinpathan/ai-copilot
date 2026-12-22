// Inbox + human handoff. Conversations and their messages live in the tenant's own tables.
// Status: open (AI is handling) · waiting (handed off, no teammate has replied) · human (a teammate replied)
//         resolved (AI handled it, user went quiet or said it's solved) · closed (closed by a teammate)
// Real time: a tiny Server-Sent Events hub; admins subscribe per tenant, the widget per conversation.
import { randomBytes, createHash } from "node:crypto";
import { sendEmail } from "./mailer.js";

export const STATUSES = ["open", "waiting", "human", "resolved", "closed"];
export const FILTERS = { open: ["open", "human"], waiting: ["waiting"], resolved: ["resolved"], closed: ["closed"], all: STATUSES };
export const RESOLVE_AFTER_MS = 30 * 60_000;
export class InboxError extends Error { constructor(status, message) { super(message); this.status = status; } }
const bad = (m, s = 422) => { throw new InboxError(s, m); };
const now = () => new Date().toISOString();
const hashToken = (t) => createHash("sha256").update(String(t)).digest("hex");

// ---- Handoff triggers ----
const ASK_HUMAN = /\b(talk|speak|chat|connect|transfer|put)\b[^.?!]{0,30}\b(human|person|someone|agent|representative|rep|support|staff|team|operator)\b|\b(real|live|actual) (person|human|agent)\b|\bhuman (agent|support|help|please)\b|^\s*(human|agent|representative|operator)\s*[.!?]*\s*$/i;
// "kisi insaan se baat karao", "team se connect kar do", "किसी इंसान से बात करनी है"
const ASK_HUMAN_HI = /\b(insaan|insan|aadmi|vyakti|agent|team|support|customer care|kisi) se (baat|connect) (kar|kra)[a-z]*\b|(इंसान|व्यक्ति|आदमी|एजेंट|टीम|सपोर्ट|किसी) से (बात|कनेक्ट) (कर|करा|करवा)/i;
export const wantsHuman = (text) => ASK_HUMAN.test(String(text || "")) || ASK_HUMAN_HI.test(String(text || ""));
const CANT_HELP = /\b(i'?m not sure|i am not sure|i can(no|')t help|i'?m unable to help|i (do not|don't) (know|have (that|this|enough) information))\b/i;
export function aiCannotHelp(result = {}) {
  if (result.declined) return false; // avoided topics are a company policy, not a failure
  if (CANT_HELP.test(result.reply || "")) return true;
  const acts = result.actions || [];
  return acts.length >= 2 && acts.slice(-2).every((a) => !a.ok) && !result.pending;
}
// The AI replied but had no answer (a content gap the company can fill), as opposed to a policy decline
export const aiUnsure = (result = {}) => !result.declined && !result.checked && CANT_HELP.test(result.reply || "");
export const HANDOFF_REASONS = { user_asked: "The user asked for a human", user_upset: "The user seemed upset", ai_unsure: "The AI wasn't sure how to answer", ai_failed: "The AI couldn't complete the request", ai_cannot_do: "No assistant action can do what the user asked", no_docs_answer: "The help docs didn't answer the question" };

// ---- Real-time hub ----
export function createHub() {
  const topics = new Map();
  const hub = {
    subscribe(topic, res) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write("retry: 3000\n\n");
      if (!topics.has(topic)) topics.set(topic, new Set());
      topics.get(topic).add(res);
      const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
      ping.unref?.();
      res.on("close", () => { clearInterval(ping); topics.get(topic)?.delete(res); if (!topics.get(topic)?.size) topics.delete(topic); });
    },
    publish(topic, event, data) {
      for (const res of topics.get(topic) || []) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    count: (topic) => topics.get(topic)?.size || 0,
    closeAll() { for (const set of topics.values()) for (const res of set) res.end(); topics.clear(); },
  };
  return hub;
}
// Serverless (many short-lived instances, no shared memory): each open stream polls the database and sends
// the same events the in-memory hub would. Streams end before the function time limit; EventSource
// reconnects on its own and the widget catches up through /copilot/messages.
export function createPollingHub(store, { everyMs = 2000, maxMs = Number(process.env.SSE_MAX_MS || 50_000) } = {}) {
  const open = new Set();
  const sig = (c) => JSON.stringify([c.status, c.assigneeId, c.lastMessageAt, c.unread, c.handoffReason]);
  return {
    subscribe(topic, res) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write("retry: 2000\n\n");
      const [kind, tenantId, convId] = topic.split(":");
      const db = store.tenant(tenantId);
      const convs = () => (kind === "c" ? [db.get("conversations", { id: convId })].filter(Boolean) : db.all("conversations"));
      const seen = new Set(db.all("messages", kind === "c" ? { conversationId: convId } : {}).map((m) => m.id));
      const last = new Map(convs().map((c) => [c.id, sig(c)]));
      const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      let busy = false;
      const tick = async () => {
        if (busy) return; busy = true;
        try {
          await store.pull?.();
          for (const m of db.all("messages", kind === "c" ? { conversationId: convId } : {})) {
            if (seen.has(m.id)) continue;
            seen.add(m.id);
            if (kind === "t") emit("message", { conversationId: m.conversationId, message: m });
            else if (m.role === "agent" || m.role === "system") emit("message", visitorMessage(m));
          }
          for (const c of convs()) {
            const s = sig(c);
            if (last.get(c.id) === s) continue;
            const statusChanged = JSON.parse(last.get(c.id) || "[]")[0] !== c.status;
            last.set(c.id, s);
            if (kind === "t") emit("conversation", publicConv(c));
            else if (statusChanged) emit("status", visitorState(c, c.assigneeId ? db.get("admins", { id: c.assigneeId }) : null));
          }
          res.write(": ping\n\n");
        } catch (e) { console.error("[sse poll]", e); } finally { busy = false; }
      };
      const iv = setInterval(tick, everyMs);
      const stop = setTimeout(() => res.end(), maxMs);
      const sub = { res };
      open.add(sub);
      res.on("close", () => { clearInterval(iv); clearTimeout(stop); open.delete(sub); });
    },
    publish() {}, // events are read from the database by the polling streams
    count: () => open.size,
    closeAll() { for (const s of open) s.res.end(); open.clear(); },
  };
}
export const tenantTopic = (db) => `t:${db.tenantId}`;
export const convTopic = (db, id) => `c:${db.tenantId}:${id}`;

// ---- Conversations ----
// What the widget may see: never internal notes, never teammate emails
export const visitorMessage = (m) => ({ id: m.id, role: m.role, text: m.text, authorName: m.role === "agent" || m.role === "system" ? m.authorName || null : null, sources: m.sources || undefined, createdAt: m.createdAt });
export const visitorState = (c, agent) => ({ conversationId: c.id, status: c.status, agent: c.status === "human" && agent ? { name: agent.name } : null });
const publicConv = (c) => { const { tokenHash: _t, ...rest } = c; return rest; };

export function findActive(db, { sessionId, userId }) {
  return db.all("conversations", { sessionId, userId }).filter((c) => c.status !== "closed" && !c.endedAt).at(-1) || null;
}
export function ensureConversation(db, { sessionId, user, isTest = false }) {
  sweepResolved(db);
  let c = findActive(db, { sessionId, userId: String(user.id) });
  if (c) { if (c.status === "resolved") c = db.update("conversations", { id: c.id }, { status: "open", resolvedAt: null })[0]; return c; }
  return db.insert("conversations", { sessionId, ...(isTest && { isTest: true }), userId: String(user.id), userName: user.name || "Visitor", userEmail: user.email || null, status: "open", assigneeId: null, handoffReason: null, handoffAt: null, agentJoinedAt: null, lastMessageAt: now(), preview: "", unread: 0, messageCount: 0 });
}
// Marks the session's conversation as ended so the next message starts a new one (widget "new conversation")
export function endSession(db, { sessionId, userId }) {
  const c = findActive(db, { sessionId, userId: String(userId) });
  if (c) db.update("conversations", { id: c.id }, { endedAt: now(), ...(c.status === "open" ? { status: "resolved", resolvedAt: now() } : {}) });
}

export function addMessage(db, hub, conv, { role, text, authorId = null, authorName = null, sources }) {
  const body = String(text ?? "").trim().slice(0, 8000);
  if (!body) return null;
  const m = db.insert("messages", { conversationId: conv.id, role, text: body, authorId, authorName, ...(sources?.length ? { sources } : {}) });
  if (role !== "note") {
    const fromVisitor = role === "user";
    const c = db.get("conversations", { id: conv.id });
    db.update("conversations", { id: conv.id }, { lastMessageAt: m.createdAt, preview: body.slice(0, 140), messageCount: (c.messageCount || 0) + 1, ...(fromVisitor && (c.status === "waiting" || c.status === "human") ? { unread: (c.unread || 0) + 1 } : {}) });
    if (role !== "user") hub?.publish(convTopic(db, conv.id), "message", visitorMessage(m));
  }
  hub?.publish(tenantTopic(db), "message", { conversationId: conv.id, message: m });
  return m;
}

// Hand the conversation to the team: status, a system message for the widget, live update, email the team
// summary: optional one line for the team (what the user wanted), shown in the inbox and the email
// A summary holds user text and doc titles (untrusted): one plain line, so it can't fake lines of the team email
// (text only, no HTML); the admin inbox escapes it on display
const oneLine = (t) => String(t).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim();
export async function handoff(db, hub, conv, { reason, mailer, adminUrl, settings = {}, summary = null }) {
  if (conv.status === "waiting" || conv.status === "human") return { conversation: conv, already: true };
  const token = randomBytes(24).toString("base64url");
  const [c] = db.update("conversations", { id: conv.id }, { status: "waiting", handoffReason: reason, handoffAt: now(), tokenHash: hashToken(token), endedAt: null, handoffSummary: summary ? oneLine(summary).slice(0, 300) || null : null });
  addMessage(db, hub, c, { role: "system", text: "Waiting for a member of the support team to join." });
  hub?.publish(tenantTopic(db), "conversation", publicConv(c));
  const email = notifyTeam(db, c, { reason, mailer, adminUrl, settings });
  return { conversation: c, token, email };
}

export function notifyTeam(db, c, { reason, mailer, adminUrl, settings = {} }) {
  const to = settings.handoffEmails?.length ? settings.handoffEmails : db.all("admins").map((a) => a.email);
  const recent = db.all("messages", { conversationId: c.id }).filter((m) => m.role === "user" || m.role === "ai").slice(-8)
    .map((m) => `${m.role === "user" ? c.userName : settings.assistantName || "AI"}: ${oneLine(m.text)}`).join("\n");
  const link = adminUrl ? `${adminUrl}/admin#/inbox/${c.id}` : "";
  return sendEmail(db, mailer, {
    kind: "handoff", ref: c.id, to,
    subject: `${c.userName} needs a human: ${HANDOFF_REASONS[reason] || reason}`,
    text: `A conversation was handed off to your team.\n\nCustomer: ${c.userName}${c.userEmail ? ` <${c.userEmail}>` : ""}\nReason: ${HANDOFF_REASONS[reason] || reason}${c.handoffSummary ? `\nRequest: ${c.handoffSummary}` : ""}\n\nRecent messages:\n${recent || "(none)"}\n\n${link ? `Reply in the Inbox: ${link}\n` : ""}`,
  });
}

// Visitor endpoints authenticate to one conversation with the token issued at handoff
export function conversationByToken(db, id, token) {
  const c = id && token ? db.get("conversations", { id }) : null;
  return c?.tokenHash && c.tokenHash === hashToken(token) ? c : null;
}

// Open conversations the AI handled with no handoff become "AI resolved" after a quiet period
export function sweepResolved(db, at = Date.now()) {
  for (const c of db.all("conversations", { status: "open" }))
    if (!c.handoffAt && at - Date.parse(c.lastMessageAt) > RESOLVE_AFTER_MS) db.update("conversations", { id: c.id }, { status: "resolved", resolvedAt: new Date(at).toISOString() });
}
const SOLVED = /^\s*(thanks?|thank you|thx|ty|perfect|great|that'?s all|all good|solved|that (worked|helps|fixed it))\b[^?]*$/i;
export const saysSolved = (text) => SOLVED.test(String(text || ""));

// ---- Inbox (admin) ----
const teammate = (db, id) => { const a = id && db.get("admins", { id }); return a ? { id: a.id, name: a.name, email: a.email } : null; };
export function list(db, { status = "all", assignee, q } = {}) {
  sweepResolved(db);
  const allowed = FILTERS[status] || bad("Unknown filter");
  const needle = String(q || "").trim().toLowerCase();
  const all = db.all("conversations");
  const counts = Object.fromEntries(Object.entries(FILTERS).map(([k, v]) => [k, all.filter((c) => v.includes(c.status)).length]));
  const rows = all.filter((c) => allowed.includes(c.status)
    && (!assignee || (assignee === "unassigned" ? !c.assigneeId : c.assigneeId === assignee))
    && (!needle || `${c.userName} ${c.preview} ${c.userEmail || ""}`.toLowerCase().includes(needle)))
    .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt)).slice(0, 200)
    .map((c) => ({ ...publicConv(c), assignee: teammate(db, c.assigneeId) }));
  return { conversations: rows, counts };
}
export function detail(db, hub, id) {
  const c = { ...(db.get("conversations", { id }) || bad("Conversation not found", 404)) };
  if (c.unread) { db.update("conversations", { id }, { unread: 0 }); hub?.publish(tenantTopic(db), "conversation", publicConv({ ...c, unread: 0 })); }
  return { conversation: { ...publicConv(c), unread: 0, assignee: teammate(db, c.assigneeId) }, messages: db.all("messages", { conversationId: id }) };
}

export function reply(db, hub, id, admin, text) {
  const c = db.get("conversations", { id }) || bad("Conversation not found", 404);
  if (!String(text || "").trim()) bad("Write a reply first.");
  if (c.status === "closed") bad("This conversation is closed. Reopen it to reply.");
  const joining = !c.agentJoinedAt || c.status !== "human"; // read before update: rows are live objects
  const patch = { status: "human", unread: 0 };
  if (!c.agentJoinedAt) patch.agentJoinedAt = now();
  if (!c.assigneeId) patch.assigneeId = admin.id;
  if (!c.handoffAt) patch.handoffAt = now(); // a teammate stepped in on their own
  const [u] = db.update("conversations", { id }, patch);
  if (joining) {
    addMessage(db, hub, u, { role: "system", text: `${admin.name} joined the conversation.`, authorName: admin.name });
    hub?.publish(convTopic(db, id), "agent_joined", { name: admin.name });
  }
  const m = addMessage(db, hub, u, { role: "agent", text, authorId: admin.id, authorName: admin.name });
  hub?.publish(tenantTopic(db), "conversation", publicConv(db.get("conversations", { id })));
  return m;
}
export function note(db, hub, id, admin, text) {
  const c = db.get("conversations", { id }) || bad("Conversation not found", 404);
  if (!String(text || "").trim()) bad("Write a note first.");
  return addMessage(db, hub, c, { role: "note", text, authorId: admin.id, authorName: admin.name });
}
export function update(db, hub, id, admin, body) {
  const c = { ...(db.get("conversations", { id }) || bad("Conversation not found", 404)) };
  const patch = {};
  if (body.assigneeId !== undefined) {
    if (body.assigneeId && !db.get("admins", { id: body.assigneeId })) bad("That teammate isn't on your team.");
    patch.assigneeId = body.assigneeId || null;
  }
  if (body.status !== undefined) {
    if (!["closed", "open", "waiting"].includes(body.status)) bad("Status can be set to closed, open or waiting.");
    patch.status = body.status;
    if (body.status === "closed") patch.closedAt = now();
    if (body.status === "open") Object.assign(patch, { closedAt: null, endedAt: null }); // hand back to the AI
  }
  const [u] = db.update("conversations", { id }, patch);
  if (patch.assigneeId !== undefined && patch.assigneeId !== c.assigneeId) {
    const who = teammate(db, patch.assigneeId);
    addMessage(db, hub, u, { role: "note", text: who ? `${admin.name} assigned this to ${who.id === admin.id ? "themselves" : who.name}.` : `${admin.name} unassigned this conversation.`, authorId: admin.id, authorName: admin.name });
  }
  if (patch.status && patch.status !== c.status) {
    const text = patch.status === "closed" ? `${admin.name} closed the conversation.` : patch.status === "open" ? "You're chatting with the AI assistant again." : null;
    if (text) addMessage(db, hub, u, { role: "system", text, authorName: admin.name });
    hub?.publish(convTopic(db, id), "status", visitorState(db.get("conversations", { id })));
  }
  const fresh = db.get("conversations", { id });
  hub?.publish(tenantTopic(db), "conversation", publicConv(fresh));
  return { ...publicConv(fresh), assignee: teammate(db, fresh.assigneeId) };
}
