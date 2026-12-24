// AI Settings: name, avatar, tone, rules and handoff, with a chat preview that uses the unsaved settings.
import { useEffect, useRef, useState } from "react";
import { Field, Hint, Loading, PageHeader } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioCards } from "@/components/ui/radio-cards";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { imageToDataUrl } from "@/lib/files";
import { useLoad } from "@/lib/hooks";
import { cn } from "@/lib/utils";

const TONES = [{ value: "friendly", label: "Friendly", hint: "Warm and approachable" }, { value: "formal", label: "Formal", hint: "Professional and polite" }, { value: "concise", label: "Concise", hint: "Straight to the point" }];
const LENGTHS = [{ value: "short", label: "Short", hint: "1-2 sentences" }, { value: "medium", label: "Medium", hint: "3-5 sentences" }, { value: "detailed", label: "Detailed", hint: "Paragraphs or steps" }];

// The form keeps the two lists as typed text; toSettings() is what is saved, compared and previewed
const toDraft = (s) => ({
  assistantName: s.assistantName || "", avatarUrl: s.avatarUrl || "", tone: s.tone, answerLength: s.answerLength, welcomeMessage: s.welcomeMessage || "", instructions: s.instructions || "",
  avoidText: (s.avoidTopics || []).join("\n"), handoffEnabled: s.handoffEnabled !== false, handoffMessage: s.handoffMessage || "", emailsText: (s.handoffEmails || []).join(", "),
});
const toSettings = ({ avoidText, emailsText, ...d }) => ({ ...d, avoidTopics: avoidText.split("\n").map((t) => t.trim()).filter(Boolean), handoffEmails: emailsText.split(/[\s,;]+/).filter(Boolean) });
const same = (a, b) => JSON.stringify(toSettings(a)) === JSON.stringify(toSettings(b));

const Avatar = ({ d, className }) => (
  <span className={cn("grid size-9 shrink-0 place-items-center overflow-hidden rounded-full bg-primary font-semibold text-primary-foreground", className)}>
    {d.avatarUrl ? <img className="size-full object-cover" src={d.avatarUrl} alt="" /> : (d.assistantName.trim()[0] || "C").toUpperCase()}
  </span>
);

function Preview({ draft }) {
  const [chat, setChat] = useState([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const run = useRef(0), box = useRef(null);
  useEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; }, [chat, busy]);
  const restart = () => { run.current++; setChat([]); setBusy(false); }; // an answer still on its way is dropped
  const send = async (e) => {
    e.preventDefault();
    const message = text.trim(); if (!message || busy) return;
    const id = run.current;
    const history = chat.filter((m) => !m.error).map((m) => ({ role: m.role === "ai" ? "assistant" : "user", content: m.text }));
    const add = (m) => { if (id === run.current) setChat((c) => [...c, m]); };
    add({ role: "user", text: message }); setText(""); setBusy(true);
    try { const r = await api("POST", "/ai-settings/preview", { settings: toSettings(draft), message, history }); add({ role: "ai", text: r.reply || "(No reply)", sources: r.sources }); }
    catch (err) { add({ role: "ai", text: err.message, error: true }); }
    if (id === run.current) setBusy(false);
  };
  const name = draft.assistantName || "Copilot";
  const messages = [{ role: "ai", text: draft.welcomeMessage || `Hi! I'm ${name}. How can I help?` }, ...chat];
  return (
    <Card role="complementary" aria-label="Live preview" className="gap-0 overflow-hidden py-0 lg:sticky lg:top-20">
      <div className="flex items-center gap-3 border-b px-4 py-3"><Avatar d={draft} /><b className="min-w-0 flex-1 truncate font-semibold">{name}</b><Button variant="outline" size="sm" onClick={restart}>Restart</Button></div>
      <div ref={box} aria-live="polite" className="flex h-100 flex-col gap-2 overflow-y-auto p-4">
        {messages.map((m, i) => (
          <div key={i} className={cn("max-w-[80%] rounded-xl px-3 py-2 break-words whitespace-pre-wrap", m.role === "user" ? "self-end rounded-br-sm bg-primary text-primary-foreground" : "self-start rounded-bl-sm bg-muted", m.error && "border border-danger/25 bg-danger/6 text-danger")}>
            {m.text}{m.sources?.length > 0 && <div className="mt-1.5 text-xs text-muted-foreground">Source: {m.sources.map((s) => s.title || s.sourceName).join(", ")}</div>}
          </div>))}
        {busy && <div className="self-start rounded-xl rounded-bl-sm bg-muted px-3 py-2 text-muted-foreground">Typing…</div>}
      </div>
      <form onSubmit={send} className="flex gap-2 border-t p-3"><Input aria-label="Preview message" placeholder="Ask something to preview…" maxLength={2000} value={text} onChange={(e) => setText(e.target.value)} /><Button type="submit" disabled={busy}>Send</Button></form>
      <p className="px-3 pb-3 text-xs text-muted-foreground">Live preview with your unsaved settings. Answers use your knowledge; actions are never run here.</p>
    </Card>
  );
}

const Section = ({ title, children }) => <section className="grid gap-5 border-t pt-6 first:border-0 first:pt-0"><CardTitle>{title}</CardTitle>{children}</section>;

