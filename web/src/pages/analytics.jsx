// Analytics: totals, charts per day, top questions, and the unanswered questions (the owner can answer one as a Q&A).
import { Fragment, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { Field, Hint, Loading, PageHeader, Stat } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { when } from "@/lib/format";
import { useKept, useLoad, useOwner } from "@/lib/hooks";
import { cn } from "@/lib/utils";

const PRESETS = [[7, "Last 7 days"], [30, "Last 30 days"], [90, "Last 90 days"]];
const WHY = { no_docs_answer: "Not in your content", answer_not_verified: "Answer couldn't be verified" };
const PERSONAL = { email: "an email address", phone: "a phone number", record: "an order or invoice number" };
const personalText = (kinds) => `This looks like it contains ${kinds.map((k) => PERSONAL[k] || k).join(" and ")}. Q&A text can be shown to other customers, so remove it unless it's meant to be public.`;
const day = (offset = 0) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
const lastDays = (n) => ({ from: day(n - 1), to: day(0) });
const fmtDay = (d) => new Date(d + "T00:00:00Z").toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });

const CONVERSATIONS = [
  { label: "AI resolved", color: "var(--chart-1)", get: (d) => d.aiResolved },
  { label: "Handed off", color: "var(--chart-2)", get: (d) => d.handoffs },
  { label: "Other", color: "var(--chart-3)", get: (d) => d.conversations - d.aiResolved - d.handoffs },
];
const ACTIONS = [{ label: "Actions", color: "var(--chart-4)", get: (d) => d.actions }];
const UNANSWERED = [{ label: "Unanswered", color: "var(--chart-2)", get: (d) => d.unanswered }];

// Bars per day, series stacked in order; the numbers are in each bar's <title>
function DayChart({ daily, series }) {
  const W = 720, H = 180, n = daily.length, step = W / n, gap = n > 60 ? 0 : Math.min(4, step * 0.25);
  const max = Math.max(1, ...daily.map((d) => series.reduce((s, x) => s + x.get(d), 0)));
  const bars = daily.flatMap((d, i) => {
    let y = H;
    return series.map((x) => {
      const v = x.get(d); if (!v) return null;
      const h = (v / max) * (H - 8); y -= h;
      return <rect key={d.date + x.label} x={i * step + gap / 2} y={y} width={Math.max(0.5, step - gap)} height={h} fill={x.color} rx={n > 60 ? 0 : 2}><title>{`${fmtDay(d.date)} · ${x.label}: ${v}`}</title></rect>;
    });
  });
  const marks = n > 2 ? [0, Math.floor((n - 1) / 2), n - 1] : [0, n - 1];
  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-4 text-xs text-muted-foreground">{series.map((x) => <span key={x.label} className="flex items-center gap-1.5"><i className="size-2 rounded-[2px]" style={{ background: x.color }} />{x.label}</span>)}</div>
      <svg className="block h-45 w-full" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`${series.map((x) => x.label).join(", ")} per day, peak ${max}`}>
        <line x1="0" y1={H - 0.5} x2={W} y2={H - 0.5} stroke="var(--border)" />{bars}
      </svg>
      <div className="mt-1.5 flex justify-between text-xs text-muted-foreground">{marks.map((i, k) => <span key={k}>{fmtDay(daily[i].date)}</span>)}</div>
    </div>
  );
}

const TopList = ({ rows, field, empty }) => (rows.length ? (
  <ul className="grid gap-3 text-[13px]">{rows.map((r) => (
    <li key={r[field]} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2.5 gap-y-1">
      <span className="truncate" title={r[field]}>{r[field]}</span><span className="text-muted-foreground tabular-nums">{r.count}</span>
      <span className="col-span-2 h-1.5 overflow-hidden rounded-full bg-muted"><span className="block h-full rounded-full bg-chart-1" style={{ width: `${(r.count / rows[0].count) * 100}%` }} /></span>
    </li>))}
  </ul>
) : <Hint>{empty}</Hint>);

const Panel = ({ title, children }) => <Card className="min-w-0"><CardHeader><CardTitle>{title}</CardTitle></CardHeader><CardContent>{children}</CardContent></Card>;

// "Add answer": an editable copy of the question + the answer → a Q&A. A personal-data warning needs a second click,
// and any edit after the warning is checked again.
function AnswerForm({ q, onClose, onSaved }) {
  const [question, setQuestion] = useState(q.question);
  const [answer, setAnswer] = useState("");
  const [warning, setWarning] = useState(q.personal.length ? personalText(q.personal) : "");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const edit = (set) => (e) => { set(e.target.value); setAcknowledged(false); };
  const save = async (e) => {
    e.preventDefault(); setBusy(true);
    try {
      await api("POST", "/analytics/answers", { key: q.key, question, answer, ...(acknowledged && { acknowledgePersonalData: true }) });
      toast.success("Answer added. The copilot can use it in a moment.");
      onSaved();
    } catch (err) {
      const p = err.data?.personalData;
      if (err.status === 409 && p) { setAcknowledged(true); setWarning(personalText([...new Set([...p.question, ...p.answer])])); } else setWarning(err.message);
      setBusy(false);
    }
  };
  return (
    <form onSubmit={save} className="grid gap-4 py-2">
      <Field id="an-question" label="Question (you can reword it)"><Input id="an-question" maxLength={500} required value={question} onChange={edit(setQuestion)} /></Field>
      <Field id="an-answer" label="Answer"><Textarea id="an-answer" rows={4} maxLength={5000} required autoFocus value={answer} onChange={edit(setAnswer)} /></Field>
      {warning && <Alert tone="danger">{warning}</Alert>}
      <div className="flex justify-end gap-2"><Button variant="outline" size="sm" onClick={onClose}>Cancel</Button><Button type="submit" size="sm" disabled={busy}>{acknowledged ? "Save anyway" : "Save as Q&A"}</Button></div>
    </form>
  );
}

