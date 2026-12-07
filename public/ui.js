// Shared UI helpers: theme, icons (Lucide paths), toasts, confirm modal, code blocks with copy.
(function () {
  const root = document.documentElement;
  root.dataset.theme = localStorage.getItem("theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

  const P = {
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
    moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
    sparkles: '<path d="M9.94 15.5A2 2 0 0 0 8.5 14.06l-6.14-1.58a.5.5 0 0 1 0-.96L8.5 9.94A2 2 0 0 0 9.94 8.5l1.58-6.14a.5.5 0 0 1 .96 0L14.06 8.5A2 2 0 0 0 15.5 9.94l6.14 1.58a.5.5 0 0 1 0 .96L15.5 14.06a2 2 0 0 0-1.44 1.44l-1.58 6.14a.5.5 0 0 1-.96 0z"/><path d="M20 3v4M22 5h-4"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    circleCheck: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    circle: '<circle cx="12" cy="12" r="10"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    chevronRight: '<path d="m9 18 6-6-6-6"/>',
    arrowRight: '<path d="M5 12h14M12 5l7 7-7 7"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
    inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    zap: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
    table: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>',
  };
  const icon = (name, cls = "icon") => `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[name] || ""}</svg>`;
  const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  function setTheme(t) { root.dataset.theme = t; localStorage.setItem("theme", t); document.dispatchEvent(new CustomEvent("themechange", { detail: t })); }
  function toggleTheme() { setTheme(root.dataset.theme === "dark" ? "light" : "dark"); }
  // Wires any [data-theme-toggle] button: swaps its icon and label
  function bindThemeToggles(scope = document) {
    const paint = () => { for (const b of scope.querySelectorAll("[data-theme-toggle]")) { const dark = root.dataset.theme === "dark"; b.innerHTML = icon(dark ? "sun" : "moon"); b.setAttribute("aria-label", dark ? "Switch to light mode" : "Switch to dark mode"); b.title = b.getAttribute("aria-label"); } };
    for (const b of scope.querySelectorAll("[data-theme-toggle]")) b.onclick = toggleTheme;
    document.addEventListener("themechange", paint); paint();
  }

  function toasts() { let el = document.querySelector(".toasts"); if (!el) { el = document.createElement("div"); el.className = "toasts"; el.setAttribute("role", "status"); el.setAttribute("aria-live", "polite"); document.body.append(el); } return el; }
  function toast(message, type = "info", ms = 3600) {
    const t = document.createElement("div");
    t.className = "toast " + type;
    t.innerHTML = icon(type === "success" ? "circleCheck" : type === "error" ? "alert" : "info") + `<span>${esc(message)}</span>`;
    toasts().append(t);
    setTimeout(() => { t.classList.add("leaving"); setTimeout(() => t.remove(), 250); }, ms);
  }

  // Promise-based confirm in a styled, accessible <dialog>
  function uiConfirm(message, { title = "Are you sure?", confirmLabel = "Confirm", danger = true } = {}) {
    return new Promise((resolve) => {
      const d = document.createElement("dialog");
      d.className = "modal";
      d.setAttribute("aria-labelledby", "mdl-t");
      d.innerHTML = `<form method="dialog"><div class="modal-body"><h2 id="mdl-t">${esc(title)}</h2><p>${esc(message)}</p></div>
        <div class="modal-actions"><button class="btn secondary" value="no">Cancel</button><button class="btn ${danger ? "danger" : ""}" value="yes">${esc(confirmLabel)}</button></div></form>`;
      document.body.append(d);
      d.addEventListener("close", () => { resolve(d.returnValue === "yes"); d.remove(); });
      d.showModal();
      d.querySelector('[value="no"]').focus();
    });
  }

  // Minimal highlighter for HTML / JS / Python / PHP snippets. Input is plain text.
  function highlight(text) {
    const out = [];
    const re = /(<!--[\s\S]*?-->|\/\/[^\n]*|#[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|<\/?[a-zA-Z][\w-]*|\/?>|\b(?:const|let|var|function|return|import|require|new|await|async|window|null|true|false)\b|\b[a-zA-Z-]+(?==))/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      out.push(esc(text.slice(last, m.index)));
      const s = m[0];
      const cls = s.startsWith("<!--") || s.startsWith("//") || s.startsWith("#") ? "com" : /^["'`]/.test(s) ? "str" : /^<\/?[a-zA-Z]|^\/?>$/.test(s) ? "tag" : text[m.index + s.length] === "=" ? "attr" : "kw";
      out.push(`<span class="tok-${cls}">${esc(s)}</span>`);
      last = m.index + s.length;
    }
    out.push(esc(text.slice(last)));
    return out.join("");
  }
  // Returns a code block (header label + copy button). data-code holds the raw text.
  function codeBlock(text, label = "HTML", id = "") {
    return `<div class="code-block"><div class="code-head"><span>${esc(label)}</span><button type="button" class="copy-btn" data-copy>${icon("copy")}<span>Copy</span></button></div><pre${id ? ` id="${id}"` : ""}><code>${highlight(text)}</code></pre></div>`;
  }
  function setCode(pre, text) { pre.innerHTML = `<code>${highlight(text)}</code>`; }
  async function copyText(btn, text) {
    try { await navigator.clipboard.writeText(text); }
    catch { const ta = document.createElement("textarea"); ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
    const label = btn.querySelector("span"), prev = label ? label.textContent : btn.textContent;
    btn.classList.add("copied");
    if (label) { btn.querySelector("svg").outerHTML = icon("check"); label.textContent = "Copied!"; } else btn.textContent = "Copied!";
    clearTimeout(btn._t);
    btn._t = setTimeout(() => { btn.classList.remove("copied"); if (label) { btn.querySelector("svg").outerHTML = icon("copy"); label.textContent = prev; } else btn.textContent = prev; }, 1800);
  }
  // One delegated listener for every [data-copy] button inside a .code-block
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-copy]");
    if (!b) return;
    const pre = b.closest(".code-block")?.querySelector("pre");
    if (pre) copyText(b, pre.textContent);
  });

  window.UI = { icon, esc, toast, uiConfirm, highlight, codeBlock, setCode, copyText, toggleTheme, setTheme, bindThemeToggles };
})();
