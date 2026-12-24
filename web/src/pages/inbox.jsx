// Inbox: the conversation list, one conversation with replies and internal notes, and its details. Live over
// Server-Sent Events: any change loads the list and the open conversation again.
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { toast } from "sonner";
import { Disclosure, Field, Hint, Loading, PageHeader } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/tabs";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { when } from "@/lib/format";
import { useAdmin, useKept, useLoad, useOwner } from "@/lib/hooks";
import { cn } from "@/lib/utils";

const FILTERS = [["open", "Open"], ["waiting", "Waiting for human"], ["resolved", "AI resolved"], ["closed", "Closed"], ["all", "All"]];
const STATUS = { open: ["info", "AI handling"], waiting: ["warning", "Waiting for human"], human: ["info", "With a human"], resolved: ["success", "AI resolved"], closed: ["plain", "Closed"] };
const REASONS = { user_asked: "User asked for a human", user_upset: "User seemed upset", ai_unsure: "AI wasn't sure", ai_failed: "AI couldn't complete it", ai_cannot_do: "No action can do it", no_docs_answer: "Docs didn't answer it" };
const StatusBadge = ({ status }) => { const [tone, label] = STATUS[status] || ["plain", status]; return <Badge tone={tone}>{label}</Badge>; };

// Calls onChange (at most every 200 ms) when a conversation changes. The browser reconnects by itself; what happened
// in between is caught up by one onChange when the connection is back.
function useLive(onChange) {
  const latest = useRef(onChange); latest.current = onChange;
  useEffect(() => {
    const stream = new EventSource("/admin/api/inbox/stream");
    let timer = null, opened = false;
    const changed = () => { timer ??= setTimeout(() => { timer = null; latest.current(); }, 200); };
    stream.addEventListener("message", changed); stream.addEventListener("conversation", changed);
    stream.addEventListener("open", () => { if (opened) changed(); opened = true; });
    return () => { clearTimeout(timer); stream.close(); };
  }, []);
}

function List({ list, filter, setFilter, openId, onOpen }) {
  const { data, error } = list;
  return (
    <Card className="gap-0 overflow-hidden py-0">
      <div className="grid gap-3 border-b p-4">
        <Segmented label="Show conversations" items={FILTERS.map(([k, l]) => [k, l, data?.counts[k]])} value={filter.status} onChange={(status) => setFilter({ ...filter, status })} />
        <Input type="search" aria-label="Search conversations" placeholder="Search name or message" value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} />
        <Label className="font-normal text-muted-foreground"><Checkbox checked={filter.mine} onCheckedChange={(v) => setFilter({ ...filter, mine: v === true })} />Assigned to me</Label>
      </div>
      {error && <Alert tone="danger" className="m-4">{error}</Alert>}
      {!data ? !error && <Hint className="p-6 text-center">Loading…</Hint> : !data.conversations.length ? <Hint className="p-6 text-center">No conversations here.</Hint> : (
        <ul className="max-h-[62vh] divide-y overflow-y-auto">{data.conversations.map((c) => (
          <li key={c.id}><button type="button" aria-current={c.id === openId || undefined} onClick={() => onOpen(c.id)} className={cn("grid w-full gap-1 px-4 py-3 text-left outline-none hover:bg-muted/60 focus-visible:bg-muted", c.id === openId && "bg-muted shadow-[inset_2px_0_0_var(--primary)]")}>
            <span className="flex items-center gap-2"><b className="min-w-0 flex-1 truncate font-medium">{c.userName}</b>{c.unread > 0 && <span aria-label={`${c.unread} unread`} className="grid h-4.5 min-w-4.5 place-items-center rounded-full bg-primary px-1 text-[11px] font-semibold text-primary-foreground">{c.unread}</span>}<StatusBadge status={c.status} /></span>
            <span className="truncate text-[13px] text-muted-foreground">{c.preview}</span>
            <span className="text-xs text-muted-foreground">{when(c.lastMessageAt)}{c.assignee ? ` · ${c.assignee.name}` : ""}</span>
          </button></li>))}
        </ul>)}
    </Card>
  );
}