function SettingsForm({ settings }) {
  const [saved, setSaved] = useState(() => toDraft(settings));
  const [draft, setDraft] = useState(saved);
  const [msg, setMsg] = useState(null); // { tone, text }
  const [busy, setBusy] = useState(false);
  const file = useRef(null);
  const set = (patch) => { setDraft((d) => ({ ...d, ...patch })); setMsg(null); };
  const text = (key) => ({ value: draft[key], onChange: (e) => set({ [key]: e.target.value }) });
  const upload = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    try { set({ avatarUrl: await imageToDataUrl(f) }); } catch (err) { e.target.value = ""; setMsg({ tone: "danger", text: err.message }); }
  };
  const save = async (e) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try { const next = toDraft(await api("PATCH", "/settings", toSettings(draft))); setSaved(next); setDraft(next); setMsg({ tone: "success", text: "Saved. All new messages use these settings." }); }
    catch (err) { setMsg({ tone: "danger", text: err.message }); }
    setBusy(false);
  };
  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
      <Card><CardContent><form onSubmit={save} className="grid gap-6">
        <Section title="Identity">
          <div className="grid gap-5 sm:grid-cols-2">
            <Field id="ai-name" label="AI name"><Input id="ai-name" maxLength={60} required {...text("assistantName")} /></Field>
            <div className="grid gap-2">
              <Label htmlFor="ai-avatar">Avatar</Label>
              <div className="flex items-center gap-3"><Avatar d={draft} /><Input id="ai-avatar" type="url" placeholder="https://… or upload" value={draft.avatarUrl.startsWith("data:") ? "" : draft.avatarUrl} onChange={(e) => set({ avatarUrl: e.target.value.trim() })} /></div>
              <div className="flex gap-2">
                <input ref={file} type="file" hidden aria-label="Avatar image" accept="image/png,image/jpeg,image/gif,image/webp" onChange={upload} />
                <Button variant="outline" size="sm" onClick={() => file.current.click()}>Upload image</Button>
                {draft.avatarUrl && <Button variant="ghost" size="sm" onClick={() => { file.current.value = ""; set({ avatarUrl: "" }); }}>Remove</Button>}
              </div>
            </div>
          </div>
          <Field id="ai-greeting" label="Greeting message"><Textarea id="ai-greeting" rows={2} maxLength={500} placeholder="Hi! I'm here to help with your account, billing and orders." {...text("welcomeMessage")} /></Field>
          <div className="grid gap-2"><Label asChild><span>Tone</span></Label><RadioCards label="Tone" className="grid sm:grid-cols-3" options={TONES} value={draft.tone} onChange={(tone) => set({ tone })} /></div>
          <div className="grid gap-2"><Label asChild><span>Answer length</span></Label><RadioCards label="Answer length" className="grid sm:grid-cols-3" options={LENGTHS} value={draft.answerLength} onChange={(answerLength) => set({ answerLength })} /></div>
        </Section>
        <Section title="Behavior">
          <Field id="ai-rules" label="Custom instructions and business rules" hint="These guide answers but can't override security rules or user permissions."><Textarea id="ai-rules" rows={6} maxLength={4000} placeholder={"- Always offer the 14-day free trial when asked about pricing.\n- Refunds over $500 must go to support@yourcompany.com.\n- Call our product “Acme Cloud”, never “the app”."} {...text("instructions")} /></Field>
          <Field id="ai-avoid" label="Topics to avoid" hint="The AI politely declines questions about these topics."><Textarea id="ai-avoid" rows={4} placeholder={"One per line, e.g.\ncompetitors\nlegal advice\nupcoming releases"} {...text("avoidText")} /></Field>
        </Section>
        <Section title="Human handoff">
          <Label className="items-start leading-snug font-normal"><Checkbox className="mt-px" checked={draft.handoffEnabled} onCheckedChange={(v) => set({ handoffEnabled: v === true })} />Hand off to your team when the AI is unsure, can't help, or the user asks for a human</Label>
          <Field id="ai-handoff" label="Handoff message"><Input id="ai-handoff" maxLength={500} placeholder="I'm connecting you with our support team. Someone will reply here as soon as possible." {...text("handoffMessage")} /></Field>
          <Field id="ai-emails" label="Email these addresses on handoff"><Input id="ai-emails" placeholder="support@yourcompany.com (empty = every teammate)" {...text("emailsText")} /></Field>
        </Section>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        <div className="flex items-center justify-end gap-2 border-t pt-6">
          {!same(draft, saved) && <Hint className="mr-auto font-medium text-warning">Unsaved changes</Hint>}
          <Button variant="outline" disabled={busy || same(draft, saved)} onClick={() => { setDraft(saved); setMsg(null); if (file.current) file.current.value = ""; }}>Revert</Button>
          <Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save settings"}</Button>
        </div>
      </form></CardContent></Card>
      <Preview draft={draft} />
    </div>
  );
}

export function AiSettingsPage() {
  const { data, error } = useLoad("/settings");
  return (
    <>
      <PageHeader title="AI Settings">How your AI introduces itself, sounds and behaves. Saved settings apply to every conversation.</PageHeader>
      {data ? <SettingsForm settings={data} /> : error ? <Alert tone="danger">{error}</Alert> : <Loading />}
    </>
  );
}
