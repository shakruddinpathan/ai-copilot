// Training: scan the product → check the company profile → interview (one question at a time) → readiness.
import { useRef, useState } from "react";
import { CircleCheck, Circle } from "lucide-react";
import { confirm } from "@/components/confirm";
import { Field, Hint, Loading, PageHeader } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioCards } from "@/components/ui/radio-cards";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { when } from "@/lib/format";
import { useLoad } from "@/lib/hooks";
import { cn } from "@/lib/utils";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const RISK = { read: "Read", write: "Write", destructive: "Destructive", unknown: "Unknown (treated as destructive)" };
const lines = (v) => (v || []).join("\n");
const optionLabel = (q, id) => q.options.find((o) => o.id === id)?.label || id;

export function answerText(q) {
  const a = q.answer, v = a?.value;
  if (!a) return "";
  if (a.skipped) return "Skipped";
  if (q.type === "profile") return "Confirmed";
  if (q.type === "choice") return optionLabel(q, v);
  if (q.type === "multi") return q.options.filter((o) => v.includes(o.id)).map((o) => o.label).join(", ");
  if (q.type === "list") return v.join(", ") || "None";
  if (q.type === "tool") return `${v.purpose} — ${optionLabel(q, v.audience)}${v.handoff ? ` · hand over: ${v.handoff}` : ""}`;
  if (q.type === "handoff") {
    const h = v.hours, where = ["Team Inbox", v.email, v.phone && `Phone ${v.phone}`, v.whatsapp && `WhatsApp ${v.whatsapp}`].filter(Boolean).join(" · ");
    return `${where} — ${h.always ? "24/7" : `${h.days.map((d) => DAYS[d]).join(", ")} ${h.from}–${h.to} (${h.timezone})`}`;
  }
  return v;
}