function Message({ m, userName }) {
  if (m.role === "system") return <div className="self-center rounded-full bg-muted px-2.5 py-0.5 text-center text-xs text-muted-foreground">{m.text} · {when(m.createdAt)}</div>;
  const who = { user: userName, ai: m.authorName || "AI", agent: m.authorName, note: `Internal note · ${m.authorName}` }[m.role];
  return (
    <div className={cn("max-w-[80%] rounded-xl px-3 py-2 break-words whitespace-pre-wrap", {
      user: "self-start rounded-bl-sm bg-muted", ai: "self-end rounded-br-sm border bg-background", agent: "self-end rounded-br-sm bg-primary text-primary-foreground",
      note: "max-w-none self-stretch border border-dashed border-warning/40 bg-warning/8" }[m.role])}>
      <span className="mb-0.5 block text-xs opacity-70">{who} · {when(m.createdAt)}</span>{m.text}
      {m.sources?.length > 0 && <span className="mt-1 block text-xs opacity-70">Source: {m.sources.map((s) => s.title || s.sourceName).join(", ")}</span>}
    </div>
  );
}

function Thread({ conv, reload }) {
  const { conversation: c, messages } = conv.data;
  const [mode, setMode] = useState("reply");
  const [text, setText] = useKept(`inbox.draft.${c.id}`, ""); // an unfinished reply survives a look at another conversation
  const [state, set] = useState({ busy: false, error: "" });
  const box = useRef(null);
  useEffect(() => { box.current.scrollTop = box.current.scrollHeight; }, [messages.length]);
  const send = async (e) => {
    e.preventDefault();
    if (!text.trim() || state.busy) return;
    set({ busy: true, error: "" });
    try { await api("POST", `/inbox/${c.id}/${mode}`, { text: text.trim() }); setText(""); await reload(); set({ busy: false, error: "" }); }
    catch (err) { set({ busy: false, error: err.message }); }
  };
  const note = mode === "note";
  return (
    <Card className="gap-0 py-0">
      <div ref={box} role="log" aria-live="polite" aria-label="Messages" tabIndex={0} className="flex h-[54vh] flex-col gap-2 overflow-y-auto p-4 outline-none">{messages.map((m) => <Message key={m.id} m={m} userName={c.userName} />)}</div>
      <form onSubmit={send} className="grid gap-3 border-t p-4">
        <Segmented label="Message type" items={[["reply", "Reply"], ["note", "Internal note"]]} value={mode} onChange={setMode} />
        <Textarea aria-label={note ? "Internal note" : "Reply"} rows={3} maxLength={8000} className={cn(note && "border-warning/40 bg-warning/8")} placeholder={note ? "Only your team sees internal notes." : "Reply to the user. They see it in the chat right away."} value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form.requestSubmit(); } }} />
        {state.error && <Alert tone="danger">{state.error}</Alert>}
        <div className="flex items-center justify-between gap-3"><Hint>{!note && c.status !== "human" && "Replying adds you to the conversation and pauses the AI."}</Hint><Button type="submit" disabled={state.busy}>{note ? "Add note" : "Send reply"}</Button></div>
      </form>
    </Card>
  );
}

function Details({ c, team, reload }) {
  const { id: myId } = useAdmin();
  const [busy, setBusy] = useState(false);
  const patch = async (body) => { setBusy(true); try { await api("PATCH", `/inbox/${c.id}`, body); await reload(); } catch (e) { toast.error(e.message); } setBusy(false); };
  const item = (label, children) => <div className="grid gap-1"><dt className="text-xs font-medium text-muted-foreground">{label}</dt><dd className="break-words">{children}</dd></div>;
  return (
    <section className="grid gap-4"><h3 className="font-semibold">Details</h3>
      <dl className="grid gap-3 text-[13px]">
        {item("Status", <StatusBadge status={c.status} />)}
        {c.handoffReason && item("Handoff", <>{REASONS[c.handoffReason] || c.handoffReason}{c.handoffAt && <Hint>{when(c.handoffAt)}</Hint>}{c.handoffSummary && <div>{c.handoffSummary}</div>}</>)}
        {item("User", <>{c.userName}{c.userEmail && <Hint>{c.userEmail}</Hint>}</>)}
      </dl>
      <Field id="ib-assignee" label="Assignee"><Select id="ib-assignee" disabled={busy} value={c.assigneeId || ""} onChange={(e) => patch({ assigneeId: e.target.value || null })}><option value="">Unassigned</option>{team.map((t) => <option key={t.id} value={t.id}>{t.name}{t.id === myId ? " (you)" : ""}</option>)}</Select></Field>
      <div className="grid gap-2">
        {c.status === "closed" ? <Button variant="outline" size="sm" disabled={busy} onClick={() => patch({ status: "waiting" })}>Reopen</Button> : <Button variant="outline" size="sm" disabled={busy} onClick={() => patch({ status: "closed" })}>Close conversation</Button>}
        {(c.status === "waiting" || c.status === "human") && <Button variant="outline" size="sm" disabled={busy} onClick={() => patch({ status: "open" })}>Hand back to AI</Button>}
      </div>
    </section>
  );
}

