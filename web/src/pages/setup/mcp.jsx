// Wizard step "Connect MCP server": the company's servers (connect, test, style, context, groups to import, tools) and the add/edit form.
import { useState } from "react";
import { toast } from "sonner";
import { confirm } from "@/components/confirm";
import { McpCrawlSteps } from "@/components/mcp-crawl-steps";
import { Disclosure, Field, Hint, Loading } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { plural, when } from "@/lib/format";
import { useLoad } from "@/lib/hooks";
import { MCP_AUTH, MCP_STYLES, MCP_TRANSPORTS, goTo, toolSummary, withCrawlProgress } from "@/lib/mcp";
import { Code } from "./api-steps";
import { McpFeatures } from "./mcp-features";
import { McpForm } from "./mcp-form";
import { McpTools } from "./mcp-tools";
import { RunButton, StepFrame, useWizard } from "./wizard";

const STATUS = { pending: ["warning", "Not tested"], connected: ["success", "Connected"], error: ["danger", "Error"] };
const ERRORS = { AUTH_FAILED: "Sign-in failed", NOT_FOUND: "Not found", PERMISSION_DENIED: "Permission denied", TIMEOUT: "Timed out", RATE_LIMITED: "Rate limited", PROTOCOL_ERROR: "Protocol error", SERVER_ERROR: "Server error", TOOL_ERROR: "Tool error", INVALID_CONFIG: "Invalid settings" };
const STYLE_SOURCE = { heuristic: "detected from the tool schemas", llm: "suggested by the AI", admin: "set by you" };
const labelOf = (list, v) => list.find(([k]) => k === v)?.[1] || v;

// Text from the server that looked like instructions to the AI (prompt injection)
function Flagged({ c }) {
  const f = c.flagged || {}, parts = [f.tools && plural(f.tools, "tool"), f.resources && plural(f.resources, "resource"), f.prompts && plural(f.prompts, "prompt")].filter(Boolean);
  if (!parts.length) return null;
  const items = [...(c.flaggedResources || []).map((r) => `Resource “${r.title}”: ${r.warning}`), ...(c.flaggedPrompts || []).map((p) => `Prompt “${p.name}”: ${p.warning}`)];
  return <><Alert tone="danger">Possible prompt injection in {parts.join(", ")} from this server. The suspicious text was removed and flagged tools stay off until you review them.</Alert>
    {items.length > 0 && <Disclosure className="text-[13px] text-muted-foreground" summary="Flagged resources and prompts"><ul className="mt-2 list-disc pl-6">{items.map((i) => <li key={i}>{i}</li>)}</ul></Disclosure>}</>;
}
function SyncChanges({ d }) {
  if (!d) return null;
  const part = (list, word) => list.length > 0 && `${list.length} ${word} (${list.slice(0, 5).map((x) => x.name || x).join(", ")}${list.length > 5 ? "…" : ""})`;
  return <Hint>Tool changes at the last sync {when(d.at)}: {[part(d.added, "new"), part(d.changed, "changed"), part(d.removed, "removed")].filter(Boolean).join(" · ")}.{d.changed.length > 0 && " Changed tools were turned off until you approve them again."}</Hint>;
}

const contextText = (o) => Object.entries(o || {}).map(([k, v]) => `${k}=${v}`).join("\n");
const parseContext = (text) => Object.fromEntries(text.split("\n").map((l) => [l, l.indexOf("=")]).filter(([, i]) => i > 0).map(([l, i]) => [l.slice(0, i).trim(), l.slice(i + 1).trim()]));

