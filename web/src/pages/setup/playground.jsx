// Wizard step "Test playground": a chat with the real copilot; changes ask for a confirmation and are real.
import { useEffect, useRef, useState } from "react";
import { Field, Hint } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { useKept } from "@/lib/hooks";
import { cn } from "@/lib/utils";
import { StepFrame, useWizard } from "./wizard";

export function PlaygroundStep() {
  const { w, refreshHelp } = useWizard();
  const [chat, setChat] = useKept("setup.chat", []);
  const [asRole, setAsRole] = useKept("setup.asRole", "");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useRef(null);
  useEffect(() => { box.current.scrollTop = box.current.scrollHeight; }, [chat, busy]);
  const roles = ["roles", "token"].includes(w.permissions?.mode) ? Object.keys(w.permissions.roles || {}) : [];
  const role = roles.includes(asRole) ? asRole : "";
  // confirm: true | false answers the pending question; undefined = a normal message
  const send = async (message, confirm) => {
    if (busy || (!message && confirm === undefined)) return;
    const asked = [...chat.map(({ pending, ...m }) => m), { role: "user", text: message || (confirm ? "Confirm" : "Cancel") }];
    setChat(asked); setText(""); setBusy(true);
    try { const r = await api("POST", "/onboarding/playground", { message, confirm, asRole: role }); setChat([...asked, { role: "ai", text: r.reply || r.error || "(No reply)", pending: !!r.pending }]); }
    catch (e) { setChat([...asked, { role: "ai", text: e.message, error: true }]); }
    setBusy(false); refreshHelp();
  };
  const reset = async () => { await api("POST", "/onboarding/playground", { reset: true }).catch(() => {}); setChat([]); };
  return (
    <StepFrame onSave={() => ""}>
      <Alert tone="warning"><strong>This chat uses your real API and MCP servers.</strong> Reads run right away. Anything that changes data asks you to confirm first, and confirmed changes are real.</Alert>
      {roles.length > 0 && <Field id="su-as" label="Test as"><Select id="su-as" disabled={busy} value={role} onChange={(e) => { setAsRole(e.target.value); setChat([]); }}><option value="">The user behind my saved credentials</option>{roles.map((r) => <option key={r} value={r}>Role: {r}</option>)}</Select></Field>}
      <div className="overflow-hidden rounded-lg border">
        <div ref={box} role="log" aria-live="polite" aria-label="Playground chat" tabIndex={0} className="flex h-90 flex-col gap-2 overflow-y-auto bg-muted/30 p-4 outline-none">
          {!chat.length && <Hint>Try “What can you do?” or ask for one of your records.</Hint>}
          {chat.map((m, i) => <div key={i} className={cn("max-w-[85%] rounded-xl px-3 py-2 break-words whitespace-pre-wrap", m.role === "user" ? "self-end rounded-br-sm bg-primary text-primary-foreground" : "self-start rounded-bl-sm border bg-background", m.error && "border-danger/30 text-danger")}>{m.text}</div>)}
          {chat.at(-1)?.pending && <div className="flex gap-2"><Button size="sm" disabled={busy} onClick={() => send("", true)}>Confirm</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => send("", false)}>Cancel</Button></div>}
          {busy && <Hint role="status">Thinking…</Hint>}
        </div>
        <form className="flex gap-2 border-t p-3" onSubmit={(e) => { e.preventDefault(); send(text.trim()); }}><Input aria-label="Message" placeholder="Ask something, e.g. What can you do?" value={text} onChange={(e) => setText(e.target.value)} /><Button type="submit" disabled={busy}>Send</Button><Button variant="outline" disabled={busy} onClick={reset}>New chat</Button></form>
      </div>
    </StepFrame>
  );
}
