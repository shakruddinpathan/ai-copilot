// Add or edit an MCP server. The URL and every secret are write-only: an empty field keeps what is saved.
import { useState } from "react";
import { toast } from "sonner";
import { Field } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { api } from "@/lib/api";
import { MCP_AUTH, MCP_STYLES, MCP_TRANSPORTS } from "@/lib/mcp";

const PROTOCOLS = [["auto", "Auto"], ["legacy", "Legacy 2025"], ["modern", "Modern 2026-07-28"]];
const KEEP = "saved, leave empty to keep";
const options = (list) => list.map(([v, l]) => <option key={v} value={v}>{l}</option>);

export function McpForm({ c, onSaved, onCancel }) {
  const styleNow = c?.classification?.source === "admin" ? c.classification.style : "auto";
  const [authType, setAuthType] = useState(c?.authType || "none");
  const [headers, setHeaders] = useState(() => { const list = c?.authType === "custom_headers" ? (c.auth.headers || []).map((h) => ({ name: h.name, value: "", saved: true })) : []; return list.length ? list : [{ name: "", value: "" }]; });
  const [state, set] = useState({ busy: false, error: "" });
  const same = c?.authType === authType, auth = MCP_AUTH[authType];
  const setHeader = (i, patch) => setHeaders(headers.map((h, n) => (n === i ? { ...h, ...patch } : h)));
  const save = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget));
    const body = { name: f.name, transport: f.transport, protocolMode: f.protocol, authType, auth: Object.fromEntries(auth.fields.map(([k]) => [k, f[`auth.${k}`]])), toolTimeoutMs: Math.round(Number(f.timeout) * 1000) };
    if (authType === "custom_headers") body.auth.headers = headers.map(({ name, value }) => ({ name, value }));
    // Only a newly typed URL is sent: empty or the mask ("host/****") keeps the saved one
    const url = f.url.trim();
    if (url && !/\*{4}|leave empty to keep/i.test(url)) body.serverUrl = url;
    const newStyle = c && f.style !== styleNow;
    if (newStyle) body.style = f.style;
    set({ busy: true, error: "" });
    try {
      const r = c ? await api("PATCH", `/onboarding/mcp/${c.id}`, body) : await api("POST", "/onboarding/mcp", body);
      // A new server style takes effect at the next sync: run it now when the server is connected
      if (newStyle && c.status === "connected") await api("POST", `/onboarding/mcp/${c.id}/discover`, {}).catch((err) => toast.error(err.message));
      await onSaved(r);
    } catch (err) { set({ busy: false, error: err.message }); }
  };
  return (
    <form noValidate onSubmit={save} aria-label={c ? `Edit ${c.name}` : "Add MCP server"} className="grid grid-cols-1 gap-5 rounded-lg border bg-muted/30 p-4">
      <h4 className="font-semibold">{c ? `Edit ${c.name}` : "Add MCP server"}</h4>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field id="mcp-name" label="Name"><Input id="mcp-name" name="name" autoFocus maxLength={80} placeholder="e.g. Billing tools" autoComplete="off" defaultValue={c?.name} /></Field>
        <Field id="mcp-transport" label="Transport"><Select id="mcp-transport" name="transport" defaultValue={c?.transport || "streamable_http"}>{options(MCP_TRANSPORTS)}</Select></Field>
      </div>
      <Field id="mcp-url" label="Server URL" hint="Treated as a secret: some vendors put the API key in the URL. Must be https."><Input id="mcp-url" name="url" type="url" autoComplete="off" spellCheck={false} placeholder={c ? `${c.serverUrl} ${KEEP}` : "https://mcp.example.com/mcp"} /></Field>
      <Field id="mcp-auth" label="Authentication" hint={auth.hint}><Select id="mcp-auth" value={authType} onChange={(e) => setAuthType(e.target.value)}>{options(Object.entries(MCP_AUTH).map(([v, d]) => [v, d.label]))}</Select></Field>
      {auth.fields.length > 0 && <div key={authType} className="grid gap-5 sm:grid-cols-2">{auth.fields.map(([k, label, placeholder = "", secret]) => (
        <Field key={k} id={`mcp-${k}`} label={label}>{secret ? <Input id={`mcp-${k}`} name={`auth.${k}`} type="password" autoComplete="new-password" placeholder={same && c.auth?.saved?.includes(k) ? KEEP : placeholder} /> : <Input id={`mcp-${k}`} name={`auth.${k}`} autoComplete="off" placeholder={placeholder} defaultValue={same ? c.auth?.[k] : ""} />}</Field>))}</div>}
      {authType === "custom_headers" && <div className="grid gap-3">{headers.map((h, i) => <div key={i} className="grid gap-3 sm:grid-cols-2">
        <Field id={`mcp-hn-${i}`} label={`Header ${i + 1} name`}><Input id={`mcp-hn-${i}`} maxLength={100} autoComplete="off" placeholder="X-API-Key" value={h.name} onChange={(e) => setHeader(i, { name: e.target.value })} /></Field>
        <Field id={`mcp-hv-${i}`} label={`Header ${i + 1} value`}><Input id={`mcp-hv-${i}`} type="password" autoComplete="new-password" placeholder={h.saved ? KEEP : ""} value={h.value} onChange={(e) => setHeader(i, { value: e.target.value })} /></Field></div>)}
        <Button variant="outline" size="sm" className="justify-self-start" onClick={() => setHeaders([...headers, { name: "", value: "" }])}>Add header</Button></div>}
      <div className="grid gap-5 sm:grid-cols-2">
        <Field id="mcp-timeout" label="Tool call timeout (seconds)" hint="How long to wait for one tool call before giving up. Listing tools always waits up to 15 s."><Input id="mcp-timeout" name="timeout" type="number" min={1} max={120} step={1} defaultValue={Math.round((c?.toolTimeoutMs || 25000) / 1000)} /></Field>
        <Field id="mcp-protocol" label="Protocol mode" hint={`Auto tries the 2026 handshake, then the 2025 one, and remembers what worked${c?.protocolEra ? ` (now: ${c.protocolEra === "modern" ? "2026" : "2025"})` : ""}.`}><Select id="mcp-protocol" name="protocol" defaultValue={c?.protocolMode || "auto"}>{options(PROTOCOLS)}</Select></Field>
      </div>
      {c && <Field id="mcp-style" label="Server style" hint={`Auto decides from the server's tools${c.classification?.source !== "admin" && c.style ? ` (now: ${c.style})` : ""}. Discovery and hybrid servers are crawled for their real tools; their meta-tools are never offered for approval.`}><Select id="mcp-style" name="style" defaultValue={styleNow}>{options([["auto", "Auto (detect from the tools)"], ...MCP_STYLES])}</Select></Field>}
      {state.error && <Alert tone="danger">{state.error}</Alert>}
      <div className="flex justify-end gap-2"><Button variant="outline" disabled={state.busy} onClick={onCancel}>Cancel</Button><Button type="submit" disabled={state.busy}>{state.busy ? "Saving…" : c ? "Save" : "Add server"}</Button></div>
    </form>
  );
}
