/*!
 * CopilotWidget — drop-in floating AI chat widget (Intercom-style).
 * Self-contained: Shadow DOM + its own styles, no dependencies.
 *
 * Usage:
 *   <script src="/copilot-widget.js"></script>
 *   <script>
 *     const copilot = CopilotWidget.mount({
 *       endpoint: "/copilot",                       // POST {endpoint}/chat, {endpoint}/reset
 *       apiKey: "pk_...",                          // tenant widget key from the admin panel
 *       headers: () => ({ Authorization: "Bearer …" }),
 *       examples: ["What can you do?", "…"],
 *       brandColor: "#6d28d9",
 *       onReply: (data) => {},                      // after every AI reply
 *       welcome: async () => "Hi! I can help with …" // optional dynamic welcome text
 *     });
 *     copilot.open(); copilot.close(); copilot.reset();
 *   </script>
 *
 * One-tag embed (from the admin panel's Setup → Go live):
 *   <script src="https://YOUR-COPILOT-HOST/copilot-widget.js" data-site-key="pk_..." async></script>
 *   Auto-mounts with the tenant's name, colour, logo, position, launcher icon and page rules. The instance is window.copilot.
 *
 * Identity (signed-in users; anonymous visitors only get knowledge answers and lookups the admin allowed):
 *   window.CopilotSettings = { userToken: "<JWT from your server>" };   // before the install snippet
 *   userToken = HS256 JWT signed on YOUR server with the widget secret: { user_id, email, name, role, exp (≤ 24 h) }.
 *   After login/logout in a single-page app: copilot.setUserToken(token) / copilot.setUserToken(null).
 *
 * Theme: follows <html data-theme="dark|light"> if present, else prefers-color-scheme.
 * Override with opts.theme = "light" | "dark".
 */
