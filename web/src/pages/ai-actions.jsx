// AI Actions: every capability (API + MCP) grouped by module. The owner's changes are saved one by one and audited;
// agents see the same list read-only.
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { ChevronDown } from "lucide-react";
import { toast } from "sonner";
import { confirm } from "@/components/confirm";
import { Disclosure, Hint, Loading, PageHeader } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import { when } from "@/lib/format";
import { useKept, useLoad, useOwner } from "@/lib/hooks";

const RISK = { read: ["success", "Read"], write: ["warning", "Write"], destructive: ["danger", "Destructive"], unknown: ["danger", "Unknown"] };
const STATUS = { on: "On", off: "Off", review: "Needs review", flagged: "Flagged", roles: "Limited to roles" };
const NO_FILTER = { q: "", module: "", source: "", risk: "", status: "" };

export function visible(a, f) {
  const q = f.q.trim().toLowerCase();
  if (q && ![a.label, a.module, a.sourceRef, a.description, a.kind].join(" ").toLowerCase().includes(q)) return false;
  if ((f.module && a.module !== f.module) || (f.source && a.source !== f.source) || (f.risk && a.risk !== f.risk)) return false;
  return { on: a.enabled, off: !a.enabled, review: a.reviewState === "new" || a.reviewState === "changed", flagged: a.suspicious, roles: a.allowedRoles.length > 0 }[f.status] ?? true;
}

function Roles({ a, roles, canEdit, save }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState([]);
  const [other, setOther] = useState("");
  const start = (o) => { if (o) { setPicked(a.allowedRoles.filter((r) => roles.includes(r))); setOther(a.allowedRoles.filter((r) => !roles.includes(r)).join(", ")); } setOpen(o); };
  const submit = async (e) => {
    e.preventDefault();
    if (await save({ allowedRoles: [...new Set([...picked, ...other.split(",").map((r) => r.trim()).filter(Boolean)])] })) setOpen(false);
  };
  return (
    <Popover open={open} onOpenChange={start}>
      <PopoverTrigger asChild><Button variant="ghost" size="sm" className="-ml-3 max-w-44 font-normal" aria-label={`Allowed roles: ${a.label}`}><span className="truncate">{a.allowedRoles.length ? a.allowedRoles.join(", ") : "All roles"}</span><ChevronDown className="size-3.5 text-muted-foreground" /></Button></PopoverTrigger>
      <PopoverContent align="start"><form onSubmit={submit}><fieldset disabled={!canEdit} className="grid gap-3">
        {roles.map((r) => <Label key={r} className="font-normal"><Checkbox disabled={!canEdit} checked={picked.includes(r)} onCheckedChange={(on) => setPicked(on ? [...picked, r] : picked.filter((x) => x !== r))} />{r}</Label>)}
        <Input aria-label="Other roles" placeholder={roles.length ? "Other roles, comma separated" : "Roles, comma separated"} value={other} onChange={(e) => setOther(e.target.value)} />
        <Hint>None checked = every signed-in role.</Hint>
        {canEdit && <Button type="submit" size="sm">Save roles</Button>}
      </fieldset></form></PopoverContent>
    </Popover>
  );
}

