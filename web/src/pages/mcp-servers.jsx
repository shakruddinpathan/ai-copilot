// MCP servers: connection health, "Try a tool" (runs on the real server), and a setup guide.
import { useState } from "react";
import { Link, NavLink, useParams } from "react-router";
import { toast } from "sonner";
import { JsonBlock } from "@/components/code-block";
import { McpCrawlSteps } from "@/components/mcp-crawl-steps";
import { Disclosure, Field, Hint, Loading, PageHeader } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { when } from "@/lib/format";
import { useKept, useLoad, useOwner } from "@/lib/hooks";
import { cn } from "@/lib/utils";

const TABS = [["health", "Connection health"], ["try", "Try a tool"], ["guide", "Setup guide"]];
const RISK_TONE = { read: "success", write: "warning", destructive: "danger", unknown: "danger" };
const STATUS = { connected: ["success", "Connected"], error: ["danger", "Error"], pending: ["warning", "Not tested"] };
const link = "underline decoration-border underline-offset-4 hover:decoration-current";
const code = "font-mono text-xs break-all";
const time = (t) => (t ? when(t) : "Never");
const Stats = ({ items }) => <dl className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-4">{items.map(([k, v]) => <div key={k}><dt className="text-[13px] text-muted-foreground">{k}</dt><dd className="font-medium break-words">{v}</dd></div>)}</dl>;

/* ---- Connection health ---- */
const ACTIONS = { test: ["Re-sync", "Re-synced"], discover: ["Re-run discovery", "Discovery finished"], ping: ["Test connection", "Connection checked"] };
export const goTo = { url: (url) => { window.location.href = url; } }; // replaced in tests

function Connection({ c, reload, onTry }) {
  const owner = useOwner();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [tone, status] = STATUS[c.status] || ["plain", c.status];
  const run = async (key, fn, done) => { setBusy(key); setError(""); try { if (await fn() !== "leaving") { toast.success(done); await reload(); } } catch (e) { setError(e.message); } setBusy(""); };
  const act = (key) => run(key, () => api("POST", `/onboarding/mcp/${c.id}/${key}`), ACTIONS[key][1]);
  const reconnect = () => run("reconnect", async () => {
    if (c.authType !== "oauth") return void await api("POST", `/onboarding/mcp/${c.id}/ping`);
    const r = await api("POST", `/onboarding/mcp/${c.id}/oauth`, { reconnect: true });
    if (r.authorizationUrl) { goTo.url(r.authorizationUrl); return "leaving"; }
  }, "Connection checked");
  const errors = Object.entries(c.errorsByType24h || {}), r = c.lastRequest;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">{c.name} <Badge tone={tone}>{status}</Badge>{c.needsResync && <Badge tone="warning">Re-sync needed</Badge>}</CardTitle>
        <Hint className="break-all">{c.serverUrl}{c.serverName ? ` · ${c.serverName}${c.serverVersion ? ` ${c.serverVersion}` : ""}` : ""}</Hint>
      </CardHeader>
      <CardContent className="grid grid-cols-1 gap-4">
        {c.lastError && <Alert tone="danger">{c.errorType ? `${c.errorType}: ` : ""}{c.lastError}</Alert>}
        {c.instructionsWarning && <Alert tone="danger">{c.instructionsWarning}</Alert>}
        {c.toolsCapped && <Hint>This server lists more tools than we keep; {c.toolsSkipped} were skipped.</Hint>}
        {c.crawl && <div className="grid gap-1.5"><Hint>Discovery crawl: {c.crawl.status} · {c.crawl.found ?? 0} tools{c.crawl.calls ? ` in ${c.crawl.calls} calls` : ""}{c.crawl.finishedAt ? ` · ${when(c.crawl.finishedAt)}` : ""}.</Hint><McpCrawlSteps crawl={c.crawl} /></div>}
        <Stats items={[
          ["Last sync", time(c.lastSyncedAt)], ["Last test", time(c.lastTestedAt)], ["Protocol", c.protocolVersion || "—"], ["Transport", c.transport === "sse_legacy" ? "SSE (legacy)" : "Streamable HTTP"], ["Sign-in", c.authStatus],
          ["Tools", `${c.enabledTools} on / ${c.toolCount}`], ["Style", `${c.style || "flat"}${c.styleConfirmed === false ? " (confirm in Setup)" : ""}`], ["Self-check", `${c.checks?.verified || 0} verified${c.checks?.needs_attention ? ` · ${c.checks.needs_attention} need attention` : ""}`],
          ["Calls (24h)", c.calls24h], ["Error rate (24h)", c.errorRate24h == null ? "—" : `${Math.round(c.errorRate24h * 1000) / 10}%`], ["Avg latency (24h)", c.avgLatencyMs24h == null ? "—" : `${c.avgLatencyMs24h} ms`]]} />
        {r && <Hint>Last request: <code className={code}>{r.method} {r.protocol}//{r.host}{r.path}</code> → {r.status == null ? "no response" : `HTTP ${r.status}`}{r.rpc ? ` (${r.rpc})` : ""} · {time(r.at)}</Hint>}
        {errors.length > 0 && <Hint>Errors: {errors.map(([k, n]) => `${k} × ${n}`).join(", ")}</Hint>}
        {error && <Alert tone="danger">{error}</Alert>}
        <div className="flex flex-wrap gap-2 border-t pt-5">
          {Object.entries(ACTIONS).map(([k, [label]]) => <Button key={k} variant="outline" size="sm" disabled={!!busy} onClick={() => act(k)}>{busy === k ? "Working…" : label}</Button>)}
          {(owner || c.authType !== "oauth") && <Button variant="outline" size="sm" disabled={!!busy} onClick={reconnect}>{busy === "reconnect" ? "Working…" : "Reconnect"}</Button>}
          <Button asChild size="sm" className="sm:ml-auto"><Link to="/mcp-servers/try" onClick={() => onTry(c.id)}>Try a tool</Link></Button>
        </div>
      </CardContent>
    </Card>
  );
}