/* ---- Interview ---- */
// The value the form starts with. "handoff" keeps working hours ready even while "24/7" is ticked.
function startValue(q) {
  const v = q.answer && !q.answer.skipped ? q.answer.value : null;
  if (q.type === "list") return lines(v);
  if (q.type === "multi") return [...new Set([...(v || ["answer"]), ...q.options.filter((o) => o.locked).map((o) => o.id)])];
  if (q.type === "tool") return { purpose: v?.purpose || "", audience: v?.audience, handoff: v?.handoff || "" };
  if (q.type === "handoff") return { email: v?.email || "", phone: v?.phone || "", whatsapp: v?.whatsapp || "", hours: { always: false, days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", ...v?.hours } };
  return v ?? (q.type === "choice" ? undefined : "");
}
function sendValue(q, v) {
  if (q.type !== "handoff") return v;
  const { always, days, from, to, timezone } = v.hours;
  return { ...v, hours: always ? { always: true } : { days: [...days].sort(), from, to, timezone } };
}
const toggle = (list, x, on) => (on ? [...list, x] : list.filter((y) => y !== x));
const Tick = ({ children, ...props }) => <Label className="leading-snug font-normal"><Checkbox {...props} />{children}</Label>;

function AnswerInput({ q, value, set }) {
  const options = q.options?.map((o) => ({ value: o.id, label: o.label }));
  if (q.type === "text" || q.type === "list") return <Textarea aria-label="Your answer" rows={4} maxLength={q.type === "text" ? 1000 : undefined} placeholder={q.placeholder || ""} value={value} onChange={(e) => set(e.target.value)} />;
  if (q.type === "choice") return <RadioCards label="Your answer" className="grid" options={options} value={value ?? null} onChange={set} />;
  if (q.type === "multi") return <div className="grid gap-3">{q.options.map((o) => <Tick key={o.id} checked={value.includes(o.id)} disabled={o.locked} onCheckedChange={(on) => set(toggle(value, o.id, on === true))}>{o.label}</Tick>)}</div>;
  const put = (key) => (e) => set({ ...value, [key]: e.target.value });
  if (q.type === "tool") return <>
    <Hint><code className="font-mono text-xs">{q.tool.name}</code> on {q.tool.server} · risk: {RISK[q.tool.riskLevel] || q.tool.riskLevel}{q.tool.suspicious && <> · <Badge tone="danger">Suspicious</Badge></>}{q.tool.description && <div>{q.tool.description}</div>}</Hint>
    <Field id="tr-purpose" label="What is it for?"><Textarea id="tr-purpose" rows={2} maxLength={500} placeholder="e.g. Recalculates an invoice's totals after a price change." value={value.purpose} onChange={put("purpose")} /></Field>
    <div className="grid gap-2"><Label asChild><span>Who may use it?</span></Label><RadioCards label="Who may use it?" className="grid" options={options} value={value.audience ?? null} onChange={(audience) => set({ ...value, audience })} /></div>
    <Field id="tr-handoff" label="When should I hand over to your team instead? (optional)"><Input id="tr-handoff" maxLength={500} placeholder="e.g. For amounts over $1,000" value={value.handoff} onChange={put("handoff")} /></Field>
  </>;
  const h = value.hours, hours = (patch) => set({ ...value, hours: { ...h, ...patch } });
  return <>
    <div className="grid gap-4 sm:grid-cols-2">
      <Field id="ho-email" label="Support email"><Input id="ho-email" type="email" placeholder="support@yourcompany.com" value={value.email} onChange={put("email")} /></Field>
      <Field id="ho-phone" label="Phone"><Input id="ho-phone" placeholder="+44 20 7946 0000" value={value.phone} onChange={put("phone")} /></Field>
      <Field id="ho-wa" label="WhatsApp"><Input id="ho-wa" placeholder="+44 7700 900000" value={value.whatsapp} onChange={put("whatsapp")} /></Field>
    </div>
    <Tick checked={!!h.always} onCheckedChange={(v) => hours({ always: v === true })}>Our team is available 24/7</Tick>
    {!h.always && <>
      <div className="flex flex-wrap gap-4" role="group" aria-label="Working days">{DAYS.map((d, i) => <Tick key={d} checked={h.days.includes(i)} onCheckedChange={(on) => hours({ days: toggle(h.days, i, on === true) })}>{d}</Tick>)}</div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field id="ho-from" label="From"><Input id="ho-from" type="time" value={h.from} onChange={(e) => hours({ from: e.target.value })} /></Field>
        <Field id="ho-to" label="To"><Input id="ho-to" type="time" value={h.to} onChange={(e) => hours({ to: e.target.value })} /></Field>
        <Field id="ho-tz" label="Time zone"><Input id="ho-tz" placeholder="Europe/London" value={h.timezone} onChange={(e) => hours({ timezone: e.target.value })} /></Field>
      </div></>}
  </>;
}

function Question({ q, editing, scanned, run, busy, onScan, onConfirm, onCancel }) {
  const [value, set] = useState(() => startValue(q));
  const put = (body) => run("interview", () => api("PUT", `/training/answers/${encodeURIComponent(q.id)}`, body));
  return (
    <form className="grid gap-4" onSubmit={(e) => { e.preventDefault(); put({ value: sendValue(q, value) }); }}>
      <div className="rounded-xl rounded-bl-sm bg-muted px-3.5 py-2.5 whitespace-pre-wrap">{q.ask}{q.help && <Hint className="mt-1.5">{q.help}</Hint>}</div>
      {q.type === "profile" ? scanned
        ? <><Hint>Check the company profile, fix anything wrong, then confirm.</Hint><Button className="justify-self-start" disabled={busy} onClick={onConfirm}>Confirm profile</Button></>
        : <Button className="justify-self-start" disabled={busy} onClick={onScan}>Scan my product</Button>
        : <><AnswerInput q={q} value={value} set={set} />
          <div className="flex justify-end gap-2">
            {editing && <Button variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>}
            {!q.required && <Button variant="outline" disabled={busy} onClick={() => put({ skip: true })}>Skip</Button>}
            <Button type="submit" disabled={busy}>Save answer</Button>
          </div></>}
    </form>
  );
}

/* ---- Readiness and profile ---- */
function scanText({ analyzedAt, scan }) {
  if (!analyzedAt) return "Scans your API, website, help docs and uploaded files. Add docs and files on the Knowledge page first for the best result.";
  const m = scan.mcp;
  return `Last scan ${when(analyzedAt)}: ${scan.api.entities} data types and ${scan.api.actions} actions from your API, ${scan.website.chunks} website passages, ${scan.docs.chunks} help-doc passages, ${scan.files.chunks} file passages.`
    + (m?.servers ? ` MCP: ${m.tools} tools${m.suspicious ? ` (${m.suspicious} flagged)` : ""}, ${m.resources.chunks} resource passages, ${m.workflows} workflows.` : "")
    + (scan.usedAi ? "" : " (AI summary unavailable: drafted from your API and company details.)");
}

function Readiness({ S, busy, onScan }) {
  const errors = S.scan?.errors || [];
  return (
    <Card>
      <CardHeader><CardTitle className="flex flex-wrap items-center gap-2">Training readiness {S.readiness.ready ? <Badge tone="success">Ready to go live</Badge> : <Badge tone="warning">Not ready</Badge>}</CardTitle></CardHeader>
      <CardContent className="grid gap-4">
        <ul className="grid gap-2.5">{S.readiness.items.map((i) => { const Icon = i.done ? CircleCheck : Circle; return (
          <li key={i.label} className={cn("flex items-center gap-2.5", !i.done && "text-muted-foreground")}><Icon className={cn("size-4.5 shrink-0", i.done ? "text-chart-4" : "text-border")} aria-hidden="true" />{i.label}<span className="text-xs text-muted-foreground">{i.required ? "required" : "recommended"}</span><span className="sr-only">{i.done ? "(done)" : "(not done)"}</span></li>); })}</ul>
        <Hint>{scanText(S)}</Hint>
        {errors.length > 0 && <Alert tone="warning">{errors.slice(0, 3).join(" · ")}</Alert>}
        <Button className="justify-self-start" variant={S.analyzedAt ? "outline" : "default"} disabled={busy} onClick={onScan}>{busy === "scan" ? "Scanning…" : S.analyzedAt ? "Scan again" : "Scan my product"}</Button>
      </CardContent>
    </Card>
  );
}

function readProfile(form) {
  const f = new FormData(form);
  return { summary: f.get("summary"), products: f.get("products"), tasks: f.get("tasks"), terminology: f.get("terminology"), entities: [...f].filter(([k]) => k.startsWith("entity:")).map(([k, description]) => ({ key: k.slice(7), description })) };
}
const ProfileList = ({ title, rows }) => <div className="grid gap-1"><Label asChild><span>{title}</span></Label><ul className="divide-y text-[13px]">{rows}</ul></div>;

function Profile({ S, form, busy, error, onSave }) {
  const p = S.profile;
  if (!p) return <Card><CardHeader><CardTitle>Company profile</CardTitle></CardHeader><CardContent><Hint>Scan your product to draft your company profile. You'll check and confirm it before going live.</Hint></CardContent></Card>;
  const area = (name, label, value, rows, props) => <Field id={`pf-${name}`} label={label}><Textarea id={`pf-${name}`} name={name} rows={rows} defaultValue={value} {...props} /></Field>;
  return (
    <Card>
      <CardHeader><CardTitle className="flex flex-wrap items-center gap-2">Company profile {S.confirmedAt ? <Badge tone="success">Confirmed</Badge> : <Badge tone="warning">Draft: please confirm</Badge>}</CardTitle></CardHeader>
      {/* a new key only when the profile itself changed on the server: answering a question keeps unsaved edits here */}
      <CardContent><form key={JSON.stringify(p)} ref={form} className="grid grid-cols-1 gap-5" onSubmit={(e) => { e.preventDefault(); onSave(true); }}>
        {area("summary", "What your company does", p.summary, 4, { maxLength: 2000 })}
        {area("products", "Products and services (one per line)", lines(p.products), 3)}
        {area("tasks", "Common customer tasks (one per line)", lines(p.tasks), 5)}
        {area("terminology", "Terminology (one per line, “term: meaning”)", p.terminology.map((t) => `${t.term}: ${t.meaning}`).join("\n"), 5)}
        {p.entities.length > 0 && <div className="grid grid-cols-1 gap-2"><Label asChild><span>Main data in your product</span></Label><Table>
          <TableHeader><TableRow><TableHead>Name</TableHead><TableHead className="w-2/3">Description</TableHead></TableRow></TableHeader>
          <TableBody>{p.entities.map((e) => <TableRow key={e.key}><TableCell>{e.label}</TableCell><TableCell><Input name={`entity:${e.key}`} defaultValue={e.description} maxLength={300} aria-label={`Description of ${e.label}`} placeholder={`What is a ${e.label}?`} /></TableCell></TableRow>)}</TableBody>
        </Table></div>}
        {p.formsAndActions.length > 0 && <><ProfileList title="Forms and actions your API and MCP tools offer" rows={p.formsAndActions.slice(0, 30).map((a, i) => (
          <li key={i} className="flex items-start justify-between gap-3 py-2.5"><div className="min-w-0 break-words"><strong className="font-medium">{a.label}</strong>{a.fields.length > 0 && <Hint>{a.fields.join(", ")}</Hint>}<Hint>{a.source === "mcp" ? "MCP" : "API"}{a.sourceRef ? `: ${a.sourceRef}` : ""}{a.duplicateOf ? " · also offered by an MCP tool, which is used instead" : ""}</Hint></div><Badge>{a.kind}</Badge></li>))} />
          <Hint>Which of these the copilot may use is set in the interview (“What should I be able to do?”). MCP tools also need your approval on the setup page.</Hint></>}
        {p.workflows?.length > 0 && <ProfileList title="Suggested workflows (from your MCP server's prompts)" rows={p.workflows.map((w, i) => <li key={i} className="py-2.5"><strong className="font-medium">{w.title}</strong>{w.description && <Hint>{w.description}</Hint>}<Hint>{w.sourceRef}</Hint></li>)} />}
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t pt-5"><Hint className="mr-auto">{S.editedAt ? `Edited ${when(S.editedAt)}` : "Drafted from your scan"}</Hint>
          <Button variant="outline" disabled={busy} onClick={() => onSave(false)}>Save changes</Button><Button type="submit" disabled={busy}>{S.confirmedAt ? "Save and keep confirmed" : "Save and confirm"}</Button></div>
      </form></CardContent>
    </Card>
  );
}

function Training({ S, setData }) {
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState({}); // { interview | profile: text }
  const profile = useRef(null), interview = useRef(null);
  const q = S.questions.find((x) => x.id === (editing || S.next));

  // Every change answers with the whole training state
  const run = async (where, fn, label = where) => {
    setBusy(label); setError({});
    try { setData(await fn()); setEditing(null); } catch (e) { setError({ [where]: e.message }); }
    setBusy("");
  };
  const scan = async () => {
    if (S.confirmedAt && !await confirm("A new scan replaces the draft profile, and you'll confirm it again. Your interview answers are kept.", { title: "Scan again?", confirmLabel: "Scan", danger: false })) return;
    run("interview", () => api("POST", "/training/analyze", {}), "scan");
  };
  const saveProfile = (where) => (ok) => run(where, () => api("PATCH", "/training/profile", { ...readProfile(profile.current), confirm: ok }));
  const edit = (id) => { setEditing(id); setError({}); interview.current.scrollIntoView?.({ behavior: "smooth", block: "start" }); };

  return (
    <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
      <div className="grid grid-cols-1 gap-6">
        <Readiness S={S} busy={busy} onScan={scan} />
        <Card ref={interview} className="scroll-mt-20">
          <CardHeader><CardTitle>Interview <span className="text-sm font-normal text-muted-foreground">{S.progress.answered} of {S.progress.total} answered</span></CardTitle></CardHeader>
          <CardContent className="grid gap-4">
            {q ? <Question key={q.id + (editing ? ":edit" : "")} q={q} editing={!!editing} scanned={!!S.analyzedAt} run={run} busy={!!busy} onScan={scan} onConfirm={() => saveProfile("interview")(true)} onCancel={() => setEditing(null)} />
              : <div className="rounded-xl rounded-bl-sm bg-muted px-3.5 py-2.5">That's everything I need. You can change any answer below.</div>}
            {error.interview && <Alert tone="danger">{error.interview}</Alert>}
          </CardContent>
        </Card>
        <Card><CardHeader><CardTitle>Your answers</CardTitle></CardHeader><CardContent>
          {!S.questions.some((x) => x.answer) ? <Hint>No answers yet.</Hint> : <ul className="divide-y text-[13px]">{S.questions.filter((x) => x.answer).map((x) => (
            <li key={x.id} className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0"><div className="min-w-0 break-words"><strong className="font-medium">{x.ask}</strong><div className="whitespace-pre-wrap text-muted-foreground">{answerText(x)}</div></div><Button variant="outline" size="sm" aria-label={`Edit: ${x.ask}`} disabled={!!busy} onClick={() => edit(x.id)}>Edit</Button></li>))}</ul>}
        </CardContent></Card>
      </div>
      <Profile S={S} form={profile} busy={!!busy} error={error.profile} onSave={saveProfile("profile")} />
    </div>
  );
}

export function TrainingPage() {
  const { data, error, setData } = useLoad("/training");
  return (
    <>
      <PageHeader title="Training">Before your copilot goes live, it learns your company: what you do, what it may do, and who takes over when it can't help.</PageHeader>
      {data ? <Training S={data} setData={setData} /> : error ? <Alert tone="danger">{error}</Alert> : <Loading />}
    </>
  );
}
