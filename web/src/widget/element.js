// <copilot-widget>: the widget's state and everything it does (chat, confirmations, handoff, identity, saved history).
// draw() shows the current state through view.jsx at once, so a caller sees the result of a method right after calling it.
import { h, render } from "preact";
import { Widget } from "./view";

const DEFAULTS = {
  endpoint: "/copilot",
  title: "Copilot",
  status: "Online",
  placeholder: "Ask me anything...",
  examples: [],
  headers: () => ({}),
  apiKey: "",     // tenant's publishable widget key (sent as X-Copilot-Key)
  userToken: "",  // signed end-user JWT from the site's backend (X-Copilot-User-Token)
  storageKey: "copilot-widget",
};
const newId = () => Math.random().toString(36).slice(2);
const readJson = (key) => { try { return JSON.parse(sessionStorage.getItem(key)); } catch { return null; } };
const isDark = matchMedia("(prefers-color-scheme: dark)");

export class CopilotWidget extends HTMLElement {
  constructor() {
    super();
    this.opts = { ...DEFAULTS };
    this.busy = false;      // a message is on its way
    this.canSend = false;   // there is text to send
    this.history = [];
    this.pending = null;    // a change waiting for Confirm / Cancel
    this.offer = false;     // "Talk to a person" is offered
    this.typing = null;     // { text } while waiting for the reply
    this.handoff = null;    // the team is involved: { conversationId, token, status, agent, since, seen }
    this.root = this.attachShadow({ mode: "open" });
  }