(() => {
  const embedScript = document.currentScript; // captured now: it is null once this script has finished running
  if (customElements.get("copilot-widget")) return;

  const ICONS = {
    chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    minus: '<path d="M6 9l6 6 6-6"/>',
    send: '<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>',
    spark: '<path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4M12 16h.01"/>',
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>',
    message: '<path d="M4 4h16v12H8l-4 4z"/><path d="M8 9h8M8 12h5"/>',
  };
  const svg = (name, size = 18) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

  const STYLES = `
  :host {
    --cw-brand: #6d28d9; --cw-brand-hover: #5b21b6; --cw-on-brand: #fff; --cw-brand-soft: #f1ebff;
    --cw-bg: #ffffff; --cw-surface: #f4f4f8; --cw-border: #e6e6ef; --cw-text: #17162a; --cw-muted: #5c5c72; --cw-subtle: #74748a;
    --cw-ok-bg: #ecfdf3; --cw-ok-bd: #bbf0cf; --cw-ok-tx: #166534; --cw-err-bg: #fef2f2; --cw-err-bd: #fbd0d0; --cw-err-tx: #b42318;
    --cw-shadow: 0 24px 60px -12px rgb(17 12 46 / .28), 0 8px 20px -8px rgb(17 12 46 / .18);
    --cw-font: "DM Sans", "Inter", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --cw-ease: cubic-bezier(.16, 1, .3, 1);
    all: initial; position: fixed; z-index: 2147483000; inset: auto 0 0 auto; width: 0; height: 0;
    font-family: var(--cw-font); color: var(--cw-text); -webkit-font-smoothing: antialiased;
  }
  :host([data-dark]) {
    --cw-brand: #8b5cf6; --cw-brand-hover: #a78bfa; --cw-brand-soft: #2a2145;
    --cw-bg: #16161f; --cw-surface: #22222f; --cw-border: #2e2e3e; --cw-text: #ececf4; --cw-muted: #a8a8bc; --cw-subtle: #8f8fa6;
    --cw-ok-bg: #0f2a1c; --cw-ok-bd: #1d4a31; --cw-ok-tx: #86efac; --cw-err-bg: #2c1215; --cw-err-bd: #5a2228; --cw-err-tx: #fca5a5;
    --cw-shadow: 0 24px 60px -12px rgb(0 0 0 / .7), 0 0 0 1px rgb(255 255 255 / .06);
  }
  *, *::before, *::after { box-sizing: border-box; }
  button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; padding: 0; }
  :focus-visible { outline: 2px solid var(--cw-brand); outline-offset: 2px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

  /* ---------- Launcher ---------- */
  .launcher {
    position: fixed; right: 24px; bottom: 24px; width: 60px; height: 60px; border-radius: 50%;
    background: var(--cw-brand); color: var(--cw-on-brand); display: grid; place-items: center;
    box-shadow: 0 8px 24px -4px color-mix(in srgb, var(--cw-brand) 55%, transparent), 0 2px 6px rgb(0 0 0 / .12);
    transition: transform 200ms var(--cw-ease), background 200ms;
  }
  .launcher:hover { transform: scale(1.07); background: var(--cw-brand-hover); }
  .launcher:active { transform: scale(.96); }
  .launcher::before, .launcher::after {
    content: ""; position: absolute; inset: 0; border-radius: 50%; background: var(--cw-brand);
    z-index: -1; animation: cw-pulse 2s cubic-bezier(.2,.6,.4,1) infinite; pointer-events: none;
  }
  .launcher::after { animation-delay: 1s; }
  :host([data-seen]) .launcher::before, :host([data-seen]) .launcher::after { animation: none; opacity: 0; }
  @keyframes cw-pulse { 0% { transform: scale(1); opacity: .45; } 100% { transform: scale(1.75); opacity: 0; } }

  .launcher .ico { position: absolute; display: grid; place-items: center; transition: transform 300ms var(--cw-ease), opacity 200ms; }
  .launcher .ico-close { transform: rotate(-90deg) scale(.5); opacity: 0; }
  :host([data-open]) .launcher .ico-chat { transform: rotate(90deg) scale(.5); opacity: 0; }
  :host([data-open]) .launcher .ico-close { transform: none; opacity: 1; }

  .badge {
    position: absolute; top: 2px; right: 2px; width: 14px; height: 14px; border-radius: 50%;
    background: #ef4444; border: 2px solid var(--cw-bg); transform: scale(0); transition: transform 250ms var(--cw-ease);
  }
  :host([data-unread]:not([data-open])) .badge { transform: scale(1); }

  .tip {
    position: fixed; right: 96px; bottom: 40px; padding: 6px 10px; border-radius: 8px; white-space: nowrap;
    background: #17162a; color: #fff; font-size: 13px; font-weight: 500; line-height: 1.3; pointer-events: none;
    opacity: 0; transform: translateX(6px); transition: opacity 150ms, transform 150ms var(--cw-ease);
    box-shadow: 0 4px 12px rgb(0 0 0 / .18);
  }
  :host([data-dark]) .tip { background: #ececf4; color: #17162a; }
  .tip::after { content: ""; position: absolute; right: -4px; top: 50%; width: 8px; height: 8px; background: inherit; transform: translateY(-50%) rotate(45deg); }
  .launcher:hover + .tip, .launcher:focus-visible + .tip { opacity: 1; transform: none; }
  :host([data-open]) .tip { display: none; }

  /* ---------- Panel ---------- */
  .panel {
    position: fixed; right: 24px; bottom: 100px; width: 380px; height: 600px;
    max-height: calc(100dvh - 124px); max-width: calc(100vw - 48px);
    display: flex; flex-direction: column; overflow: hidden;
    background: var(--cw-bg); border-radius: 16px; box-shadow: var(--cw-shadow);
    transform-origin: bottom right; transform: scale(.4) translateY(40px); opacity: 0; visibility: hidden;
    transition: transform 200ms cubic-bezier(.4,0,1,1), opacity 160ms ease-in, visibility 0s linear 200ms;
  }
  :host([data-open]) .panel {
    transform: none; opacity: 1; visibility: visible;
    transition: transform 250ms var(--cw-ease), opacity 200ms ease-out, visibility 0s;
  }

  .head {
    display: flex; align-items: center; gap: 12px; padding: 14px 12px 14px 16px; flex-shrink: 0;
    background: linear-gradient(135deg, var(--cw-brand), color-mix(in srgb, var(--cw-brand) 70%, #0891b2));
    color: #fff;
  }
  .head .av { width: 40px; height: 40px; border-radius: 50%; background: rgb(255 255 255 / .18); display: grid; place-items: center; position: relative; flex-shrink: 0; }
  .head .av::after { content: ""; position: absolute; right: 0; bottom: 0; width: 11px; height: 11px; border-radius: 50%; background: #22c55e; border: 2px solid color-mix(in srgb, var(--cw-brand) 85%, #0891b2); }
  .head .who { flex: 1; min-width: 0; }
  .head .name { font-weight: 700; font-size: 16px; line-height: 1.2; }
  .head .status { font-size: 12.5px; opacity: .85; }
  .hbtn { width: 36px; height: 36px; border-radius: 10px; display: grid; place-items: center; color: #fff; opacity: .85; transition: background 150ms, opacity 150ms; }
  .hbtn:hover { background: rgb(255 255 255 / .16); opacity: 1; }
  .hbtn:focus-visible { outline-color: #fff; }

  .body { flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 16px; display: flex; flex-direction: column; gap: 4px; scroll-behavior: smooth; }
  .body::-webkit-scrollbar { width: 6px; } .body::-webkit-scrollbar-thumb { background: var(--cw-border); border-radius: 3px; }

  .msg { display: flex; flex-direction: column; max-width: 82%; margin-top: 8px; animation: cw-in 220ms var(--cw-ease); }
  .msg.user { align-self: flex-end; align-items: flex-end; }
  .msg.ai { align-self: flex-start; align-items: flex-start; }
  @keyframes cw-in { from { opacity: 0; transform: translateY(6px); } }
  .bubble { padding: 10px 14px; border-radius: 18px; font-size: 14.5px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; }
  .user .bubble { background: var(--cw-brand); color: var(--cw-on-brand); border-bottom-right-radius: 6px; }
  .ai .bubble { background: var(--cw-surface); color: var(--cw-text); border-bottom-left-radius: 6px; }
  .ai .bubble.err { background: var(--cw-err-bg); color: var(--cw-err-tx); box-shadow: inset 0 0 0 1px var(--cw-err-bd); }
  .srcs { font-size: 12px; color: var(--cw-subtle); margin: 4px 6px 0; }
  .srcs a { color: inherit; text-decoration: underline; }
  .msg.agent { align-self: flex-start; align-items: flex-start; }
  .agent .bubble { background: var(--cw-surface); color: var(--cw-text); border-bottom-left-radius: 6px; box-shadow: inset 3px 0 0 var(--cw-brand); }
  .who-label { font-size: 12px; font-weight: 600; color: var(--cw-muted); margin: 0 6px 3px; }
  .sys { align-self: center; text-align: center; font-size: 12.5px; color: var(--cw-subtle); margin: 10px 12px 2px; }
  .ts { font-size: 11.5px; color: var(--cw-subtle); margin: 4px 6px 0; }

  .act { align-self: flex-start; max-width: 90%; display: flex; gap: 6px; align-items: flex-start; margin-top: 8px;
    font: 12px/1.45 ui-monospace, "SF Mono", Menlo, monospace; padding: 6px 10px; border-radius: 10px; overflow-wrap: anywhere;
    background: var(--cw-ok-bg); color: var(--cw-ok-tx); box-shadow: inset 0 0 0 1px var(--cw-ok-bd); animation: cw-in 220ms var(--cw-ease); }
  .act.err { background: var(--cw-err-bg); color: var(--cw-err-tx); box-shadow: inset 0 0 0 1px var(--cw-err-bd); }
  .act svg { margin-top: 2px; }
  .act::before { content: "debug"; font-weight: 700; opacity: .6; margin-right: 2px; }
  .status-line { font-size: 12px; color: var(--cw-subtle); margin: 4px 6px 0; animation: cw-in 220ms var(--cw-ease); }
  .status-line:empty { display: none; }

  .typing { display: inline-flex; gap: 5px; padding: 14px 16px; }
  .typing i { width: 7px; height: 7px; border-radius: 50%; background: var(--cw-subtle); animation: cw-bounce 1.2s infinite ease-in-out; }
  .typing i:nth-child(2) { animation-delay: .15s; } .typing i:nth-child(3) { animation-delay: .3s; }
  @keyframes cw-bounce { 0%, 60%, 100% { transform: translateY(0); opacity: .45; } 30% { transform: translateY(-6px); opacity: 1; } }

  .welcome { margin: auto 0; padding: 8px 0; animation: cw-in 300ms var(--cw-ease); }
  .welcome .logo { width: 52px; height: 52px; border-radius: 16px; display: grid; place-items: center; color: #fff; margin-bottom: 14px;
    background: linear-gradient(135deg, var(--cw-brand), color-mix(in srgb, var(--cw-brand) 60%, #0891b2)); }
  .welcome h2 { margin: 0 0 6px; font-size: 20px; line-height: 1.25; font-weight: 700; letter-spacing: -.01em; }
  .welcome p { margin: 0 0 20px; font-size: 14.5px; line-height: 1.5; color: var(--cw-muted); }
  .chips { display: flex; flex-direction: column; gap: 8px; }
  .chips.inline { flex-direction: row; flex-wrap: wrap; margin-top: 10px; }
  .chip { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 44px; padding: 10px 14px; text-align: left;
    border-radius: 12px; font-size: 14px; color: var(--cw-text); background: var(--cw-bg); box-shadow: inset 0 0 0 1px var(--cw-border);
    transition: box-shadow 150ms, background 150ms, color 150ms; }
  .chip svg { color: var(--cw-brand); flex-shrink: 0; transition: transform 150ms var(--cw-ease); }
  .chip:hover { background: var(--cw-brand-soft); box-shadow: inset 0 0 0 1px var(--cw-brand); }
  .chip:hover svg { transform: translateX(2px); }
  .chips.inline .chip { min-height: 40px; justify-content: center; }
  .chips.inline .chip.primary { background: var(--cw-brand); color: var(--cw-on-brand); box-shadow: none; }
  .chips.inline .chip.primary svg { color: inherit; }
  .confirm-card { margin-top: 8px; padding: 12px 14px; border-radius: 12px; background: var(--cw-bg); box-shadow: inset 0 0 0 1px var(--cw-border); font-size: 14px; max-width: 82%; }
  .confirm-card.danger { box-shadow: inset 0 0 0 1px var(--cw-err-bd); }
  .confirm-card strong { display: block; margin-bottom: 6px; }
  .confirm-card dl { display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; margin: 0; }
  .confirm-card dt { color: var(--cw-muted, inherit); opacity: .75; } .confirm-card dd { margin: 0; overflow-wrap: anywhere; }

  .foot { padding: 12px 14px 14px; border-top: 1px solid var(--cw-border); flex-shrink: 0; background: var(--cw-bg); }
  .composer { display: flex; align-items: flex-end; gap: 8px; padding: 6px 6px 6px 16px; border-radius: 24px; background: var(--cw-surface);
    box-shadow: inset 0 0 0 1px transparent; transition: box-shadow 150ms, background 150ms; }
  .composer:focus-within { background: var(--cw-bg); box-shadow: inset 0 0 0 1px var(--cw-border); }
  textarea:focus, textarea:focus-visible { outline: none; }
  textarea { flex: 1; min-width: 0; resize: none; border: 0; outline: none; background: transparent; color: var(--cw-text);
    font: 15px/1.45 var(--cw-font); padding: 8px 0; max-height: 120px; height: 38px; }
  textarea::placeholder { color: var(--cw-subtle); }
  .send { width: 38px; height: 38px; border-radius: 50%; background: var(--cw-brand); color: var(--cw-on-brand); display: grid; place-items: center; flex-shrink: 0;
    transition: background 150ms, transform 150ms var(--cw-ease), opacity 150ms; }
  .send:hover:not(:disabled) { background: var(--cw-brand-hover); transform: scale(1.05); }
  .send:disabled { opacity: .4; cursor: not-allowed; }
  .hint { margin: 8px 0 0; text-align: center; font-size: 11.5px; color: var(--cw-subtle); }

  :host([data-position="left"]) .launcher { right: auto; left: 24px; }
  :host([data-position="left"]) .panel { right: auto; left: 24px; transform-origin: bottom left; }
  :host([data-position="left"]) .tip { right: auto; left: 96px; }
  :host([data-position="left"]) .tip::after { right: auto; left: -4px; }
  .launcher .ico img { width: 60px; height: 60px; border-radius: 50%; object-fit: cover; }
  .welcome .logo img { width: 100%; height: 100%; object-fit: contain; border-radius: inherit; }
  @media (max-width: 639px) {
    :host([data-position="left"]) .launcher { left: 16px; }
    .panel { inset: 0; width: 100%; height: 100%; max-width: none; max-height: none; border-radius: 0; transform-origin: bottom right; }
    .head { padding-top: max(14px, env(safe-area-inset-top)); }
    .foot { padding-bottom: max(14px, env(safe-area-inset-bottom)); }
    :host([data-open]) .launcher { opacity: 0; pointer-events: none; transform: scale(.6); }
    .launcher { right: 16px; bottom: 16px; }
    textarea { font-size: 16px; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { animation-duration: 1ms !important; animation-iteration-count: 1 !important; transition-duration: 1ms !important; scroll-behavior: auto !important; }
    .launcher::before, .launcher::after { display: none; }
  }`;

  class CopilotWidget extends HTMLElement {
    constructor() {
      super();
      this.opts = {};
      this.busy = false;
      this.root = this.attachShadow({ mode: "open" });
    }

    configure(opts = {}) {
      this.opts = {
        endpoint: "/copilot",
        title: "Copilot",
        status: "Online",
        placeholder: "Ask me anything...",
        examples: [],
        headers: () => ({}),
        apiKey: "",                                 // tenant's publishable widget key (sent as X-Copilot-Key)
        userToken: "",                              // signed end-user JWT from the site's backend (X-Copilot-User-Token)
        storageKey: "copilot-widget",
        ...opts,
      };
      const k = this.opts.storageKey;
      this.setAttribute("data-position", this.opts.position === "left" ? "left" : "right");
      // A different signed-in user (or sign-out) never sees the previous user's conversation
      const uid = this.uidOf();
      if ((sessionStorage.getItem(k + ":uid") || "") !== uid) ["sid", "history", "handoff"].forEach((x) => sessionStorage.removeItem(k + ":" + x));
      sessionStorage.setItem(k + ":uid", uid);
      this.sessionId = sessionStorage.getItem(k + ":sid") || Math.random().toString(36).slice(2);
      sessionStorage.setItem(k + ":sid", this.sessionId);
      try { this.history = JSON.parse(sessionStorage.getItem(k + ":history")) || []; } catch { this.history = []; }
      this.history = this.history.filter((m) => m.type !== "action"); // debug details are never restored
      if (localStorage.getItem(k + ":seen")) this.setAttribute("data-seen", "");
      else this.setAttribute("data-unread", ""); // first visit: show the dot until the first open
      try { this.handoff = JSON.parse(sessionStorage.getItem(k + ":handoff")) || null; } catch { this.handoff = null; }
      if (this.opts.brandColor) this.style.setProperty("--cw-brand", this.opts.brandColor);
      this.render();
      this.watchTheme();
      if (this.handoff) this.follow();
      return this;
    }

    render() {
      const o = this.opts;
      this.root.innerHTML = `<style>${STYLES}</style>
        <button class="launcher" type="button" aria-label="Open ${esc(o.title)} chat" aria-expanded="false" aria-controls="cw-panel">
          <span class="ico ico-chat">${this.launcherIcon()}</span>
          <span class="ico ico-close">${svg("x", 26)}</span>
          <span class="badge" aria-hidden="true"></span>
        </button>
        <span class="tip" aria-hidden="true">Ask ${esc(o.title)}</span>
        <section class="panel" id="cw-panel" role="dialog" aria-label="${esc(o.title)} chat" aria-hidden="true">
          <header class="head">
            <div class="av" aria-hidden="true">${this.avatar(20)}</div>
            <div class="who"><div class="name">${esc(o.title)}</div><div class="status" data-status>${esc(o.status)}</div></div>
            <button class="hbtn" data-act="reset" type="button" aria-label="New conversation" title="New conversation">${svg("refresh", 18)}</button>
            <button class="hbtn" data-act="min" type="button" aria-label="Minimize chat" title="Minimize">${svg("minus", 20)}</button>
            <button class="hbtn" data-act="close" type="button" aria-label="Close chat" title="Close">${svg("x", 20)}</button>
          </header>
          <div class="body" role="log" aria-live="polite" aria-label="Conversation"></div>
          <form class="foot">
            <div class="composer">
              <label class="sr" for="cw-input">Message ${esc(o.title)}</label>
              <textarea id="cw-input" rows="1" maxlength="2000" placeholder="${esc(o.placeholder)}" enterkeyhint="send"></textarea>
              <button class="send" type="submit" aria-label="Send message" disabled>${svg("send", 17)}</button>
            </div>
            ${o.hint ? `<p class="hint">${esc(o.hint)}</p>` : ""}
          </form>
        </section>`;

      const $ = (s) => this.root.querySelector(s);
      this.$launcher = $(".launcher"); this.$panel = $(".panel"); this.$body = $(".body");
      this.$input = $("textarea"); this.$send = $(".send"); this.$form = $("form");

      this.$launcher.onclick = () => this.toggle();
      $('[data-act="min"]').onclick = () => this.close();
      $('[data-act="close"]').onclick = () => this.close();
      $('[data-act="reset"]').onclick = () => this.reset();
      this.$form.onsubmit = (e) => { e.preventDefault(); this.send(this.$input.value); };
      this.$input.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        if (e.isComposing || e.keyCode === 229 || e.repeat) return;
        this.send(this.$input.value);
      });
      this.$input.addEventListener("input", () => this.autosize());
      this.root.addEventListener("keydown", (e) => { if (e.key === "Escape" && this.isOpen) { e.stopPropagation(); this.close(); } });
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && this.isOpen) this.close(); });

      this.renderHistory();
    }

    watchTheme() {
      const apply = () => {
        const forced = this.opts.theme;
        const attr = document.documentElement.dataset.theme;
        const dark = forced ? forced === "dark" : attr ? attr === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
        this.toggleAttribute("data-dark", dark);
      };
      apply();
      new MutationObserver(apply).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] });
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", apply);
    }

    get isOpen() { return this.hasAttribute("data-open"); }
    toggle() { this.isOpen ? this.close() : this.open(); }

    open() {
      this.setAttribute("data-open", "");
      this.removeAttribute("data-unread");
      if (!this.hasAttribute("data-seen")) { this.setAttribute("data-seen", ""); localStorage.setItem(this.opts.storageKey + ":seen", "1"); }
      this.$launcher.setAttribute("aria-expanded", "true");
      this.$launcher.setAttribute("aria-label", `Close ${this.opts.title} chat`);
      this.$panel.setAttribute("aria-hidden", "false");
      this.scrollDown(true);
      setTimeout(() => this.$input.focus({ preventScroll: true }), 60);
    }

    close() {
      if (!this.isOpen) return;
      this.removeAttribute("data-open");
      this.$launcher.setAttribute("aria-expanded", "false");
      this.$launcher.setAttribute("aria-label", `Open ${this.opts.title} chat`);
      this.$panel.setAttribute("aria-hidden", "true");
      this.$launcher.focus({ preventScroll: true });
    }

    async reset() {
      try { await fetch(this.opts.endpoint + "/reset", { method: "POST", headers: this.headers(), body: JSON.stringify({ sessionId: this.sessionId }) }); } catch {}
      this.history = []; this.save(); this.renderHistory();
      this.setHandoff(null);
      this.$input.focus();
    }

    // ---- Human handoff: follow the conversation live once the team is involved ----
    setHandoff(h) {
      this.handoff = h;
      const k = this.opts.storageKey + ":handoff";
      if (h) sessionStorage.setItem(k, JSON.stringify(h)); else { sessionStorage.removeItem(k); this.stream?.close(); this.stream = null; }
      const st = this.root?.querySelector("[data-status]");
      if (st) st.textContent = !h ? this.opts.status : h.agent ? `${h.agent.name} from the team` : h.status === "waiting" ? "Waiting for the team…" : this.opts.status;
    }
    follow() {
      const h = this.handoff;
      if (!h || this.stream || typeof EventSource === "undefined") return;
      const q = `conversationId=${encodeURIComponent(h.conversationId)}&token=${encodeURIComponent(h.token)}${this.opts.apiKey ? `&key=${encodeURIComponent(this.opts.apiKey)}` : ""}`;
      this.setHandoff(h);
      const catchUp = async () => {
        try {
          const r = await (await fetch(`${this.opts.endpoint}/messages?${q}&after=${encodeURIComponent(this.handoff?.since || "")}`, { headers: this.headers() })).json();
          if (r.error) return this.setHandoff(null);
          r.messages.forEach((m) => this.incoming(m));
          this.applyStatus(r);
        } catch {}
      };
      this.stream = new EventSource(`${this.opts.endpoint}/events?${q}`);
      this.stream.onopen = catchUp;
      this.stream.addEventListener("message", (e) => this.incoming(JSON.parse(e.data)));
      this.stream.addEventListener("agent_joined", (e) => { const a = JSON.parse(e.data); this.handoff && this.setHandoff({ ...this.handoff, status: "human", agent: { name: a.name } }); });
      this.stream.addEventListener("status", (e) => this.applyStatus(JSON.parse(e.data)));
    }
    incoming(m) {
      const h = this.handoff;
      if (!h || (h.seen || []).includes(m.id) || m.role === "ai") return;
      this.setHandoff({ ...h, since: m.createdAt > (h.since || "") ? m.createdAt : h.since, seen: [...(h.seen || []), m.id].slice(-200) });
      this.push(m.role === "agent" ? { role: "agent", name: m.authorName, text: m.text, ts: Date.parse(m.createdAt) } : { role: "system", text: m.text, ts: Date.parse(m.createdAt) });
    }
    applyStatus(s) {
      if (!this.handoff) return;
      if (s.status === "closed" || s.status === "open" || s.status === "resolved") return this.setHandoff(null); // back to the AI
      this.setHandoff({ ...this.handoff, status: s.status, agent: s.agent || this.handoff.agent || null });
    }

    // Who the conversation belongs to, for keeping users' chats apart in this browser (not a security check:
    // the server verifies the token's signature)
    uidOf() {
      const t = this.opts.userToken;
      if (t) { try { const p = JSON.parse(atob(t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))); return `t:${p.company_id || ""}:${p.user_id || p.sub || p.test_user_id || ""}:${p.role || ""}`; } catch { return "t:?"; } }
      return this.opts.user?.id ? String(this.opts.user.id) : "";
    }
    // Sign in / out with a new token (single-page apps, or the test page): a different user starts a fresh conversation
    setUserToken(token) {
      const was = this.uidOf();
      this.opts.userToken = token || "";
      const now = this.uidOf();
      if (was === now) return this;
      const k = this.opts.storageKey;
      sessionStorage.setItem(k + ":uid", now);
      this.setHandoff(null);
      this.sessionId = Math.random().toString(36).slice(2); sessionStorage.setItem(k + ":sid", this.sessionId);
      this.history = []; this.save(); this.renderHistory();
      return this;
    }
    headers() {
      const tok = this.opts.userToken ? { "X-Copilot-User-Token": this.opts.userToken } : {};
      const u = this.opts.user, ident = !this.opts.userToken && u?.id ? { "X-Copilot-Identity": btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ id: u.id, email: u.email, role: u.role, name: u.name, hash: u.hash })))) } : {};
      return { "Content-Type": "application/json", ...(this.opts.apiKey ? { "X-Copilot-Key": this.opts.apiKey } : {}), ...tok, ...ident, ...this.opts.headers() };
    }
    // Sign a user in or out (single-page apps): starts a fresh conversation when the user changes
    identify(user) {
      const was = this.opts.user?.id ? String(this.opts.user.id) : "", now = user?.id ? String(user.id) : "";
      this.opts.user = user && user.id ? user : null;
      if (was === now) return this;
      const k = this.opts.storageKey;
      sessionStorage.setItem(k + ":uid", now);
      this.setHandoff(null);
      this.sessionId = Math.random().toString(36).slice(2); sessionStorage.setItem(k + ":sid", this.sessionId);
      this.history = []; this.save(); this.renderHistory();
      return this;
    }
    save() { sessionStorage.setItem(this.opts.storageKey + ":history", JSON.stringify(this.history.slice(-200))); }
    scrollDown(instant) {
      const b = this.$body; if (!b) return;
      if (instant) { b.style.scrollBehavior = "auto"; b.scrollTop = b.scrollHeight; b.style.scrollBehavior = ""; }
      else b.scrollTop = b.scrollHeight;
    }
    autosize() {
      const t = this.$input; t.style.height = "38px"; t.style.height = Math.min(t.scrollHeight, 120) + "px";
      this.$send.disabled = this.busy || !t.value.trim();
    }

    renderHistory() {
      this.$body.innerHTML = "";
      if (!this.history.length) return this.renderWelcome();
      for (const m of this.history) this.$body.appendChild(this.node(m));
      this.scrollDown(true);
    }

    safeImg(u) { return /^(https?:\/\/|data:image\/(png|jpe?g|gif|webp);base64,)/i.test(String(u || "")); }
    launcherIcon() {
      const o = this.opts;
      if (o.launcherIcon === "custom" && this.safeImg(o.launcherImageUrl)) return `<img src="${esc(o.launcherImageUrl)}" alt="">`;
      return svg(ICONS[o.launcherIcon] && ["chat", "spark", "help", "message"].includes(o.launcherIcon) ? o.launcherIcon : "chat", 26);
    }

    // Company avatar (http(s) or raster data URL only), else the default mark
    avatar(size) {
      const u = String(this.opts.avatarUrl || "");
      return /^(https?:\/\/|data:image\/(png|jpe?g|gif|webp);base64,)/i.test(u) ? `<img src="${esc(u)}" alt="" width="${size * 1.6}" height="${size * 1.6}" style="width:100%;height:100%;object-fit:cover;border-radius:inherit">` : svg("spark", size);
    }

    renderWelcome() {
      const o = this.opts;
      const w = document.createElement("div");
      w.className = "welcome";
      w.innerHTML = `<div class="logo" aria-hidden="true">${this.safeImg(o.logoUrl) ? `<img src="${esc(o.logoUrl)}" alt="">` : this.avatar(26)}</div>
        <h2>Hi there! How can I help?</h2>
        <p class="wtext">${esc(o.greeting || `I'm your ${o.title}. Ask a question or tell me what to do.`)}</p>
        <div class="chips">${o.examples.slice(0, 4).map((t) => `<button type="button" class="chip"><span>${esc(t)}</span>${svg("arrow", 16)}</button>`).join("")}</div>`;
      w.querySelectorAll(".chip").forEach((b) => (b.onclick = () => this.send(b.textContent)));
      this.$body.appendChild(w);
      if (typeof o.welcome === "function") Promise.resolve(o.welcome()).then((txt) => { if (txt) { const p = w.querySelector(".wtext"); if (p) p.textContent = txt; } }).catch(() => {});
    }

    node(m) {
      const el = document.createElement("div");
      if (m.type === "action") {
        el.className = "act" + (m.ok ? "" : " err");
        el.innerHTML = svg(m.ok ? "check" : "alert", 13);
        el.append(m.text);
        return el;
      }
      if (m.role === "system") { el.className = "sys"; el.setAttribute("role", "status"); el.textContent = m.text; return el; }
      el.className = "msg " + m.role;
      el.innerHTML = `<div class="bubble${m.error ? " err" : ""}"></div><time class="ts" datetime="${new Date(m.ts).toISOString()}">${time(m.ts)}</time>`;
      el.firstChild.textContent = m.text;
      if (m.role === "agent" && m.name) { const n = document.createElement("div"); n.className = "who-label"; n.textContent = m.name; el.prepend(n); }
      if (m.sources?.length) {
        const list = document.createElement("div");
        list.className = "srcs";
        list.append("Source" + (m.sources.length > 1 ? "s" : "") + ": ");
        m.sources.forEach((s, i) => {
          // Pages link (new tab); files show their name and section, Q&A its name, both without a link
          const link = s.url && /^https?:/i.test(s.url) && s.sourceType !== "file" && s.sourceType !== "qa";
          const a = document.createElement(link ? "a" : "span");
          if (link) { a.href = s.url; a.target = "_blank"; a.rel = "noopener noreferrer"; }
          a.textContent = s.fileName ? s.fileName + (s.section ? " › " + s.section : "") : s.title || s.sourceName;
          list.append(...(i ? [", ", a] : [a]));
        });
        el.insertBefore(list, el.lastChild);
      }
      return el;
    }

    push(m) {
      this.$body.querySelector(".welcome")?.remove();
      m.ts ??= Date.now();
      this.history.push(m); this.save();
      this.$body.appendChild(this.node(m));
      this.scrollDown();
      if (m.role === "ai" && !this.isOpen) this.setAttribute("data-unread", "");
    }

    typing() {
      const el = document.createElement("div");
      el.className = "msg ai";
      el.innerHTML = `<div class="bubble typing" aria-hidden="true"><i></i><i></i><i></i></div><div class="status-line" role="status" aria-live="polite"><span class="sr">${esc(this.opts.title)} is typing</span></div>`;
      this.$body.appendChild(el); this.scrollDown();
      // Friendly progress text while an action runs, e.g. "Updating invoice…"
      el.status = (text) => { el.querySelector(".status-line").textContent = text; this.scrollDown(); };
      return el;
    }

    confirmChips(pending) {
      // Connected-service actions: a card with exactly what will be sent; only the Confirm button runs it
      if (pending.details?.length) {
        const card = document.createElement("div");
        card.className = `confirm-card confirm${pending.destructive ? " danger" : ""}`;
        card.setAttribute("role", "group"); card.setAttribute("aria-label", "Confirm this action");
        card.innerHTML = `<strong>${esc(pending.destructive ? "Please confirm: this can't be undone" : "Please confirm")}</strong><dl>${pending.details.map((x) => `<dt>${esc(x.label)}</dt><dd>${esc(x.value)}</dd>`).join("")}</dl>`;
        this.$body.appendChild(card);
      }
      const d = document.createElement("div");
      d.className = "chips inline confirm";
      d.innerHTML = `<button type="button" class="chip primary">${svg("check", 15)}<span>${pending.destructive ? "Confirm delete" : "Confirm"}</span></button>
        <button type="button" class="chip">${svg("x", 15)}<span>Cancel</span></button>`;
      const [ok, no] = d.querySelectorAll("button");
      ok.onclick = () => this.send(pending.requireButton ? "Confirm" : pending.destructive ? "confirm delete" : "yes", true);
      no.onclick = () => this.send("no", false);
      this.$body.appendChild(d); this.scrollDown();
    }

    // After repeated failures: one tap asks for a person (the server hands the conversation to the team)
    handoffChip() {
      const d = document.createElement("div");
      d.className = "chips inline confirm";
      d.innerHTML = `<button type="button" class="chip primary"><span>Talk to a person</span></button><button type="button" class="chip"><span>No thanks</span></button>`;
      const [yes, no] = d.querySelectorAll("button");
      yes.onclick = () => { d.remove(); this.talkToPerson(); };
      no.onclick = () => d.remove();
      this.$body.appendChild(d); this.scrollDown();
    }

    // Talk to a person: the server decides the reason from the offer it made (no_docs_answer, ai_failed…);
    // if that call fails, ask for a person in the chat instead
    async talkToPerson() {
      if (this.busy) return;
      this.busy = true;
      let data = null, status = 0;
      try { const r = await fetch(this.opts.endpoint + "/handoff", { method: "POST", headers: this.headers(), body: JSON.stringify({ sessionId: this.sessionId }) }); status = r.status; data = await r.json(); } catch {}
      this.busy = false;
      if (!data?.handoff && status !== 429 && status !== 409) return this.send("I'd like to talk to a person");
      this.push({ role: "user", text: "I'd like to talk to a person" });
      if (!data?.handoff) return this.push({ role: "ai", text: data?.error || "Sorry, that isn't available right now.", error: true });
      if (data.reply) this.push({ role: "ai", text: data.reply });
      if (data.handoff.token) { this.setHandoff({ conversationId: data.handoff.conversationId, token: data.handoff.token, status: data.handoff.status, since: new Date().toISOString(), seen: [] }); this.follow(); }
    }

    async send(text, confirm) {
      text = String(text || "").trim();
      if (!text || this.busy) return;
      this.$body.querySelectorAll(".confirm").forEach((x) => x.remove());
      this.push({ role: "user", text });
      this.$input.value = ""; this.busy = true; this.autosize();
      const wait = this.typing();
      if (this.opts.preview) { setTimeout(() => { wait.remove(); this.push({ role: "ai", text: "This is a preview. Answers appear here on your website." }); this.busy = false; }, 500); return; }
      try {
        const debug = this.opts.debug ?? new URLSearchParams(location.search).get("debug") === "1";
        const r = await fetch(this.opts.endpoint + "/chat", { method: "POST", headers: this.headers(), body: JSON.stringify({ message: text, sessionId: this.sessionId, confirm, stream: true, ...(debug && { debug: true }) }) });
        let data;
        if (r.status === 429) data = { error: "You're sending messages too fast. Please wait a moment." };
        else if ((r.headers.get("content-type") || "").includes("ndjson") && r.body) {
          // Streamed: status lines while tools run, then the final result
          const reader = r.body.getReader(), dec = new TextDecoder();
          let buf = "";
          for (;;) {
            const { value, done } = await reader.read();
            buf += dec.decode(value || new Uint8Array(), { stream: !done });
            let i;
            while ((i = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
              if (!line) continue;
              const ev = JSON.parse(line);
              if (ev.status) wait.status(ev.status); else data = ev.result || ev;
            }
            if (done) break;
          }
          data ||= { error: "Sorry, something went wrong. Please try again." };
        } else data = await r.json();
        wait.remove();
        if (data.error) return this.push({ role: "ai", text: data.error, error: true });
        // Raw tool calls only in debug mode (enabled by the company's admin)
        for (const a of data.debug?.actions || []) this.push({ type: "action", ok: a.ok, text: `${a.tool}(${JSON.stringify(a.args)})${a.ok ? "" : " → " + (a.error || "not allowed")}` });
        if (data.queued) { if (data.handoff && this.handoff) this.setHandoff({ ...this.handoff, ...data.handoff }); return; }
        this.push({ role: "ai", text: data.reply || "(Empty response)", sources: (data.sources || []).slice(0, 4).map(({ title, url, sourceName, section, fileName, sourceType }) => ({ title, url, sourceName, section, fileName, sourceType })) });
        if (data.pending) this.confirmChips(data.pending);
        if (data.handoffOffered && !data.handoff) this.handoffChip();
        if (data.handoff?.token) { this.setHandoff({ conversationId: data.handoff.conversationId, token: data.handoff.token, status: data.handoff.status, since: new Date().toISOString(), seen: [] }); this.follow(); }
        this.opts.onReply?.(data);
      } catch (e) {
        wait.remove();
        this.push({ role: "ai", text: "Sorry, I couldn't connect just now. Please check your connection and try again.", error: true });
      } finally {
        this.busy = false; this.autosize();
        if (this.isOpen) this.$input.focus({ preventScroll: true });
      }
    }
  }

  customElements.define("copilot-widget", CopilotWidget);
  window.CopilotWidget = {
    mount(opts) {
      const el = document.createElement("copilot-widget");
      document.body.appendChild(el);
      return el.configure(opts);
    },
  };

  // One-tag embed: <script src=".../copilot-widget.js" data-site-key="pk_...">
  const siteKey = embedScript?.dataset.siteKey;
  if (siteKey) {
    const endpoint = new URL(embedScript.src, location.href).origin + "/copilot";
    const start = async () => {
      let cfg = {};
      try { cfg = await (await fetch(endpoint + "/config", { headers: { "X-Copilot-Key": siteKey } })).json(); } catch {}
      window.copilot = window.CopilotWidget.mount({
        endpoint, apiKey: siteKey, storageKey: "copilot-" + siteKey.slice(0, 10),
        ...(cfg.title && { title: cfg.title }), ...(cfg.brandColor && { brandColor: cfg.brandColor }), ...(cfg.welcome && { greeting: cfg.welcome }), ...(cfg.avatarUrl && { avatarUrl: cfg.avatarUrl }),
        ...(cfg.position && { position: cfg.position }), ...(cfg.launcherIcon && { launcherIcon: cfg.launcherIcon }), ...(cfg.launcherImageUrl && { launcherImageUrl: cfg.launcherImageUrl }), ...(cfg.logoUrl && { logoUrl: cfg.logoUrl }),
        ...(window.CopilotConfig || {}),
        ...(window.CopilotSettings?.userToken && { userToken: window.CopilotSettings.userToken }),
      });
      // Page rules: show on all pages, only on some, or everywhere except some (re-checked on navigation)
      const pats = (cfg.pagePatterns || []).map((p) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}/?$`));
      const shown = () => { const hit = pats.some((r) => r.test(location.pathname)); return !cfg.showOn || cfg.showOn === "all" || (cfg.showOn === "only" ? hit : !hit); };
      let last = "";
      const check = () => { if (location.href === last) return; last = location.href; const on = shown(); window.copilot.style.display = on ? "" : "none"; if (!on && window.copilot.isOpen) window.copilot.close(); };
      check(); addEventListener("popstate", check); setInterval(check, 1000);
    };
    document.body ? start() : addEventListener("DOMContentLoaded", start);
  }
})();
