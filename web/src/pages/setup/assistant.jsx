// Setup assistant: health checklist with a retry per item, short field descriptions, and questions about setup.
import { useEffect, useRef, useState } from "react";
import { Sparkles, X } from "lucide-react";
import { Disclosure, Hint } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SheetClose, SheetTitle } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useWizard } from "./wizard";

const STATUS = { done: ["success", "Done"], missing: ["warning", "Missing"], failing: ["danger", "Failing"] };

function Describe({ u, onSave }) {
  const [text, setText] = useState(""), name = `${u.entity}.${u.field}`;
  return <form className="mt-2 flex gap-2" onSubmit={(e) => { e.preventDefault(); if (text.trim()) onSave({ entity: u.entity, field: u.field, text }); }}>
    <Input aria-label={`Describe ${name}`} placeholder={`${name}${u.enum ? ` (${u.enum.join(", ")})` : ""}: what does it mean?`} value={text} onChange={(e) => setText(e.target.value)} /><Button type="submit" variant="outline">Save</Button></form>;
}

export function Assistant({ help, chat, setChat, sheet }) {
  const { w, go, reload } = useWizard();
  const [busy, setBusy] = useState(""); // an item's id | "chat"
  const [error, setError] = useState("");
  const [text, setText] = useState("");
  const box = useRef(null);
  useEffect(() => { box.current?.scrollIntoView?.({ block: "nearest" }); }, [chat.length]);
  const d = help.data;
  const change = async (id, path, body) => {
    setBusy(id); setError("");
    try { help.setData(await api("POST", path, body)); await reload(); } catch (e) { setError(e.message); }
    setBusy("");
  };
  const ask = async (e) => {
    e.preventDefault(); const message = text.trim(); if (!message || busy) return;
    const asked = [...chat, { role: "user", text: message }];
    setChat(asked); setText(""); setBusy("chat");
    try { const r = await api("POST", "/onboarding/assistant", { message }); setChat([...asked, { role: "ai", text: r.reply }]); help.setData(r); }
    catch (err) { setChat([...asked, { role: "ai", text: err.message, error: true }]); }
    setBusy("");
  };
  const Title = sheet ? SheetTitle : "h3";
  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex items-center gap-2"><Sparkles className="size-4" aria-hidden="true" /><Title className="flex-1 font-semibold">Setup assistant</Title>{sheet && <SheetClose asChild><Button variant="ghost" size="icon" aria-label="Close the setup assistant"><X /></Button></SheetClose>}</div>
      {help.error && <Alert tone="danger">{help.error}</Alert>}
      {error && <Alert tone="danger">{error}</Alert>}
      {d && <>
        <div role="status" className="rounded-lg bg-muted px-3.5 py-3 text-[13px]">{d.message}</div>
        <Hint>Health: {d.done} of {d.total} done</Hint>
        <ul className="divide-y text-[13px]">{d.checklist.map((i) => { const [tone, label] = STATUS[i.status]; return (
          <li key={i.id} className="py-2.5 first:pt-0">
            <div className="flex items-center gap-2"><Badge tone={tone}>{label}</Badge><strong className="min-w-0 flex-1 font-medium">{i.label}</strong>
              {i.status !== "done" && (i.retry ? <Button variant="outline" size="sm" aria-label={`Retry: ${i.label}`} disabled={!!busy} onClick={() => change(i.id, "/onboarding/assistant/retry", { step: i.id })}>{busy === i.id ? "Checking…" : "Retry"}</Button> : <Button variant="outline" size="sm" aria-label={`Open: ${i.label}`} onClick={() => go(i.step)}>Open</Button>)}</div>
            {i.status !== "done" && <p className="mt-1.5 text-muted-foreground">{i.title && <strong className="font-medium text-foreground">{i.title}. </strong>}{i.explain} {i.ask}</p>}
            {i.failed?.length > 1 && <Disclosure className="mt-1.5 text-muted-foreground" summary={`${i.failed.length} failed checks`}>{i.failed.map((f, n) => <p key={n} className="mt-1 break-words"><code className="font-mono text-xs">{f.path}</code> {f.httpStatus ? `HTTP ${f.httpStatus}` : ""}: {f.title}</p>)}</Disclosure>}
            {i.id === "review" && w.steps.review && (i.unclear || []).slice(0, 3).map((u) => <Describe key={`${u.entity}.${u.field}`} u={u} onSave={(body) => change("describe", "/onboarding/assistant/describe", body)} />)}
          </li>); })}</ul>
      </>}
      <div aria-live="polite" className="grid gap-2 border-t pt-4 text-[13px]">
        {chat.map((m, i) => <div key={i} className={cn("max-w-[90%] rounded-xl px-3 py-2 break-words whitespace-pre-wrap", m.role === "user" ? "justify-self-end bg-primary text-primary-foreground" : "justify-self-start bg-muted", m.error && "bg-danger/8 text-danger")}>{m.text}</div>)}
        {!chat.length && <Hint>Ask me anything about setup, e.g. “Why did the tests fail?”</Hint>}
        {busy === "chat" && <Hint>Thinking…</Hint>}<div ref={box} />
      </div>
      <form onSubmit={ask} className="flex gap-2"><Input aria-label="Ask the setup assistant" placeholder="Ask the assistant…" value={text} onChange={(e) => setText(e.target.value)} /><Button type="submit" disabled={!!busy}>Ask</Button></form>
    </div>
  );
}