  configure(opts = {}) {
    this.opts = { ...DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) };
    this.setAttribute("data-position", this.opts.position === "left" ? "left" : "right");
    // A different signed-in user (or sign-out) never sees the previous user's conversation
    const uid = this.uidOf();
    if ((sessionStorage.getItem(this.key("uid")) || "") !== uid) ["sid", "history", "handoff"].forEach((x) => sessionStorage.removeItem(this.key(x)));
    sessionStorage.setItem(this.key("uid"), uid);
    this.sessionId = sessionStorage.getItem(this.key("sid")) || newId();
    sessionStorage.setItem(this.key("sid"), this.sessionId);
    this.history = (readJson(this.key("history")) || []).filter((m) => m.type !== "action"); // debug details are never restored
    this.handoff = readJson(this.key("handoff"));
    if (localStorage.getItem(this.key("seen"))) this.setAttribute("data-seen", "");
    else this.setAttribute("data-unread", ""); // first visit: show the dot until the first open
    if (this.opts.brandColor) this.style.setProperty("--cw-brand", this.opts.brandColor);
    this.draw();
    if (!this.$input) this.listen();
    this.applyTheme();
    this.loadWelcome();
    this.scrollDown(true);
    if (this.handoff) this.follow();
    return this;
  }
  key(name) { return `${this.opts.storageKey}:${name}`; }
  draw() { render(h(Widget, { w: this }), this.root); }

  // Once per element: these parts stay the same for its whole life
  listen() {
    const $ = (s) => this.root.querySelector(s);
    this.$launcher = $(".launcher"); this.$body = $(".body"); this.$input = $("textarea");
    this.root.addEventListener("keydown", (e) => { if (e.key === "Escape" && this.isOpen) { e.stopPropagation(); this.close(); } });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") this.close(); });
    new MutationObserver(() => this.applyTheme()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
    isDark.addEventListener("change", () => this.applyTheme());
  }
  applyTheme() {
    const theme = this.opts.theme || document.documentElement.dataset.theme;
    this.toggleAttribute("data-dark", theme ? theme === "dark" : isDark.matches);
  }

  // ---- Open and close ----
  get isOpen() { return this.hasAttribute("data-open"); }
  toggle() { if (this.isOpen) this.close(); else this.open(); }
  open() {
    this.setAttribute("data-open", "");
    this.removeAttribute("data-unread");
    if (!this.hasAttribute("data-seen")) { this.setAttribute("data-seen", ""); localStorage.setItem(this.key("seen"), "1"); }
    this.draw();
    this.scrollDown(true);
    setTimeout(() => this.$input.focus({ preventScroll: true }), 60);
  }
  close() {
    if (!this.isOpen) return;
    this.removeAttribute("data-open");
    this.draw();
    this.$launcher.focus({ preventScroll: true });
  }

  // ---- The conversation ----
  async reset() {
    try { await this.post("/reset", { sessionId: this.sessionId }); } catch { /* the local conversation is cleared anyway */ }
    this.clear();
    this.$input.focus();
  }
  clear() {
    this.history = []; this.save();
    this.pending = null; this.offer = false; this.typing = null;
    this.setHandoff(null); // draws
    this.loadWelcome();
  }
  save() { sessionStorage.setItem(this.key("history"), JSON.stringify(this.history.slice(-200))); }
  loadWelcome() {
    this.welcomeText = "";
    if (this.history.length || typeof this.opts.welcome !== "function") return;
    Promise.resolve().then(() => this.opts.welcome()).then((text) => { if (text) { this.welcomeText = text; this.draw(); } }).catch(() => {});
  }
  push(m) {
    m.ts ??= Date.now();
    this.history.push(m); this.save();
    if (m.role === "ai" && !this.isOpen) this.setAttribute("data-unread", "");
    this.show();
  }
  show() { this.draw(); this.scrollDown(); }
  scrollDown(instant) {
    const b = this.$body;
    if (instant) b.style.scrollBehavior = "auto";
    b.scrollTop = b.scrollHeight;
    if (instant) b.style.scrollBehavior = "";
  }
  autosize() {
    const t = this.$input;
    t.style.height = "38px"; t.style.height = Math.min(t.scrollHeight, 120) + "px";
    this.canSend = !this.busy && !!t.value.trim();
    this.draw();
  }

  async send(text, confirm) {
    text = String(text || "").trim();
    if (!text || this.busy) return;
    this.pending = null; this.offer = false;
    this.push({ role: "user", text });
    this.$input.value = ""; this.busy = true; this.autosize();
    const typing = this.typing = { text: "" }, sid = this.sessionId;
    this.show();
    const stop = () => { if (this.typing === typing) this.typing = null; };
    if (this.opts.preview) { setTimeout(() => { stop(); this.push({ role: "ai", text: "This is a preview. Answers appear here on your website." }); this.busy = false; }, 500); return; }
    try {
      const debug = this.opts.debug ?? new URLSearchParams(location.search).get("debug") === "1";
      const r = await this.post("/chat", { message: text, sessionId: sid, confirm, stream: true, ...(debug && { debug: true }) });
      const data = r.status === 429 ? { error: "You're sending messages too fast. Please wait a moment." } : await this.readReply(r, (status) => { typing.text = status; this.show(); });
      stop();
      if (sid !== this.sessionId) return; // someone else signed in meanwhile: this reply isn't theirs
      this.showReply(data);
    } catch {
      stop();
      if (sid === this.sessionId) this.push({ role: "ai", text: "Sorry, I couldn't connect just now. Please check your connection and try again.", error: true });
    } finally {
      this.busy = false; this.autosize();
      if (this.isOpen) this.$input.focus({ preventScroll: true });
    }
  }
  // Streamed: one JSON per line, status lines while tools run, then the final result. Otherwise plain JSON.
  async readReply(r, onStatus) {
    if (!(r.headers.get("content-type") || "").includes("ndjson") || !r.body) return r.json();
    const reader = r.body.getReader(), dec = new TextDecoder();
    let data, buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      buf += dec.decode(value || new Uint8Array(), { stream: !done });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.status) onStatus(ev.status); else data = ev.result || ev;
      }
      if (done) return data || { error: "Sorry, something went wrong. Please try again." };
    }
  }
  showReply(data) {
    if (data.error) return this.push({ role: "ai", text: data.error, error: true });
    // Raw tool calls only in debug mode (enabled by the company's admin)
    for (const a of data.debug?.actions || []) this.push({ type: "action", ok: a.ok, text: `${a.tool}(${JSON.stringify(a.args)})${a.ok ? "" : " → " + (a.error || "not allowed")}` });
    if (data.queued) { if (data.handoff && this.handoff) this.setHandoff({ ...this.handoff, ...data.handoff }); return; }
    this.push({ role: "ai", text: data.reply || "(Empty response)", sources: (data.sources || []).slice(0, 4).map(({ title, url, sourceName, section, fileName, sourceType }) => ({ title, url, sourceName, section, fileName, sourceType })) });
    if (data.pending) { this.pending = data.pending; this.show(); }
    if (data.handoffOffered && !data.handoff) { this.offer = true; this.show(); }
    this.startHandoff(data.handoff);
    this.opts.onReply?.(data);
  }

  // ---- Human handoff: follow the conversation live once the team is involved ----
  answerOffer(yes) { this.offer = false; this.draw(); if (yes) this.talkToPerson(); }
  // The server decides the reason from the offer it made (no_docs_answer, ai_failed…); if that call fails, ask in the chat instead
  async talkToPerson() {
    if (this.busy) return;
    this.busy = true;
    const sid = this.sessionId, ask = "I'd like to talk to a person";
    let data = null, status = 0;
    try { const r = await this.post("/handoff", { sessionId: sid }); status = r.status; data = await r.json(); } catch { /* data stays null */ }
    this.busy = false; this.autosize();
    if (sid !== this.sessionId) return;
    if (!data?.handoff && status !== 429 && status !== 409) return this.send(ask);
    this.push({ role: "user", text: ask });
    if (!data?.handoff) return this.push({ role: "ai", text: data?.error || "Sorry, that isn't available right now.", error: true });
    if (data.reply) this.push({ role: "ai", text: data.reply });
    this.startHandoff(data.handoff);
  }
  startHandoff(x) {
    if (!x?.token) return;
    this.setHandoff({ conversationId: x.conversationId, token: x.token, status: x.status, since: new Date().toISOString(), seen: [] });
    this.follow();
  }
  setHandoff(x) {
    this.handoff = x;
    if (x) sessionStorage.setItem(this.key("handoff"), JSON.stringify(x));
    else { sessionStorage.removeItem(this.key("handoff")); this.stream?.close(); this.stream = null; }
    this.draw();
  }
  follow() {
    const x = this.handoff;
    if (!x || this.stream || typeof EventSource === "undefined") return;
    const q = new URLSearchParams({ conversationId: x.conversationId, token: x.token, ...(this.opts.apiKey && { key: this.opts.apiKey }) });
    const stream = this.stream = new EventSource(`${this.opts.endpoint}/events?${q}`);
    stream.onopen = async () => { // also after a lost connection: what was missed meanwhile
      try {
        const r = await (await fetch(`${this.opts.endpoint}/messages?${q}&after=${encodeURIComponent(this.handoff?.since || "")}`, { headers: this.headers() })).json();
        if (this.stream !== stream) return;
        if (r.error) return this.setHandoff(null);
        r.messages.forEach((m) => this.incoming(m));
        this.applyStatus(r);
      } catch { /* the stream goes on */ }
    };
    const on = (type, fn) => stream.addEventListener(type, (e) => fn(JSON.parse(e.data)));
    on("message", (m) => this.incoming(m));
    on("agent_joined", (a) => { if (this.handoff) this.setHandoff({ ...this.handoff, status: "human", agent: { name: a.name } }); });
    on("status", (s) => this.applyStatus(s));
  }
  incoming(m) {
    const x = this.handoff;
    if (!x || (x.seen || []).includes(m.id) || m.role === "ai") return;
    this.setHandoff({ ...x, since: m.createdAt > (x.since || "") ? m.createdAt : x.since, seen: [...(x.seen || []), m.id].slice(-200) });
    const ts = Date.parse(m.createdAt);
    this.push(m.role === "agent" ? { role: "agent", name: m.authorName, text: m.text, ts } : { role: "system", text: m.text, ts });
  }
  applyStatus(s) {
    if (!this.handoff) return;
    if (["closed", "open", "resolved"].includes(s.status)) return this.setHandoff(null); // back to the AI
    this.setHandoff({ ...this.handoff, status: s.status, agent: s.agent || this.handoff.agent || null });
  }

  // ---- Who is chatting ----
  // Keeps users' chats apart in this browser (not a security check: the server verifies the token's signature)
  uidOf() {
    const { userToken: t, user } = this.opts;
    if (!t) return user?.id ? String(user.id) : "";
    try { const p = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); return `t:${p.company_id || ""}:${p.user_id || p.sub || p.test_user_id || ""}:${p.role || ""}`; } catch { return "t:?"; }
  }
  // Sign in / out with a new token (single-page apps, or the test page)
  setUserToken(token) { return this.switchUser({ userToken: token || "" }); }
  // The same with the older signed identity { id, email, role, name, hash }
  identify(user) { return this.switchUser({ user: user?.id ? user : null }); }
  switchUser(change) {
    const was = this.uidOf();
    Object.assign(this.opts, change);
    const now = this.uidOf();
    if (was === now) return this;
    sessionStorage.setItem(this.key("uid"), now); // a different user starts a fresh conversation
    this.sessionId = newId(); sessionStorage.setItem(this.key("sid"), this.sessionId);
    this.clear();
    return this;
  }
  headers() {
    const { apiKey, userToken, user: u } = this.opts;
    const identity = !userToken && u?.id && btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ id: u.id, email: u.email, role: u.role, name: u.name, hash: u.hash }))));
    return { "Content-Type": "application/json", ...(apiKey && { "X-Copilot-Key": apiKey }), ...(userToken && { "X-Copilot-User-Token": userToken }), ...(identity && { "X-Copilot-Identity": identity }), ...this.opts.headers() };
  }
  post(path, body) { return fetch(this.opts.endpoint + path, { method: "POST", headers: this.headers(), body: JSON.stringify(body) }); }
}
