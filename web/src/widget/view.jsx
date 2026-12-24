/** @jsxImportSource preact */
// What the widget shows, as Preact components (React-style, a few kB). All state lives in element.js, which draws <Widget w={…}>.
import styles from "./widget.css?inline";

const ICONS = {
  chat: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
  x: <path d="M18 6 6 18M6 6l12 12" />,
  minus: <path d="M6 9l6 6 6-6" />,
  send: <path d="M22 2 11 13M22 2l-7 20-4-9-9-4z" />,
  spark: <path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z" />,
  refresh: <path d="M3 12a9 9 0 0 1 15.5-6.2L21 8M21 3v5h-5M21 12a9 9 0 0 1-15.5 6.2L3 16M3 21v-5h5" />,
  check: <path d="M20 6 9 17l-5-5" />,
  alert: <><circle cx="12" cy="12" r="9" /><path d="M12 8v4M12 16h.01" /></>,
  arrow: <path d="M5 12h14M13 6l6 6-6 6" />,
  help: <><circle cx="12" cy="12" r="9" /><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01" /></>,
  message: <><path d="M4 4h16v12H8l-4 4z" /><path d="M8 9h8M8 12h5" /></>,
};
const Icon = ({ name, size = 18 }) => <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">{ICONS[name]}</svg>;
const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const safeImg = (u) => /^(https?:\/\/|data:image\/(png|jpe?g|gif|webp);base64,)/i.test(String(u || "")); // http(s) or a raster data URL

function LauncherIcon({ o }) {
  if (o.launcherIcon === "custom" && safeImg(o.launcherImageUrl)) return <img src={o.launcherImageUrl} alt="" />;
  return <Icon name={["chat", "spark", "help", "message"].includes(o.launcherIcon) ? o.launcherIcon : "chat"} size={26} />;
}
const Avatar = ({ o, size }) => (safeImg(o.avatarUrl) ? <img src={o.avatarUrl} alt="" width={size * 1.6} height={size * 1.6} style="width:100%;height:100%;object-fit:cover;border-radius:inherit" /> : <Icon name="spark" size={size} />);

const Welcome = ({ w, o }) => (
  <div class="welcome">
    <div class="logo" aria-hidden="true">{safeImg(o.logoUrl) ? <img src={o.logoUrl} alt="" /> : <Avatar o={o} size={26} />}</div>
    <h2>Hi there! How can I help?</h2>
    <p class="wtext">{w.welcomeText || o.greeting || `I'm your ${o.title}. Ask a question or tell me what to do.`}</p>
    <div class="chips">{o.examples.slice(0, 4).map((t) => <button type="button" class="chip" onClick={() => w.send(t)}><span>{t}</span><Icon name="arrow" size={16} /></button>)}</div>
  </div>
);

// Pages link (new tab); files show their name and section, Q&A its name, both without a link
function Source({ s }) {
  const label = s.fileName ? s.fileName + (s.section ? " › " + s.section : "") : s.title || s.sourceName;
  const link = s.url && /^https?:/i.test(s.url) && s.sourceType !== "file" && s.sourceType !== "qa";
  return link ? <a href={s.url} target="_blank" rel="noopener noreferrer">{label}</a> : <span>{label}</span>;
}
function Message({ m }) {
  if (m.type === "action") return <div class={"act" + (m.ok ? "" : " err")}><Icon name={m.ok ? "check" : "alert"} size={13} />{m.text}</div>;
  if (m.role === "system") return <div class="sys" role="status">{m.text}</div>;
  return (
    <div class={"msg " + m.role}>
      {m.role === "agent" && m.name && <div class="who-label">{m.name}</div>}
      <div class={"bubble" + (m.error ? " err" : "")}>{m.text}</div>
      {m.sources?.length > 0 && <div class="srcs">{m.sources.length > 1 ? "Sources: " : "Source: "}{m.sources.map((s, i) => <>{i > 0 && ", "}<Source s={s} /></>)}</div>}
      <time class="ts" datetime={new Date(m.ts).toISOString()}>{time(m.ts)}</time>
    </div>
  );
}
// Three dots, or friendly progress text while an action runs, e.g. "Updating invoice…"
const Typing = ({ title, text }) => (
  <div class="msg ai">
    <div class="bubble typing" aria-hidden="true"><i /><i /><i /></div>
    <div class="status-line" role="status" aria-live="polite">{text || <span class="sr">{title} is typing</span>}</div>
  </div>
);
const Chip = ({ primary, icon, onClick, children }) => <button type="button" class={"chip" + (primary ? " primary" : "")} onClick={onClick}>{icon && <Icon name={icon} size={15} />}<span>{children}</span></button>;