const ActionRow = memo(function ActionRow({ a, roles, owner, patch }) {
  const [busy, setBusy] = useState(false);
  const [tone, risk] = RISK[a.risk] || ["info", a.risk];
  const save = async (change) => { setBusy(true); const ok = await patch(a.id, change); setBusy(false); return ok; };
  const enable = async (enabled) => {
    if (!enabled || !a.suspicious) return save({ enabled });
    if (await confirm("Its description looked like it contained instructions to the AI. The suspicious text was removed, but the server wrote it. Only turn it on if you trust this server.", { title: "Turn on a flagged tool?", confirmLabel: "Turn on anyway" })) save({ enabled, acknowledgeWarning: true });
  };
  return (
    <TableRow>
      <TableCell className="min-w-64">
        <div className="flex flex-wrap items-center gap-2"><strong className="font-medium">{a.label}</strong><Badge tone={a.source === "mcp" ? "info" : "plain"}>{a.source === "mcp" ? "MCP" : "API"}</Badge>{a.blockedByTraining && <Badge tone="warning">Blocked by Training</Badge>}</div>
        <code className="font-mono text-xs break-all text-muted-foreground">{a.sourceRef}</code>
        {a.description && <Hint>{a.description}</Hint>}
        {a.warning && <Alert tone="danger" className="my-1.5">{a.warning} It stays off until you review it.</Alert>}
        {a.duplicateOf && <Hint>An MCP tool does the same thing and is preferred.</Hint>}
        {a.reviewState === "changed" && <Hint>Changed on the MCP server since you approved it.</Hint>}
        {a.updatedBy && <Hint>Changed by {a.updatedBy} {when(a.updatedAt)}</Hint>}
      </TableCell>
      <TableCell><div className="flex gap-1.5"><Badge tone={tone}>{risk}</Badge>{a.riskConflict && <Badge tone="warning" title="The server says it only reads data, but its name says it changes data">Check</Badge>}</div></TableCell>
      <TableCell className="text-center"><Switch aria-label={`Enabled: ${a.label}`} checked={a.enabled} disabled={!owner || busy} onCheckedChange={enable} /></TableCell>
      <TableCell className="text-center"><Switch aria-label={`Asks first: ${a.label}`} title={a.confirmationLocked ? `${a.suspicious ? "Flagged" : "Destructive and unknown"} actions always ask the user first` : undefined} checked={a.requiresConfirmation} disabled={!owner || busy || a.confirmationLocked} onCheckedChange={(requiresConfirmation) => save({ requiresConfirmation })} /></TableCell>
      <TableCell><Roles a={a} roles={roles} canEdit={owner && !busy} save={save} /></TableCell>
      <TableCell className="text-center">{a.source === "openapi" && a.risk === "read"
        ? <Switch aria-label={`Anonymous visitors: ${a.label}`} title="Visitors who aren't signed in may use this lookup" checked={!!a.allowAnonymous} disabled={!owner || busy} onCheckedChange={(allowAnonymous) => save({ allowAnonymous })} />
        : <span className="text-muted-foreground" title="Only reading actions of your API can be opened to visitors who aren't signed in">—</span>}</TableCell>
    </TableRow>
  );
});

const FIELD = { enabled: "Enabled", requiresConfirmation: "Asks first", allowedRoles: "Allowed roles", allowAnonymous: "Anonymous visitors" };
const show = (v) => (Array.isArray(v) ? (v.length ? v.join(", ") : "all roles") : v ? "on" : "off");
function HistoryTable({ version }) {
  const { data, error, reload } = useLoad("/ai-actions/history");
  useEffect(() => { if (version) reload(); }, [version, reload]);
  if (error) return <Alert tone="danger">{error}</Alert>;
  if (!data) return <Hint>Loading…</Hint>;
  if (!data.length) return <Hint>No changes yet.</Hint>;
  return (
    <Table className="min-w-160">
      <TableHeader><TableRow><TableHead>When</TableHead><TableHead>Who</TableHead><TableHead>Action</TableHead><TableHead>Change</TableHead></TableRow></TableHeader>
      <TableBody>{data.map((r, i) => <TableRow key={i}><TableCell>{when(r.time)}</TableCell><TableCell>{r.actorEmail || "—"}</TableCell><TableCell>{r.label || r.target}{/bulk/.test(r.via) && <span className="text-muted-foreground"> (bulk)</span>}</TableCell>
        <TableCell>{Object.entries(r.changes || {}).map(([k, d]) => <div key={k}>{FIELD[k] || k}: {show(d.from)} → {show(d.to)}</div>)}</TableCell></TableRow>)}</TableBody>
    </Table>
  );
}

