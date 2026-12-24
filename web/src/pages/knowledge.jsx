// Knowledge: the sources the copilot answers from (the owner adds, edits and deletes; agents view and re-sync),
// and "Ask a test question" with the passages behind the answer.
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { confirm } from "@/components/confirm";
import { Disclosure, Field, Hint, Loading, PageHeader, Stat } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { RadioCards } from "@/components/ui/radio-cards";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { fileToBase64 } from "@/lib/files";
import { plural, when } from "@/lib/format";
import { useKept, useLoad, useOwner } from "@/lib/hooks";
import { cn } from "@/lib/utils";

const TYPES = {
  website: { label: "Website", hint: "We crawl pages on the same site, starting from this address." },
  docs: { label: "Help center / docs", hint: "One URL per line. We only crawl pages under each URL's path." },
  file: { label: "File upload", hint: "PDF, DOCX, TXT or MD, up to 8 MB. Text-based PDFs only (not scans)." },
  qa: { label: "Q&A snippet", hint: "A short question and the exact answer the copilot should give." },
};
const TYPE_LABEL = { website: "Website", docs: "Docs", file: "File", qa: "Q&A", mcp: "MCP" };
const STATUS = { ready: ["success", "Ready"], failed: ["danger", "Failed"], pending: ["warning", "Queued"], syncing: ["warning", "Syncing"], indexing: ["warning", "Indexing"], needs_reindex: ["warning", "Re-indexing"] };
const BUSY = ["syncing", "indexing", "needs_reindex"];
const crawled = (s) => s.type === "website" || s.type === "docs";
const link = "text-foreground underline decoration-border underline-offset-4 break-all hover:decoration-current";
const WebLink = ({ url, children }) => (/^https?:/i.test(url || "") ? <a className={link} href={url} target="_blank" rel="noopener noreferrer">{children || url}</a> : <>{children}</>);

/* ---- Add a source ---- */
async function readForm(type, form) {
  const v = Object.fromEntries(new FormData(form));
  if (type === "website") return { type, urls: [v.url], maxPages: +v.max, schedule: v.schedule };
  if (type === "docs") return { type, urls: v.urls.split(/\s+/).filter(Boolean), maxPages: +v.max, schedule: v.schedule };
  if (type === "qa") return { type, question: v.question, answer: v.answer };
  if (!v.file?.name) throw new Error("Choose a file to upload.");
  if (v.file.size > 8 * 1024 * 1024) throw new Error("File is too large (max 8 MB).");
  return { type, fileName: v.file.name, contentBase64: await fileToBase64(v.file) };
}

function AddSource({ onAdded }) {
  const [type, setType] = useKept("knowledge.type", "website");
  const [round, setRound] = useState(0); // a new key empties the form
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try {
      await api("POST", "/knowledge/sources", await readForm(type, e.target));
      setMsg({ tone: "success", text: type === "website" || type === "docs" ? "Source added. Crawling now; this can take a minute." : "Source added and indexed." });
      setRound(round + 1); onAdded();
    } catch (err) { setMsg({ tone: "danger", text: err.message }); }
    setBusy(false);
  };
  return (
    <Card>
      <CardHeader><CardTitle>Add a source</CardTitle><CardDescription>Content is split into small passages, indexed for your company only, and can be re-synced any time.</CardDescription></CardHeader>
      <CardContent className="grid grid-cols-1 gap-5">
        <RadioCards label="Source type" options={Object.entries(TYPES).map(([value, t]) => ({ value, label: t.label }))} value={type} disabled={busy} onChange={(t) => { setType(t); setMsg(null); }} />
        <form key={type + round} onSubmit={submit} className="grid gap-5">
          {type === "website" && <Field id="kn-url" label="Website URL"><Input id="kn-url" name="url" type="text" inputMode="url" placeholder="https://www.yourcompany.com" required /></Field>}
          {type === "docs" && <Field id="kn-urls" label="Help center / docs URLs"><Textarea id="kn-urls" name="urls" rows={3} placeholder={"https://help.yourcompany.com/\nhttps://docs.yourcompany.com/guides/"} required /></Field>}
          {(type === "website" || type === "docs") && <div className="grid gap-5 sm:grid-cols-2">
            <Field id="kn-max" label="Max pages"><Input id="kn-max" name="max" type="number" min={1} max={100} defaultValue={type === "docs" ? 50 : 25} /></Field>
            <Field id="kn-schedule" label="Re-sync automatically"><Select id="kn-schedule" name="schedule"><option value="off">Off (re-sync manually)</option><option value="daily">Daily</option><option value="weekly">Weekly</option></Select></Field>
          </div>}
          {type === "file" && <Field id="kn-file" label="File"><Input id="kn-file" name="file" type="file" accept=".pdf,.docx,.txt,.md" required className="py-1.5 file:mr-3 file:text-sm file:font-medium" /></Field>}
          {type === "qa" && <><Field id="kn-q" label="Question"><Input id="kn-q" name="question" placeholder="Do you offer refunds?" required maxLength={500} /></Field><Field id="kn-a" label="Answer"><Textarea id="kn-a" name="answer" rows={4} required maxLength={5000} /></Field></>}
          <div className="flex flex-wrap items-center justify-between gap-3"><Hint>{TYPES[type].hint}</Hint><Button type="submit" className="ml-auto" disabled={busy}>{busy ? "Working…" : type === "file" ? "Upload" : "Add source"}</Button></div>
        </form>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      </CardContent>
    </Card>
  );
}