// A change waits for the user. Connected-service actions show a card with exactly what will be sent; only the button runs them.
const Confirm = ({ w, p }) => (
  <>
    {p.details?.length > 0 && (
      <div class={"confirm-card confirm" + (p.destructive ? " danger" : "")} role="group" aria-label="Confirm this action">
        <strong>{p.destructive ? "Please confirm: this can't be undone" : "Please confirm"}</strong>
        <dl>{p.details.map((x) => <><dt>{x.label}</dt><dd>{x.value}</dd></>)}</dl>
      </div>
    )}
    <div class="chips inline confirm">
      <Chip primary icon="check" onClick={() => w.send(p.requireButton ? "Confirm" : p.destructive ? "confirm delete" : "yes", true)}>{p.destructive ? "Confirm delete" : "Confirm"}</Chip>
      <Chip icon="x" onClick={() => w.send("no", false)}>Cancel</Chip>
    </div>
  </>
);
const HandoffOffer = ({ w }) => <div class="chips inline confirm"><Chip primary onClick={() => w.answerOffer(true)}>Talk to a person</Chip><Chip onClick={() => w.answerOffer(false)}>No thanks</Chip></div>;

function statusText({ handoff: h, opts }) {
  if (h?.agent) return `${h.agent.name} from the team`;
  return h?.status === "waiting" ? "Waiting for the team…" : opts.status;
}
function onKeyDown(e, w) {
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
  e.preventDefault();
  if (e.isComposing || e.keyCode === 229 || e.repeat) return; // Enter that only picks a word in an input method
  w.send(e.currentTarget.value);
}

export function Widget({ w }) {
  const o = w.opts, open = w.isOpen;
  const head = (act, label, title, icon, size, onClick) => <button class="hbtn" data-act={act} type="button" aria-label={label} title={title} onClick={onClick}><Icon name={icon} size={size} /></button>;
  return (
    <>
      <style>{styles}</style>
      <button class="launcher" type="button" aria-label={`${open ? "Close" : "Open"} ${o.title} chat`} aria-expanded={String(open)} aria-controls="cw-panel" onClick={() => w.toggle()}>
        <span class="ico ico-chat"><LauncherIcon o={o} /></span>
        <span class="ico ico-close"><Icon name="x" size={26} /></span>
        <span class="badge" aria-hidden="true" />
      </button>
      <span class="tip" aria-hidden="true">{`Ask ${o.title}`}</span>
      <section class="panel" id="cw-panel" role="dialog" aria-label={`${o.title} chat`} aria-hidden={String(!open)}>
        <header class="head">
          <div class="av" aria-hidden="true"><Avatar o={o} size={20} /></div>
          <div class="who"><div class="name">{o.title}</div><div class="status" data-status="">{statusText(w)}</div></div>
          {head("reset", "New conversation", "New conversation", "refresh", 18, () => w.reset())}
          {head("min", "Minimize chat", "Minimize", "minus", 20, () => w.close())}
          {head("close", "Close chat", "Close", "x", 20, () => w.close())}
        </header>
        <div class="body" role="log" aria-live="polite" aria-label="Conversation">
          {w.history.length ? w.history.map((m, i) => <Message key={i} m={m} />) : <Welcome key="welcome" w={w} o={o} />}
          {w.pending && <Confirm key="confirm" w={w} p={w.pending} />}
          {w.offer && <HandoffOffer key="offer" w={w} />}
          {w.typing && <Typing key="typing" title={o.title} text={w.typing.text} />}
        </div>
        <form class="foot" onSubmit={(e) => { e.preventDefault(); w.send(w.$input.value); }}>
          <div class="composer">
            <label class="sr" for="cw-input">Message {o.title}</label>
            <textarea id="cw-input" rows={1} maxlength={2000} placeholder={o.placeholder} enterkeyhint="send" onKeyDown={(e) => onKeyDown(e, w)} onInput={() => w.autosize()} />
            <button class="send" type="submit" aria-label="Send message" disabled={!w.canSend}><Icon name="send" size={17} /></button>
          </div>
          {o.hint && <p class="hint">{o.hint}</p>}
        </form>
      </section>
    </>
  );
}
