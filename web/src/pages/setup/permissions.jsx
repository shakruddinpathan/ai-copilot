// Wizard step "Users and roles": how signed-in users are recognised (signed token, or the API's /me) and what each role may do.
import { useState } from "react";
import { X } from "lucide-react";
import { Field, Hint } from "@/components/page";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioCards } from "@/components/ui/radio-cards";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { WidgetIdentity } from "@/components/widget-identity";
import { api } from "@/lib/api";
import { Code } from "./api-steps";
import { RunButton, StepFrame, useWizard } from "./wizard";

const MODES = [{ value: "token", label: "Signed token from your server (recommended)" }, { value: "roles", label: "My /me endpoint + roles mapped here" }, { value: "api", label: "My /me endpoint returns permissions" }];
const actionsOf = (entities) => Object.entries(entities).flatMap(([k, e]) => Object.entries(e.actions).map(([n, a]) => [`${k}:${n}`, a]));

// First visit: the roles found in the API's spec, else an admin (everything) and a viewer (reads)
export function defaultRoles(w) {
  const all = actionsOf(w.effective.entities).map(([p]) => p), found = Object.entries(w.manifest.auth?.roles || {});
  if (!found.length) return { admin: all, viewer: all.filter((p) => /:(list|read)$/.test(p)) };
  const needs = Object.fromEntries(actionsOf(w.manifest.entities).map(([p, a]) => [p, a.permission]));
  return Object.fromEntries(found.map(([role, perms]) => [role, all.filter((p) => perms.includes("*") || !needs[p] || perms.includes(needs[p]))]));
}

function RoleMatrix({ rows, roles, setRoles }) {
  const [name, setName] = useState("");
  const names = Object.keys(roles);
  const add = () => { const n = name.trim(); if (n && !Object.hasOwn(roles, n)) setRoles({ ...roles, [n]: [] }); setName(""); };
  const set = (role, perm, on) => setRoles({ ...roles, [role]: on ? [...roles[role], perm] : roles[role].filter((p) => p !== perm) });
  return <>
    {names.length ? <Table><TableHeader><TableRow><TableHead>Action</TableHead>{names.map((r) => <TableHead key={r}><span className="flex items-center gap-1 whitespace-nowrap">{r}<Button variant="ghost" className="size-6 p-0" aria-label={`Remove role ${r}`} onClick={() => setRoles(Object.fromEntries(Object.entries(roles).filter(([k]) => k !== r)))}><X /></Button></span></TableHead>)}</TableRow></TableHeader>
      <TableBody>{rows.map((p) => <TableRow key={p}><TableCell><Code>{p}</Code></TableCell>{names.map((r) => <TableCell key={r}><Checkbox aria-label={`${r} may ${p}`} checked={roles[r].includes(p)} onCheckedChange={(v) => set(r, p, v === true)} /></TableCell>)}</TableRow>)}</TableBody></Table>
      : <Hint>No roles yet. Add one below.</Hint>}
    <div className="flex gap-2"><Input className="max-w-70" aria-label="New role name" placeholder="New role name, e.g. support" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} /><Button variant="outline" onClick={add}>Add role</Button></div>
  </>;
}

export function PermissionsStep() {
  const { w, reload } = useWizard(), p = w.permissions || {};
  const [mode, setMode] = useState(p.mode || "token");
  const [roles, setRoles] = useState(() => p.roles || defaultRoles(w));
  const [f, setF] = useState({ meEndpoint: p.meEndpoint || w.manifest.auth?.meEndpoint || "", roleField: p.roleField || "role", permissionsField: p.permissionsField || "permissions" });
  const [who, setWho] = useState("");
  const input = (id, k, placeholder) => <Input id={id} placeholder={placeholder} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />;
  const save = async () => {
    await api("PUT", "/onboarding/permissions", { mode, ...f, roles });
    return mode === "token" && !(await reload()).identity?.secret ? "Saved. Go back and create the widget secret so your server can sign user tokens." : "Saved. Try it out in the playground.";
  };
  const check = async () => {
    setWho("");
    const { user: u } = await api("POST", "/onboarding/permissions/check", {});
    setWho(u.authenticated ? `Signed in as ${u.name}${u.role ? ` (role: ${u.role})` : ""} with ${u.permissions.includes("*") ? "full access" : `${u.permissions.length} permissions`}.` : "Your API didn't recognise the saved credentials at that endpoint.");
  };
  return (
    <StepFrame form next="Save and continue" onSave={save}>
      <div className="grid gap-2"><Label asChild><span>How does the copilot know who is signed in?</span></Label><RadioCards label="How users are identified" className="grid" options={MODES} value={mode} onChange={setMode} /></div>
      {mode === "token" ? <WidgetIdentity /> : <Field id="su-me" label="Current-user endpoint" hint="The widget forwards your signed-in user's own credentials. We call this endpoint to find out who they are.">{input("su-me", "meEndpoint", "/me")}</Field>}
      {mode === "roles" && <Field id="su-rolefield" label="Role field in the current-user response" hint={<>Dot paths work, e.g. <Code>user.role</Code>.</>}>{input("su-rolefield", "roleField")}</Field>}
      {mode !== "api" && <><Hint>{w.sources?.api ? "Roles: what each role may do with your API. With a signed token, its “role” picks the column." : "Role names your token may carry. Limit MCP actions to roles on the AI Actions page."}</Hint><RoleMatrix rows={actionsOf(w.effective.entities).map(([k]) => k)} roles={roles} setRoles={setRoles} /></>}
      {mode === "api" && <><Field id="su-perms" label="Permissions field in the current-user response" hint={<>A list of permission strings, e.g. <Code>["invoices:read"]</Code>. Dot paths work.</>}>{input("su-perms", "permissionsField")}</Field>
        <Table><TableHeader><TableRow><TableHead>Action</TableHead><TableHead>Permission your API must grant</TableHead></TableRow></TableHeader>
          <TableBody>{actionsOf(w.manifest.entities).map(([k, a]) => <TableRow key={k}><TableCell><Code>{k}</Code></TableCell><TableCell>{a.permission ? <Code>{a.permission}</Code> : <Hint>None: any signed-in user</Hint>}</TableCell></TableRow>)}</TableBody></Table></>}
      {mode !== "token" && <div className="flex flex-wrap items-center gap-3"><RunButton id="check" variant="outline" size="sm" onRun={check}>Check current user (saved settings)</RunButton><Hint role="status">{who}</Hint></div>}
    </StepFrame>
  );
}