/* ---- Try a tool ---- */
function RunTool({ path, t }) {
  const owner = useOwner(), canRun = !t.write || owner; // tools that may change data: the owner only (the server checks too)
  const [args, setArgs] = useState(() => JSON.stringify(t.example, null, 2));
  const [ask, setAsk] = useState(null); // the server's "please confirm" answer for exactly these arguments
  const [out, setOut] = useState(null); // { errors } | { result }
  const [busy, setBusy] = useState(false);
  const run = async (confirmHash) => {
    let parsed;
    setAsk(null); setOut(null);
    try { parsed = JSON.parse(args || "{}"); } catch { return setOut({ errors: ["Arguments aren't valid JSON."] }); }
    setBusy(true);
    try {
      const r = await api("POST", `${path}/try`, { args: parsed, confirmHash });
      if (r.validationErrors) setOut({ errors: r.validationErrors }); else if (r.needsConfirmation) setAsk(r); else setOut({ result: r });
    } catch (e) { setOut({ errors: [e.message] }); }
    setBusy(false);
  };
  const r = out?.result;
  return (
    <Card>
      <CardHeader><CardTitle className="flex flex-wrap items-center gap-2">{t.title || t.name} <Badge tone={RISK_TONE[t.riskLevel]}>{t.riskLevel}</Badge>{!t.enabled && <Badge>off for the copilot</Badge>}</CardTitle><Hint><code className={code}>{t.name}</code> — {t.description || "No description."}</Hint></CardHeader>
      <CardContent className="grid grid-cols-1 gap-4">
        {t.warning && <Alert tone="danger">{t.warning}</Alert>}
        <Disclosure summary="Input schema (as the server sent it)"><div className="mt-2"><JsonBlock value={t.inputSchema} /></div></Disclosure>
        <Disclosure summary="Schema the model sees"><div className="mt-2"><JsonBlock value={t.modelSchema} /></div></Disclosure>
        <Field id="mc-args" label="Arguments (JSON)"><Textarea id="mc-args" rows={7} spellCheck={false} disabled={busy} className="font-mono" value={args} onChange={(e) => { setArgs(e.target.value); setAsk(null); }} /></Field>
        <div className="flex flex-wrap items-center gap-3"><Button disabled={!canRun || busy} onClick={() => run(null)}>{busy ? "Running…" : t.write ? "Review and run" : "Run"}</Button>{!canRun && <Hint>Only the account owner can run a tool that may change data.</Hint>}</div>
        {ask && <div role="alert" className={cn("grid gap-3 rounded-lg border p-4", ask.destructive ? "border-danger/30 bg-danger/6" : "bg-muted/50")}><strong className="font-medium">{ask.summary}</strong>{ask.details?.length > 0 && <Stats items={ask.details.map((d) => [d.label, String(d.value)])} />}<Hint>This runs on the real server and may change data.</Hint><Button className="justify-self-start" variant={ask.destructive ? "destructive" : "default"} onClick={() => run(ask.confirmHash)}>Confirm and run</Button></div>}
        {out?.errors && <Alert tone="danger">{out.errors.map((e, i) => <div key={i}>{e}</div>)}</Alert>}
        {r && <div className="grid grid-cols-1 gap-3"><Alert tone={r.ok ? "success" : "danger"}>{r.ok ? "Done" : `${r.error?.type}: ${r.error?.message}`} · {r.durationMs} ms</Alert>
          {r.raw != null && <><h4 className="font-semibold">Raw result</h4><JsonBlock value={r.raw} /></>}
          {r.modelView && <Disclosure summary="What the copilot's model would see"><div className="mt-2"><JsonBlock value={r.modelView} /></div></Disclosure>}</div>}
      </CardContent>
    </Card>
  );
}
function ToolDetail({ path }) {
  const { data, error } = useLoad(path);
  return data ? <RunTool path={path} t={data} /> : error ? <Alert tone="danger">{error}</Alert> : <Loading />;
}
function TryTool({ picked, setPicked }) {
  const { data: conns, error } = useLoad("/onboarding/mcp");
  if (!conns) return error ? <Alert tone="danger">{error}</Alert> : <Loading />;
  if (!conns.length) return <NoServers />;
  const conn = conns.find((c) => c.id === picked.conn) || conns[0];
  const tools = [...conn.tools].sort((a, b) => a.name.localeCompare(b.name));
  const tool = tools.find((t) => t.id === picked.tool) || tools[0];
  const path = tool && `/onboarding/mcp/${conn.id}/tools/${tool.id}`;
  return (
    <div className="grid grid-cols-1 gap-4">
      <Hint>Runs a tool on the real server with the arguments you give, even if it is turned off for the copilot. Read-only tools run at once; anything that can change data asks you to confirm first. Each run is recorded in the tool-call log.</Hint>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="mc-conn" label="Server"><Select id="mc-conn" value={conn.id} onChange={(e) => setPicked({ conn: e.target.value, tool: "" })}>{conns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</Select></Field>
        <Field id="mc-tool" label="Tool"><Select id="mc-tool" value={tool?.id || ""} disabled={!tool} onChange={(e) => setPicked({ conn: conn.id, tool: e.target.value })}>{tools.map((t) => <option key={t.id} value={t.id}>{t.title || t.name} ({t.riskLevel}{t.enabled ? "" : ", off"})</option>)}{!tool && <option value="">No tools</option>}</Select></Field>
      </div>
      {tool ? <ToolDetail key={path} path={path} /> : <Hint>This server has no tools. Re-sync it from Connection health.</Hint>}
    </div>
  );
}

/* ---- Setup guide ---- */
const ERRORS = [
  ["AUTH_FAILED", "The server rejected the credentials (HTTP 401/403 while connecting).", "Check the key or token, or click Reconnect to sign in again. Make sure the key hasn't expired or been revoked."],
  ["NOT_FOUND", "Nothing answered as an MCP server at that URL (HTTP 404/410).", "Copy the URL again from the vendor's docs. Most servers end in /mcp; older ones in /sse."],
  ["PERMISSION_DENIED", "Connected, but the account isn't allowed to do this (HTTP 403 on a call).", "Give the connected account more access on the vendor's side, or sign in with a different account."],
  ["TIMEOUT", "The server didn't answer in time.", "Try again. If it keeps happening, raise the tool timeout on the connection."],
  ["RATE_LIMITED", "The server is limiting how often it can be called (HTTP 429).", "Wait and try again; the copilot retries read-only calls after the delay the server asks for."],
  ["PROTOCOL_ERROR", "The server didn't speak MCP the way we expected, or its answer was too large.", "Check the transport: try Streamable HTTP first, then SSE (legacy). Check the URL path."],
  ["SERVER_ERROR", "The server had an internal error (HTTP 5xx) or couldn't be reached.", "Usually temporary on the vendor's side. Try again later or check their status page."],
  ["TOOL_ERROR", "The tool ran but reported a problem (missing record, invalid value, …).", "Read the message in the raw result; usually the arguments need a fix."],
  ["INVALID_CONFIG", "We refused the URL or settings before contacting anyone.", "Use a public https URL. Private, local and internal addresses are blocked for safety."],
  ["TOOL_GONE", "The copilot tried a tool the server no longer has.", "The server will be re-synced automatically; you can also click Re-sync now."],
];
const Step = ({ title, children }) => <Card><CardHeader><CardTitle>{title}</CardTitle></CardHeader><CardContent className="grid gap-3 leading-relaxed [&_code]:rounded [&_code]:bg-muted [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-xs">{children}</CardContent></Card>;
const Guide = () => (
  <div className="grid grid-cols-1 gap-4">
    <Step title="1. Find the server URL"><p>Look in your vendor's docs or developer settings for “MCP”, “Model Context Protocol” or “AI integrations”. The URL is usually https and ends in <code>/mcp</code> (newer servers) or <code>/sse</code> (older servers). Use the remote (hosted) URL: commands like <code>npx …</code> are for desktop apps and won't work here.</p></Step>
    <Step title="2. Pick the transport"><p><strong>Streamable HTTP</strong> is the current standard; start with it. Choose <strong>SSE (legacy)</strong> only if the URL ends in <code>/sse</code> or the vendor says so. If Streamable HTTP fails with a protocol error, we try SSE automatically.</p></Step>
    <Step title="3. Choose the sign-in type">
      <ul className="grid list-disc gap-2 pl-5">
        <li><strong>None</strong> — the server is public, or the key is already part of the URL.</li>
        <li><strong>Key in URL</strong> — the vendor gave you a URL that contains a secret. We store the whole URL encrypted.</li>
        <li><strong>Bearer token</strong> — the vendor gave you an API key or personal access token to send as <code>Authorization: Bearer …</code>.</li>
        <li><strong>Custom headers</strong> — the vendor asks for a specific header such as <code>X-API-Key</code>.</li>
        <li><strong>OAuth</strong> — you sign in with the vendor in a pop-up (“Connect with …”). Pick this when the docs mention OAuth or there is no key to copy. A client ID is only needed if the vendor asks you to register an app.</li>
        <li><strong>Client credentials</strong> — machine-to-machine OAuth with a client ID and secret from the vendor's developer console.</li>
      </ul>
      <Hint>Connect with an account that has only the access the copilot needs. Each end user's actions are still checked against their own role in AI Actions.</Hint></Step>
    <Step title="4. Test, review, turn on"><p>Testing connects, lists the server's tools, resources and prompts, and checks their text for hidden instructions. Read-only tools start on; tools that change data start off until you turn them on in AI Actions. Flagged tools stay off until you review them.</p></Step>
    <Card><CardHeader><CardTitle>What each error means</CardTitle></CardHeader><CardContent><Table className="min-w-160"><TableHeader><TableRow><TableHead>Error</TableHead><TableHead>Meaning</TableHead><TableHead>What to do</TableHead></TableRow></TableHeader>
      <TableBody>{ERRORS.map(([k, meaning, fix]) => <TableRow key={k}><TableCell><code className="font-mono text-xs">{k}</code></TableCell><TableCell>{meaning}</TableCell><TableCell>{fix}</TableCell></TableRow>)}</TableBody></Table></CardContent></Card>
  </div>
);

const NoServers = () => <Card className="items-center p-10 text-center text-muted-foreground"><p>No MCP servers yet. Add one in <Link className={link} to="/setup">Setup → Connect MCP server</Link>, or read the <Link className={link} to="/mcp-servers/guide">setup guide</Link>.</p></Card>;
function Health({ onTry }) {
  const { data, error, reload } = useLoad("/onboarding/mcp/health");
  if (!data) return error ? <Alert tone="danger">{error}</Alert> : <Loading />;
  if (!data.length) return <NoServers />;
  return <div className="grid grid-cols-1 gap-4">{error && <Alert tone="danger">{error}</Alert>}{data.map((c) => <Connection key={c.id} c={c} reload={reload} onTry={onTry} />)}</div>;
}

export function McpServersPage() {
  const sub = useParams()["*"], tab = TABS.some(([k]) => k === sub) ? sub : "health";
  const [picked, setPicked] = useKept("mcp.picked", { conn: "", tool: "" });
  return (
    <>
      <PageHeader title="MCP servers">See how each connected MCP server is doing, try its tools by hand, and get help setting one up. Add or edit servers in Setup → Connect MCP server.</PageHeader>
      <nav aria-label="MCP servers" className="mb-6 flex gap-5 overflow-x-auto border-b">{TABS.map(([k, label]) => <NavLink key={k} to={`/mcp-servers/${k}`} aria-current={k === tab ? "page" : undefined} className={cn("border-b-2 border-transparent pt-1 pb-2.5 font-medium whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground", k === tab && "border-primary text-foreground")}>{label}</NavLink>)}</nav>
      {tab === "guide" ? <Guide /> : tab === "try" ? <TryTool picked={picked} setPicked={setPicked} /> : <Health onTry={(conn) => setPicked({ conn, tool: "" })} />}
    </>
  );
}