/* ---- Test question ---- */
const NOT_FOUND = { no_docs_answer: "Nothing in your content covers this question.", answer_not_verified: "The AI's answer couldn't be verified against your content, so the “couldn't find that” reply was sent instead." };
const missText = (h, th) => ({
  floor: `not similar enough (needs ${th.similarity}), and it shares too few of the question's words (needs ${Math.round(th.coverage * 100)}%)`,
  page_limit: "relevant, but two passages of this page are already used", limit: "relevant, but better passages filled the space",
}[h.missReason] || "not used");
const num = (x) => x ?? "–";

const Box = ({ className, ...props }) => <div className={cn("grid gap-1.5 rounded-lg border p-3 text-[13px]", className)} {...props} />;
const Passage = ({ h, note }) => (
  <Box>
    <div className="flex flex-wrap items-center gap-2"><strong className="font-medium">{h.n ? `[${h.n}] ` : ""}{h.title || h.sourceName}{h.section && h.section !== h.title ? ` › ${h.section}` : ""}</strong><Badge>{TYPE_LABEL[h.sourceType] || h.sourceType}</Badge></div>
    <Hint className="text-xs">Similarity {num(h.similarity)} · word match {num(h.rank)} · words covered {h.coverage == null ? "–" : `${Math.round(h.coverage * 100)}%`} · combined {h.fused}</Hint>
    <Hint className="text-xs">{note}</Hint><WebLink url={h.url} />
    <p className="break-words whitespace-pre-wrap text-muted-foreground">{h.text}</p>
  </Box>
);
const Part = ({ title, children }) => <section className="grid gap-2"><h4 className="text-sm font-semibold">{title}</h4>{children}</section>;