function Team({ team }) {
  const owner = useOwner();
  const [state, set] = useState({ busy: false, error: "" });
  const add = async (e) => {
    e.preventDefault(); const form = e.currentTarget;
    set({ busy: true, error: "" });
    try { await api("POST", "/team", Object.fromEntries(new FormData(form))); form.reset(); set({ busy: false, error: "" }); toast.success("Teammate added."); team.reload(); }
    catch (err) { set({ busy: false, error: err.message }); }
  };
  return (
    <section className="grid gap-3"><h3 className="font-semibold">Team</h3>
      {team.error && <Alert tone="danger">{team.error}</Alert>}
      <ul className="grid gap-1.5 text-[13px]">{(team.data || []).map((t) => <li key={t.id} className="flex justify-between gap-2"><span className="truncate">{t.name}</span><span className="text-muted-foreground">{t.role}</span></li>)}</ul>
      {owner && <Disclosure summary="Add a teammate" className="text-[13px] text-muted-foreground"><form onSubmit={add} className="mt-3 grid gap-3 text-foreground">
        <Field id="tm-name" label="Name"><Input id="tm-name" name="name" /></Field>
        <Field id="tm-email" label="Email"><Input id="tm-email" name="email" type="email" required /></Field>
        <Field id="tm-pass" label="Temporary password"><Input id="tm-pass" name="password" type="password" minLength={8} required autoComplete="new-password" /></Field>
        {state.error && <Alert tone="danger">{state.error}</Alert>}
        <Button type="submit" size="sm" disabled={state.busy}>Add</Button>
      </form></Disclosure>}
    </section>
  );
}

// key={id}: another conversation starts clean
function Conversation({ id, team, onLoaded, register }) {
  const conv = useLoad(`/inbox/${id}`);
  useEffect(() => register(conv.reload), [register, conv.reload]);
  const loaded = !!conv.data; // opening it marks it as read, so the list is loaded again
  useEffect(() => { if (loaded) onLoaded(); }, [loaded, onLoaded]);
  const reload = async () => { await conv.reload(); onLoaded(); };
  return <>
    <div className="min-w-0">{conv.error && <Alert tone="danger" className="mb-4">{conv.error}</Alert>}{conv.data ? <Thread conv={conv} reload={reload} /> : !conv.error && <Loading />}</div>
    <Card className="gap-6 p-4 lg:max-xl:col-span-2">{conv.data && <Details c={conv.data.conversation} team={team.data || []} reload={reload} />}<Team team={team} /></Card>
  </>;
}

export function InboxPage() {
  const openId = useParams()["*"] || null, navigate = useNavigate();
  const [filter, setFilter] = useKept("inbox.filter", { status: "waiting", mine: false, q: "" });
  const q = useDebounced(filter.q.trim(), 250);
  const list = useLoad("/inbox?" + new URLSearchParams({ status: filter.status, ...(filter.mine && { assignee: "me" }), ...(q && { q }) }));
  const team = useLoad("/team");
  const reloadOpen = useRef(null);
  const [register] = useState(() => (fn) => { reloadOpen.current = fn; return () => { reloadOpen.current = null; }; });
  useLive(() => { list.reload(); reloadOpen.current?.(); });
  return (
    <>
      <PageHeader title="Inbox">Conversations with your users. Handoffs from the AI land in “Waiting for human”.</PageHeader>
      <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[320px_minmax(0,1fr)] xl:grid-cols-[320px_minmax(0,1fr)_272px]">
        <List list={list} filter={filter} setFilter={setFilter} openId={openId} onOpen={(id) => navigate(`/inbox/${id}`, { replace: true })} />
        {openId ? <Conversation key={openId} id={openId} team={team} register={register} onLoaded={list.reload} /> : <>
          <Card className="items-center justify-center p-10 text-muted-foreground lg:min-h-80">Select a conversation.</Card>
          <Card className="p-4 lg:max-xl:col-span-2"><Team team={team} /></Card></>}
      </div>
    </>
  );
}

function useDebounced(value, ms) {
  const [v, set] = useState(value);
  useEffect(() => { const t = setTimeout(() => set(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}
