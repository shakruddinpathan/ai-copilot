// An MCP server's tools for approval: search and filters, grouped by product › feature, 25 per page, bulk actions per group.
import { useState } from "react";
import { toast } from "sonner";
import { confirm } from "@/components/confirm";
import { Disclosure, Hint } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { plural } from "@/lib/format";
import { MCP_RISK, toolSummary, toolTitle } from "@/lib/mcp";
import { Code } from "./api-steps";
import { RunButton, useWizard } from "./wizard";

const PAGE = 25;
const RISK_TONE = { read: "success", write: "warning", destructive: "danger", unknown: "danger" };
const CHECK = { verified: ["success", "Verified"], needs_attention: ["danger", "Needs attention"], skipped: ["warning", "Not checked"], not_run: ["plain", "Not run (changes data)"] };
const shortRisk = (r) => (MCP_RISK[r] || r).replace(/ \(.*/, "");
const waiting = (t) => t.reviewState === "new" || t.reviewState === "changed";
const STATUS = { on: ["On", (t) => t.enabled], off: ["Off", (t) => !t.enabled], review: ["Waiting for approval", waiting], flagged: ["Flagged", (t) => t.suspicious], attention: ["Self-check: needs attention", (t) => t.check?.status === "needs_attention"] };
const names = (list, k) => list.map((f) => `${f[k]}${f.required ? "*" : ""}`).join(", ");

function Tool({ c, t, reload }) {
  const { owner } = useWizard(), title = toolTitle(t, c), text = String(t.description || "").replace(/\s+/g, " ").trim(), path = `/onboarding/mcp/${c.id}/tools/${t.id}`;
  const set = async (enabled) => {
    const body = { enabled };
    if (enabled && t.suspicious) { // a flagged tool needs an explicit "turn on anyway"
      if (!await confirm("Its description looked like it contained instructions to the AI. The suspicious text was removed, but this server wrote it. Only turn it on if you trust this server.", { title: "Turn on a flagged tool?", confirmLabel: "Turn on anyway" })) return;
      body.acknowledgeWarning = true;
    }
    await api("PATCH", path, body); await reload();
  };
  const [checkTone, checkLabel] = CHECK[t.check?.status] || ["plain", t.check?.status];
  return (
    <li className="grid grid-cols-1 gap-1.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1 basis-56 break-words"><strong className="font-medium">{title}</strong> <span className="text-muted-foreground"><Code>{t.name}</Code></span></div>
        <Badge tone={RISK_TONE[t.riskLevel]} title={MCP_RISK[t.riskLevel]}>{shortRisk(t.riskLevel)}</Badge>
        {t.riskConflict && <Badge tone="warning" title="The server says it only reads data, but its name says it changes data">check risk</Badge>}
        {t.suspicious ? <Badge tone="danger">Flagged</Badge> : t.enabled ? <Badge tone="success">On</Badge> : <Badge tone={waiting(t) ? "warning" : "plain"}>{t.reviewState === "changed" ? "Changed" : t.reviewState === "new" ? "New · off" : "Off"}</Badge>}
        {t.check && <Badge tone={checkTone} title="Self-check">{checkLabel}</Badge>}
        {owner && (t.enabled ? <RunButton id={`tool:${t.id}`} variant="outline" size="sm" aria-label={`Turn off: ${title}`} onRun={() => set(false)}>Turn off</RunButton> : <RunButton id={`tool:${t.id}`} size="sm" aria-label={`Approve: ${title}`} onRun={() => set(true)}>{t.reviewState === "changed" ? "Re-approve" : "Approve"}</RunButton>)}
      </div>
      {t.warning && <Alert tone="danger">{t.warning}</Alert>}
      <Disclosure className="text-[13px] text-muted-foreground" summary={<span className="line-clamp-1 [[open]>summary>&]:line-clamp-none">{text || "Details"}</span>}>
        <div className="mt-1.5 grid gap-1 pl-5 break-words">
          {t.warning && t.originalDescription && <Disclosure summary="Show the server's original text"><pre className="mt-1 font-mono text-xs break-words whitespace-pre-wrap">{t.originalDescription}</pre></Disclosure>}
          {t.reviewState === "changed" && t.changedFields?.length > 0 && <div>Changed since you approved it: {t.changedFields.join(", ")}. Approve it again to turn it back on.</div>}
          <div>Asks users for: {t.fields?.length ? names(t.fields, "name") : "nothing"}</div>
          {t.lookups?.length > 0 && <div>Looks up by name: {names(t.lookups, "entity")} (the user says the name; the copilot finds the record)</div>}
          {t.internalFields?.length > 0 && <div>Filled automatically: <Code>{t.internalFields.join(", ")}</Code></div>}
          {t.check && <div>Self-check: {checkLabel}{t.check.reason && ` — ${t.check.reason}`}</div>}
          {t.purpose && <div>Your note: {t.purpose}</div>}
        </div></Disclosure>
    </li>
  );
}

function Group({ c, name, tools, shown, filtering, reload }) {
  const { owner } = useWizard();
  const [at, setAt] = useState(0);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE)), page = Math.min(at, pages - 1), rows = shown.slice(page * PAGE, (page + 1) * PAGE);
  const reads = tools.filter((t) => !t.enabled && t.riskLevel === "read" && !t.suspicious).length, on = tools.filter((t) => t.enabled).length;
  const bulk = (action) => async () => {
    const off = action === "turn_off";
    if (off && !await confirm(`The copilot will stop using every tool in ${name}.`, { title: "Turn off all?", confirmLabel: "Turn off all" })) return;
    const r = await api("POST", `/onboarding/mcp/${c.id}/tools/bulk`, { group: name, action });
    await reload();
    toast.success(`${plural(r.changed, "tool")} ${off ? "turned off" : "approved"}${r.skipped ? ` · ${r.skipped} flagged left for you to review` : ""}.`);
  };
  return (
    <Disclosure className="rounded-lg border px-3 py-2.5" open={filtering || undefined} summary={<span><b className="font-medium">{name}</b> <span className="text-[13px] text-muted-foreground">· {plural(tools.length, "tool")} · {on} approved{filtering && ` · ${shown.length} match${shown.length === 1 ? "" : "es"}`}</span></span>}>
      {owner && <div className="mt-2 flex flex-wrap gap-2"><RunButton id={`read:${c.id}:${name}`} variant="outline" size="sm" disabled={!reads} onRun={bulk("approve_read")}>Approve all Read{reads > 0 && ` (${reads})`}</RunButton><RunButton id={`off:${c.id}:${name}`} variant="outline" size="sm" disabled={!on} onRun={bulk("turn_off")}>Turn off all</RunButton></div>}
      <ul className="mt-1 divide-y">{rows.map((t) => <Tool key={t.id} c={c} t={t} reload={reload} />)}</ul>
      {pages > 1 && <div className="flex items-center justify-between gap-2 border-t pt-2.5"><Hint>{page * PAGE + 1}–{page * PAGE + rows.length} of {shown.length}</Hint><span className="flex gap-2"><Button variant="outline" size="sm" disabled={!page} onClick={() => setAt(page - 1)}>Previous</Button><Button variant="outline" size="sm" disabled={page >= pages - 1} onClick={() => setAt(page + 1)}>Next</Button></span></div>}
    </Disclosure>
  );
}