// Several organizations (accounts, workspaces…) behind one sign-in: the owner picks one once
function ContextChoice({ c, choice, onUse }) {
  const { owner } = useWizard();
  const [value, setValue] = useState(choice.options[0]?.value);
  return <div role="group" aria-label={`Pick the ${choice.label}`} className="grid gap-2 rounded-lg border border-warning/30 bg-warning/6 p-3"><div><strong className="font-medium">This account has {choice.options.length} {choice.label}s.</strong> Which one should the copilot use?</div>
    <div className="flex flex-wrap gap-2"><Select className="max-w-80" aria-label={choice.label} disabled={!owner} value={value} onChange={(e) => setValue(e.target.value)}>{choice.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</Select>
      {owner && <RunButton id={`ctx:${c.id}:${choice.key}`} onRun={() => onUse({ ...c.contextOverrides, [choice.key]: value })}>Use this {choice.label}</RunButton>}</div></div>;
}

// How the server's tools are found (style, crawl log) and the values filled into every call
function Resolution({ c, reload }) {
  const { owner, busy, run } = useWizard();
  const [context, setContext] = useState(() => contextText(c.contextOverrides));
  if (!c.lastSyncedAt) return null;
  const cl = c.classification || { style: c.style || "flat", source: "heuristic", confirmed: true, unsure: [] }, cr = c.crawl, values = Object.entries({ ...c.context, ...c.contextOverrides });
  const path = `/onboarding/mcp/${c.id}`;
  const change = (body, then) => async () => { try { await api("PATCH", path, body); if (then) await api("POST", `${path}/${then}`, {}); } finally { await reload(); } };
  return (
    <Disclosure open={!cl.confirmed || c.contextChoices?.length > 0} summary={`Server style: ${labelOf(MCP_STYLES, cl.style)} · ${STYLE_SOURCE[cl.source] || cl.source}${cl.confirmed ? "" : " · please confirm"}`}>
      <div className="mt-3 grid grid-cols-1 gap-3 text-[13px]">
        {cl.unsure?.length > 0 && <Hint>Unsure about: {cl.unsure.join("; ")}.</Hint>}
        {c.metaTools?.length > 0 && <Hint>Internal discovery tools (the copilot uses them by itself; they are never shown to the AI): {c.metaTools.map((m, i) => <span key={m.name}>{i > 0 && ", "}<Code>{m.name}</Code> {m.role}</span>)}</Hint>}
        <div className="flex flex-wrap gap-2"><Select className="max-w-96" aria-label="Server style" disabled={!owner || !!busy} value={cl.style} onChange={(e) => run(`style:${c.id}`, change({ style: e.target.value }, "test"))}>{MCP_STYLES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>
          {owner && !cl.confirmed && <RunButton id={`confirm:${c.id}`} onRun={change({ confirmStyle: true })}>Confirm</RunButton>}</div>
        {cr && <><Hint>Discovery crawl: {cr.status} · {cr.found ?? 0} tools found{cr.calls ? ` in ${cr.calls} calls` : ""}{cr.finishedAt ? ` · ${when(cr.finishedAt)}` : ""}{cr.status === "partial" && " · stopped at a limit; tools it didn't reach this time were kept"}</Hint><McpCrawlSteps crawl={cr} /></>}
        {(c.contextChoices || []).map((ch) => <ContextChoice key={ch.key} c={c} choice={ch} onUse={(context) => change({ context }, "recheck")()} />)}
        <Hint>Context (filled into every call, never asked from users): {values.length ? values.map(([k, v], i) => <span key={k}>{i > 0 && ", "}<Code>{k}</Code> = {String(v)}</span>) : "none found"}.</Hint>
        <Field id={`ctx-${c.id}`} label="Your values (one name=value per line; they win over what the sync found)"><Textarea id={`ctx-${c.id}`} rows={2} spellCheck={false} disabled={!owner} className="font-mono" value={context} onChange={(e) => setContext(e.target.value)} /></Field>
        {owner && <RunButton id={`context:${c.id}`} variant="outline" size="sm" className="justify-self-start" onRun={change({ context: parseContext(context) }, "recheck")}>Save context</RunButton>}
      </div>
    </Disclosure>
  );
}

function Server({ c, reload, onEdit }) {
  const { owner, busy, reload: reloadWizard, run, say } = useWizard();
  const a = c.auth || {}, path = `/onboarding/mcp/${c.id}`, oauth = c.authType === "oauth", [tone, status] = STATUS[c.status] || ["plain", c.status];
  const total = (c.features || []).reduce((n, f) => n + (f.count || 0), 0);
  // The list is loaded again after a failure too: the server's own error is shown on its card
  const test = async () => {
    let r;
    try { r = await withCrawlProgress(c.id, (n) => say("info", `Discovering tools… ${n} found so far.`), () => api("POST", `${path}/test`, {})); } finally { await reload(); }
    await reloadWizard();
    say(...(r.status === "connected" ? ["success", `${r.name}: connected, ${r.tools.length} tools found${r.sync?.added ? ` (${r.sync.added} new)` : ""}.`] : ["", ""]));
  };
  const discover = async () => {
    let r;
    try { r = await api("POST", `${path}/discover`, {}); } finally { await reload(); }
    toast.success(r.crawl ? `Discovery: ${r.crawl.status}, ${r.crawl.found ?? 0} tools found.` : `Server style: ${r.style}. Nothing to crawl.`);
  };
  // The vendor's sign-in page sends the browser back to /auth/mcp/callback, and from there to this step
  const signIn = async () => {
    const r = await api("POST", `${path}/oauth`, { reconnect: !!(c.reauthRequired || a.signedIn) });
    if (/^https?:\/\//.test(r.authorizationUrl || "")) return goTo.url(r.authorizationUrl);
    await reload(); await reloadWizard();
  };
  const importGroups = async (body) => {
    let r;
    try { r = await withCrawlProgress(c.id, (n) => say("info", `Importing tools… ${n} found so far.`), () => api("POST", `${path}/features`, body)); } finally { await reload(); }
    await reloadWizard();
    say("success", `${r.name}: ${toolSummary(r)}.`);
  };
  const remove = async () => {
    if (!await confirm(`The copilot will stop using the tools from ${c.name}.`, { title: "Remove MCP server?", confirmLabel: "Remove" })) return;
    run(`remove:${c.id}`, async () => { await api("DELETE", path); await reload(); await reloadWizard(); });
  };
  return (
    <section aria-label={c.name} className="grid grid-cols-1 gap-4 rounded-lg border p-4">
      <div className="grid gap-1"><h4 className="flex flex-wrap items-center gap-2 font-semibold">{c.name}<Badge tone={tone}>{status}</Badge>{c.status === "error" && c.errorType && <Badge tone="danger">{ERRORS[c.errorType] || c.errorType}</Badge>}</h4>
        <Hint><Code>{c.serverUrl}</Code> · {labelOf(MCP_TRANSPORTS, c.transport)} · {MCP_AUTH[c.authType]?.label || c.authType}{a.saved?.length > 0 && ` (${a.saved.join(", ")} saved)`}</Hint>
        {c.serverName && <Hint>Server: {c.serverName}{c.serverVersion && ` ${c.serverVersion}`} · MCP {c.protocolVersion || "?"} · {toolSummary(c)}{c.resources > 0 && ` · ${plural(c.resources, "resource")}`}{c.prompts > 0 && ` · ${plural(c.prompts, "prompt")}`}{c.lastSyncedAt && ` · synced ${when(c.lastSyncedAt)}`}</Hint>}</div>
      {c.lastError && <Alert tone="danger">{c.lastError}</Alert>}
      <Flagged c={c} /><SyncChanges d={c.lastSyncDiff} />
      <Resolution key={contextText(c.contextOverrides)} c={c} reload={reload} />
      {c.featuresPending && <Alert tone="warning"><strong>Connected, nothing imported yet.</strong> This server has {total} tools, too many to use all at once. Pick the groups your users need below (we selected a starter set from common records and your company profile), then press <strong>Import tools</strong>. You can add more groups later.</Alert>}
      <McpFeatures key={`${c.lastSyncedAt}:${(c.features || []).filter((f) => f.selected).map((f) => f.key)}`} c={c} onImport={importGroups} />
      {c.tools.length > 0 && <McpTools c={c} reload={reload} />}
      <div className="flex flex-wrap gap-2 border-t pt-4">
        {oauth && owner && <RunButton id={`oauth:${c.id}`} size="sm" onRun={signIn}>{a.signedIn && !c.reauthRequired ? "Sign in again" : c.reauthRequired && c.lastSyncedAt ? "Reconnect" : "Connect"}</RunButton>}
        <RunButton id={`test:${c.id}`} size="sm" variant={oauth || c.lastSyncedAt ? "outline" : "default"} disabled={oauth && !a.signedIn} onRun={test}>Test connection</RunButton>
        {c.lastSyncedAt && <RunButton id={`discover:${c.id}`} size="sm" variant="outline" title="Decide the server style again and crawl its discovery tools" onRun={discover}>Re-run discovery</RunButton>}
        {owner && <><Button size="sm" variant="outline" disabled={!!busy} onClick={onEdit}>Edit</Button><Button size="sm" variant="outline" disabled={!!busy} onClick={remove}>Remove</Button></>}
      </div>
    </section>
  );
}

export function McpStep() {
  const { owner, say } = useWizard();
  const { data: list, error, reload } = useLoad("/onboarding/mcp");
  const [editing, setEditing] = useState(null); // a server's id | "new"
  const save = async () => { if (editing) throw new Error("Save or cancel the MCP server you're editing first."); await api("POST", "/onboarding/mcp/done", {}); };
  const saved = async (r) => { setEditing(null); await reload(); say("success", `${r.name} saved. Press Test connection to check it.`); };
  const edited = list?.find((c) => c.id === editing);
  return (
    <StepFrame onSave={save}>
      {!owner && <Hint>Only the account owner can connect, edit or delete MCP servers. You can view, sync and test them.</Hint>}
      {error && <Alert tone="danger">{error}</Alert>}
      {!list ? !error && <Loading /> : <>
        {list.map((c) => <Server key={c.id} c={c} reload={reload} onEdit={() => setEditing(c.id)} />)}
        {!list.length && !editing && <Hint>No MCP servers yet. This step is optional: press Continue to skip it.</Hint>}
        {owner && (editing === "new" || edited ? <McpForm key={editing} c={edited} onSaved={saved} onCancel={() => setEditing(null)} /> : <Button variant="outline" className="justify-self-start" onClick={() => setEditing("new")}>Add MCP server</Button>)}</>}
    </StepFrame>
  );
}