function TestResult({ r }) {
  const a = r.answer, sources = a.sources.map((s) => `[${s.n}] ${s.fileName || s.title || s.sourceName}`).join(", ");
  return (
    <div className="grid gap-5">
      <Part title="Answer">
        <Box>
          <p className="break-words whitespace-pre-wrap">{a.reply}</p>
          {sources && <Hint>Sources: {sources}</Hint>}
          {a.notFound && <Hint>{NOT_FOUND[a.notFound] || "No answer was found."} Add a source or a Q&A that covers it.</Hint>}
          {a.checkFailed && <Hint>The AI couldn't check your content just now (busy or unavailable). Try again in a minute.</Hint>}
          {a.linksRemoved > 0 && <Hint>{a.linksRemoved === 1 ? "1 link or email address" : `${a.linksRemoved} links or email addresses`} not in the cited passages removed.</Hint>}
        </Box>
        <Hint>{r.intent ? `Read as: ${r.intent.kind || "unknown"}${r.intent.rewrite ? ` · also searched: “${r.intent.rewrite}”` : ""}` : "The question couldn't be classified, so only its own words were searched."}</Hint>
      </Part>
      <Part title="Passages the AI checked">{r.hits.length ? r.hits.map((h, i) => <Passage key={i} h={h} note={h.passedBy === "similarity" ? "Checked: similar in meaning" : "Checked: shares the question's words"} />) : <Hint>None.</Hint>}</Part>
      {r.nearMisses.length > 0 && <Part title="Closest passages left out">{r.nearMisses.map((h, i) => <Passage key={i} h={h} note={`Left out: ${missText(h, r.thresholds)}`} />)}</Part>}
    </div>
  );
}

function TestQuestion({ owner }) {
  const [state, set] = useState({ busy: false, result: null, error: "" });
  const ask = async (e) => {
    e.preventDefault();
    const question = new FormData(e.target).get("question").trim(); if (!question) return;
    set({ busy: true, result: null, error: "" });
    try { set({ busy: false, result: await api("POST", "/knowledge/test", { question }), error: "" }); } catch (err) { set({ busy: false, result: null, error: err.message }); }
  };
  return (
    <Card>
      <CardHeader><CardTitle>Ask a test question</CardTitle><CardDescription>See the answer a visitor who isn't signed in would get, and the passages behind it. Test questions don't count in chat logs or analytics.</CardDescription></CardHeader>
      <CardContent className="grid grid-cols-1 gap-4">
        {owner ? <form onSubmit={ask} className="flex gap-2"><Input name="question" aria-label="Question" placeholder="e.g. How do I reset my password?" /><Button type="submit" disabled={state.busy}>Ask</Button></form> : <Hint>Only the account owner can run test questions.</Hint>}
        <div aria-live="polite" className="empty:-mt-4">{state.busy && <Hint>Asking…</Hint>}{state.error && <Alert tone="danger">{state.error}</Alert>}{state.result && <TestResult r={state.result} />}</div>
      </CardContent>
    </Card>
  );
}

/* ---- Sources ---- */
// Progress while indexing, the re-index reason, and when a failed source is retried (or that only Retry will)
function StatusNote({ s }) {
  if (s.status === "syncing" && s.crawl) return <Hint>{s.crawl.pages} pages read, {s.crawl.queued} queued</Hint>;
  if (s.status === "indexing" && s.progress) return <Hint>{s.progress.done}/{s.progress.total} passages</Hint>;
  if (s.status === "needs_reindex") return <Hint>Re-indexing for the new embedding model</Hint>;
  if (s.status !== "failed") return null;
  if (s.failedPhase === "limit") return <Hint>{s.failedReason} Not retried automatically.</Hint>;
  return <><Hint>{s.failedReason}</Hint><Hint>{s.retryAt ? `Next automatic retry: ${when(s.retryAt)}` : "Not retried automatically any more. Click Retry."}</Hint></>;
}

// Pages the crawl skipped, and pages whose text looked like instructions to the AI (the owner can mark one OK)
function CrawlNotes({ s, owner, onFlag }) {
  const sk = s.skipped || {}, flagged = s.flaggedPages || [];
  const skipped = [[sk.login, "login pages"], [sk.robots, "blocked by robots.txt"], [sk.redirect, "redirects off the site"]].filter(([n]) => n).map(([n, l]) => `${n} ${l}`).join(", ");
  return <>
    {skipped && <Hint>Skipped: {skipped}</Hint>}
    {flagged.length > 0 && <Disclosure className="mt-1 text-[13px] text-muted-foreground" summary={`${plural(s.flaggedCount, "page")} with text that looked like instructions to the AI (removed)`}>
      <ul className="mt-2 grid gap-2 pl-5">{flagged.map((p) => (
        <li key={p.key} className="flex flex-wrap items-center gap-2">
          <span><WebLink url={p.url}>{p.title || p.url}</WebLink>: {p.flags.join(", ")}</span>
          {p.approved && <><Badge tone="success">Marked OK</Badge>{p.decidedBy?.email && <span>by {p.decidedBy.email}, {when(p.decidedAt)}</span>}</>}
          {owner && <Button variant="outline" size="sm" title={p.approved ? undefined : "A false positive: keep this page's text as it is from the next sync on"} onClick={() => onFlag(p.key, !p.approved)}>{p.approved ? "Undo" : "Mark as OK"}</Button>}
        </li>))}
      </ul>
    </Disclosure>}
  </>;
}

function SourceRow({ s, owner, reload }) {
  const [busy, setBusy] = useState(false);
  const run = async (method, path, body, done) => {
    setBusy(true);
    try { await api(method, `/knowledge/sources/${s.id}${path}`, body); if (done) toast.success(done); } catch (e) { toast.error(e.message); }
    await reload(); setBusy(false);
  };
  const remove = async () => { if (await confirm("This deletes the source and everything indexed from it.", { title: "Delete source?", confirmLabel: "Delete" })) run("DELETE", ""); };
  const [tone, label] = STATUS[s.status] || ["plain", s.status];
  return (
    <TableRow>
      <TableCell className="min-w-56">
        <strong className="font-medium">{s.name}</strong>
        {s.urls?.map((u) => <Hint key={u} className="break-all">{u}</Hint>)}
        {s.type === "qa" && <Hint>{(s.answer || "").slice(0, 140)}</Hint>}
        {s.type === "mcp" && <Hint>{s.documentCount || 0} resources, updated each time the MCP server syncs</Hint>}
        <CrawlNotes s={s} owner={owner} onFlag={(key, ok) => run("POST", "/flagged", { key, ok }, ok ? "Marked OK: the text is kept from the next sync" : "Undone")} />
      </TableCell>
      <TableCell>{TYPE_LABEL[s.type]}</TableCell>
      <TableCell className="max-w-72 min-w-52"><Badge tone={tone}>{label}</Badge><StatusNote s={s} />
        {s.pageCount > 0 && crawled(s) && <Hint>{plural(s.pageCount, "page")}</Hint>}
        {s.embedderId && <Hint>Model {s.embedderId}{s.embedderCurrent ? "" : " (not the current one)"}</Hint>}</TableCell>
      <TableCell className="tabular-nums">{s.chunkCount || 0}</TableCell>
      <TableCell>{s.lastSyncedAt ? when(s.lastSyncedAt) : "—"}</TableCell>
      <TableCell>{!crawled(s) ? "—" : owner ? <Select size="sm" className="w-28" aria-label={`Auto re-sync: ${s.name}`} value={s.schedule || "off"} disabled={busy} onChange={(e) => run("PATCH", "", { schedule: e.target.value })}><option value="off">Off</option><option value="daily">Daily</option><option value="weekly">Weekly</option></Select> : s.schedule || "off"}</TableCell>
      <TableCell><div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" disabled={busy || BUSY.includes(s.status)} onClick={() => run("POST", "/sync", {})}>{s.status === "failed" ? "Retry" : "Re-sync"}</Button>
        {owner && <Button variant="outline" size="sm" disabled={busy} onClick={remove}>Delete</Button>}
      </div></TableCell>
    </TableRow>
  );
}

export function KnowledgePage() {
  const owner = useOwner();
  const { data, error, reload } = useLoad("/knowledge");
  // While something is being indexed, look again 3 seconds after each answer (this poll also moves the indexing on)
  const working = !!data?.sources.some((s) => s.status === "pending" || BUSY.includes(s.status));
  const again = useRef(reload); again.current = reload;
  useEffect(() => {
    if (!working) return;
    let timer, stopped = false;
    const next = () => { timer = setTimeout(async () => { await again.current(); if (!stopped) next(); }, 3000); };
    next();
    return () => { stopped = true; clearTimeout(timer); };
  }, [working]);
  const t = data?.totals;
  return (
    <>
      <PageHeader title="Knowledge">Content the copilot answers from. It cites the source it used, and says it couldn't find an answer when nothing here covers a question.</PageHeader>
      <div className="grid grid-cols-1 gap-6">
        {t && <div className="grid grid-cols-2 gap-4 lg:grid-cols-4"><Stat label="Sources" value={t.sources} /><Stat label="Ready" value={t.ready} /><Stat label="Passages indexed" value={t.chunks} /><Stat label="Failed" value={t.failed} /></div>}
        {!owner && <Alert>Only the account owner can add, edit or delete sources. You can view and re-sync them.</Alert>}
        <div className={cn("grid grid-cols-1 items-start gap-6", owner && "lg:grid-cols-[minmax(0,1fr)_minmax(0,380px)]")}>{owner && <AddSource onAdded={reload} />}<TestQuestion owner={owner} /></div>
        <Card>
          <CardHeader><CardTitle>Sources</CardTitle></CardHeader>
          <CardContent className="grid grid-cols-1 gap-4">
            {error && <Alert tone="danger">{error}</Alert>}
            {!data ? !error && <Loading /> : !data.sources.length ? <Hint>No sources yet. {owner ? "Add your website, help center, files or Q&A snippets above." : "The account owner can add them."}</Hint> : (
              <Table className="min-w-220">
                <TableHeader><TableRow><TableHead>Source</TableHead><TableHead>Type</TableHead><TableHead>Status</TableHead><TableHead>Passages</TableHead><TableHead>Last synced</TableHead><TableHead>Auto re-sync</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                <TableBody>{data.sources.map((s) => <SourceRow key={s.id} s={s} owner={owner} reload={reload} />)}</TableBody>
              </Table>)}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