export function AiActionsPage() {
  const owner = useOwner();
  const { data, error, setData } = useLoad("/ai-actions");
  const [filter, setFilter] = useKept("ai-actions.filter", NO_FILTER);
  const [version, setVersion] = useState(0); // goes up with each change, so an open history reloads
  const [historyOpen, setHistoryOpen] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  const save = useCallback(async (method, path, body) => {
    try {
      const next = await api(method, path, body);
      setData(next); setVersion((v) => v + 1);
      if (next.changed && !next.changed.length) toast("Nothing to change.");
      return true;
    } catch (e) { toast.error(e.message); return false; }
  }, [setData]);
  const patch = useCallback((id, change) => save("PATCH", "/ai-actions", { ids: [id], ...change }), [save]);
  const bulk = async (op, title, message) => {
    if (!await confirm(message, { title, confirmLabel: "Apply", danger: false })) return;
    setBulkBusy(true); await save("POST", "/ai-actions/bulk", { op }); setBulkBusy(false);
  };

  const applied = useDeferredValue(filter); // typing stays quick with thousands of actions
  const groups = useMemo(() => {
    const by = new Map();
    for (const a of data?.actions || []) if (visible(a, applied)) by.set(a.module, [...(by.get(a.module) || []), a]);
    return [...by].sort(([x], [y]) => (x < y ? -1 : 1));
  }, [data, applied]);
  const pick = (key, label, all, options) => <Select className="w-[calc(50%-4px)] sm:w-40" aria-label={label} value={filter[key]} onChange={(e) => setFilter({ ...filter, [key]: e.target.value })}><option value="">{all}</option>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select>;

  return (
    <>
      <PageHeader title="AI Actions">Everything the copilot can do in your product, from your API and your MCP servers. Turn actions on or off, decide which ones ask the user first, and which of your users' roles may trigger them.</PageHeader>
      {!data ? error ? <Alert tone="danger">{error}</Alert> : <Loading /> : (
        <div className="grid grid-cols-1 gap-4">
          <Hint>New actions follow their risk: read actions start on without confirmation; write actions start off and ask first; destructive and unknown ones start off and always ask first. Every change is recorded in the change history below.</Hint>
          {data.trainingActions && <Hint>Company Training also limits what runs: {data.trainingActions.join(", ")}. Actions outside it are marked “Blocked by Training”.</Hint>}
          {!owner && <Alert>Only the account owner can change actions. You can look at them.</Alert>}
          <div className="flex flex-wrap gap-2">
            <Input type="search" className="w-full sm:min-w-64 sm:flex-1" aria-label="Search actions" placeholder="Search actions, modules or endpoints" value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} />
            {pick("module", "Module", "All modules", data.modules.map((m) => [m, m]))}
            {pick("source", "Source", "API and MCP", [["openapi", "API"], ["mcp", "MCP"]])}
            {pick("risk", "Risk", "Any risk", Object.entries(RISK).map(([k, [, l]]) => [k, l]))}
            {pick("status", "Status", "Any status", Object.entries(STATUS))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Hint className="mr-auto" role="status">Showing {groups.reduce((n, [, list]) => n + list.length, 0)} of {data.actions.length} actions · {data.actions.filter((a) => a.enabled).length} on</Hint>
            {owner && <>
              <Button variant="outline" size="sm" disabled={bulkBusy} onClick={() => bulk("enable-read", "Enable all read actions", "Turns on every read-only action that is off (flagged MCP tools are skipped).")}>Enable all read actions</Button>
              <Button variant="outline" size="sm" disabled={bulkBusy} onClick={() => bulk("disable-destructive", "Disable all destructive actions", "Turns off every destructive action, including those whose risk is unknown.")}>Disable all destructive actions</Button>
            </>}
          </div>
          {!groups.length && <Card><CardContent><Hint>{data.actions.length ? "No actions match these filters." : "No actions yet. Connect your API or an MCP server on the Setup page."}</Hint></CardContent></Card>}
          {groups.map(([module, list]) => (
            <Card key={module}>
              <CardHeader><CardTitle>{module} <span className="text-sm font-normal text-muted-foreground">{list.length}</span></CardTitle></CardHeader>
              <CardContent><Table className="min-w-220 table-fixed">
                <TableHeader><TableRow><TableHead>Action</TableHead><TableHead className="w-32">Risk</TableHead><TableHead className="w-24 text-center">Enabled</TableHead><TableHead className="w-24 text-center">Asks first</TableHead><TableHead className="w-44">Allowed roles</TableHead><TableHead className="w-40 text-center">Anonymous visitors</TableHead></TableRow></TableHeader>
                <TableBody>{list.map((a) => <ActionRow key={a.id} a={a} roles={data.roles} owner={owner} patch={patch} />)}</TableBody>
              </Table></CardContent>
            </Card>))}
          <Card><CardContent><Disclosure summary={<strong className="font-semibold">Change history</strong>} onToggle={(e) => setHistoryOpen(e.currentTarget.open)}><div className="mt-4">{historyOpen && <HistoryTable version={version} />}</div></Disclosure></CardContent></Card>
        </div>
      )}
    </>
  );
}