export function McpTools({ c, reload }) {
  const [f, setF] = useState({ q: "", risk: "", status: "" });
  const put = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const q = f.q.trim().toLowerCase(), filtering = !!(q || f.risk || f.status);
  const matches = (t) => (!f.risk || t.riskLevel === f.risk) && (!f.status || STATUS[f.status][1](t)) && (!q || `${toolTitle(t, c)} ${t.name} ${t.description} ${t.feature || ""}`.toLowerCase().includes(q));
  const groups = [...Map.groupBy(c.tools, (t) => t.feature || "Server tools")].sort(([a], [b]) => (a === "Server tools") - (b === "Server tools") || a.localeCompare(b))
    // list, get, create, update, then the rest (the server's order within each)
    .map(([name, tools]) => ({ name, tools, shown: tools.filter(matches).sort((a, b) => (a.rank ?? 4) - (b.rank ?? 4)) })).filter((g) => !filtering || g.shown.length);
  return (
    <Disclosure open={c.tools.some((t) => t.suspicious || t.reviewState === "changed")} summary={`${toolSummary(c)}${c.tools.some(waiting) ? " · waiting for your approval" : ""}`}>
      <div className="mt-3 grid grid-cols-1 gap-3">
        <Hint>New, changed and flagged tools stay off until you approve them. Unknown risk is treated as destructive. The copilot only uses approved tools, picking the most relevant ones for each message.</Hint>
        <div className="grid gap-2 sm:grid-cols-3"><Input type="search" aria-label={`Search tools of ${c.name}`} placeholder="Search tools" value={f.q} onChange={put("q")} />
          <Select aria-label="Filter by risk" value={f.risk} onChange={put("risk")}><option value="">Any risk</option>{Object.keys(MCP_RISK).map((r) => <option key={r} value={r}>{shortRisk(r)}</option>)}</Select>
          <Select aria-label="Filter by status" value={f.status} onChange={put("status")}><option value="">Any status</option>{Object.entries(STATUS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}</Select></div>
        {groups.length ? groups.map((g) => <Group key={g.name} c={c} {...g} filtering={filtering} reload={reload} />) : <Hint>No tools match.</Hint>}
      </div>
    </Disclosure>
  );
}