function Unanswered({ report, onSaved }) {
  const owner = useOwner();
  const [open, setOpen] = useState(null);
  const rows = report.unansweredQuestions;
  return (
    <Card>
      <CardHeader className="sm:grid-cols-[1fr_auto]">
        <div className="grid gap-1.5"><CardTitle>Unanswered questions</CardTitle><CardDescription>Questions the AI couldn't answer. Add a help article or Q&A for these so it can next time.</CardDescription></div>
        <Button asChild size="sm" variant="outline" className="justify-self-start"><Link to="/knowledge">Add content in Knowledge</Link></Button>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-4">
        {!rows.length ? <Hint>Nothing unanswered in this period.</Hint> : <>
          <DayChart daily={report.daily} series={UNANSWERED} />
          <Table className="min-w-160">
            <TableHeader><TableRow><TableHead>Question</TableHead><TableHead>Why</TableHead><TableHead className="text-right">Times asked</TableHead><TableHead>Last asked</TableHead><TableHead><span className="sr-only">Answer</span></TableHead></TableRow></TableHeader>
            <TableBody>{rows.map((q) => (
              <Fragment key={q.key}>
                <TableRow>
                  <TableCell className="break-words">{q.question}</TableCell><TableCell>{WHY[q.reason] || "AI wasn't sure"}</TableCell><TableCell className="text-right tabular-nums">{q.count}</TableCell><TableCell>{when(q.lastAskedAt)}</TableCell>
                  <TableCell><div className="flex items-center justify-end gap-2">
                    {q.state === "answered" && <Badge tone="success">Answer added</Badge>}{q.state === "still" && <Badge tone="warning">Still unanswered</Badge>}
                    {owner && q.state !== "answered" && <Button variant="outline" size="sm" aria-expanded={open === q.key} onClick={() => setOpen(open === q.key ? null : q.key)}>Add answer</Button>}
                  </div></TableCell>
                </TableRow>
                {open === q.key && <TableRow className="hover:bg-transparent"><TableCell colSpan={5}><AnswerForm q={q} onClose={() => setOpen(null)} onSaved={() => { setOpen(null); onSaved(); }} /></TableCell></TableRow>}
              </Fragment>))}
            </TableBody>
          </Table>
        </>}
      </CardContent>
    </Card>
  );
}

function Report({ report, onSaved }) {
  const s = report.summary;
  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-4">
        <Stat label="Total conversations" value={s.conversations} hint={`${s.inProgress} still in progress`} />
        <Stat label="AI resolution rate" value={`${s.aiResolutionRate}%`} hint={`${s.aiResolved} resolved without a human`} />
        <Stat label="Handoff rate" value={`${s.handoffRate}%`} hint={`${s.handoffs} handed to your team`} />
        <Stat label="Actions performed" value={s.actions} hint="Changes made in your product" />
        <Stat label="Unanswered questions" value={s.unanswered} hint={`of ${s.questions} questions asked`} />
      </div>
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Conversations per day"><DayChart daily={report.daily} series={CONVERSATIONS} /></Panel>
        <Panel title="Actions performed per day"><DayChart daily={report.daily} series={ACTIONS} /></Panel>
        <Panel title="Most asked questions"><TopList rows={report.topQuestions} field="question" empty="No questions in this period yet." /></Panel>
        <Panel title="Why conversations were handed off">
          <TopList rows={report.handoffReasons} field="label" empty="No handoffs in this period." />
          {report.topActions.length > 0 && <><h3 className="mt-5 mb-3 font-semibold">Top actions</h3><TopList rows={report.topActions} field="action" /></>}
        </Panel>
      </div>
      <Unanswered report={report} onSaved={onSaved} />
    </div>
  );
}

export function AnalyticsPage() {
  const [range, setRange] = useKept("analytics.range", () => lastDays(30));
  const [draft, setDraft] = useState(range);
  const { data, error, loading, reload } = useLoad("/analytics?" + new URLSearchParams(range));
  const pick = (r) => { setDraft(r); setRange(r); };
  return (
    <>
      <PageHeader title="Analytics">How your copilot is doing, and which questions it couldn't answer so you know what content to add.</PageHeader>
      <form className="mb-6 flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); setRange(draft); }}>
        <Field id="an-from" label="From"><Input id="an-from" type="date" required className="w-auto" max={day(0)} value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} /></Field>
        <Field id="an-to" label="To"><Input id="an-to" type="date" required className="w-auto" max={day(0)} value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} /></Field>
        <Button type="submit" variant="outline">Apply</Button>
        <div role="group" aria-label="Period" className="flex rounded-lg bg-muted p-[3px] sm:ml-auto">{PRESETS.map(([n, label]) => {
          const r = lastDays(n), on = r.from === range.from && r.to === range.to;
          return <button key={n} type="button" aria-pressed={on} onClick={() => pick(r)} className={cn("h-7.5 rounded-md px-2.5 text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50", on && "bg-background text-foreground shadow-sm dark:bg-white/14")}>{label}</button>;
        })}</div>
      </form>
      {error && <Alert tone="danger" className="mb-4">{error}</Alert>}
      {data ? <div className={cn("transition-opacity", loading && "opacity-60")} aria-busy={loading}><Report report={data} onSaved={reload} /></div> : !error && <Loading />}
    </>
  );
}
