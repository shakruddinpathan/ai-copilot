// Wizard steps about the company and its API: basics, connection, discovery, read-only tests, review.
import { useState } from "react";
import { useOutletContext } from "react-router";
import { confirm } from "@/components/confirm";
import { Disclosure, Field, Hint } from "@/components/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { when } from "@/lib/format";
import { cn } from "@/lib/utils";
import { RunButton, StepFrame, useWizard } from "./wizard";

export const Code = ({ children }) => <code className="font-mono text-xs break-all">{children}</code>;
export const Empty = ({ children }) => <div className="rounded-lg border border-dashed p-8 text-center text-muted-foreground">{children}</div>;
const values = (form) => Object.fromEntries(new FormData(form));

export function CompanyStep() {
  const { w: { company: c } } = useWizard(), { tenant } = useOutletContext();
  return (
    <StepFrame form next="Save and continue" onSave={async (form) => { await api("PATCH", "/onboarding/company", values(form)); return "Company details saved."; }}>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field id="su-company" label="Company name"><Input id="su-company" name="companyName" maxLength={120} autoComplete="organization" defaultValue={c.companyName || tenant?.name} /></Field>
        <Field id="su-product" label="Product name"><Input id="su-product" name="productName" maxLength={120} defaultValue={c.productName} /></Field>
      </div>
      <Field id="su-site" label="Website URL"><Input id="su-site" name="websiteUrl" type="url" placeholder="https://example.com" autoComplete="url" defaultValue={c.websiteUrl} /></Field>
      <Field id="su-about" label="Short description"><Textarea id="su-about" name="description" rows={3} maxLength={500} placeholder="What your product does, in a sentence or two." defaultValue={c.description} /></Field>
    </StepFrame>
  );
}

// API sign-in types → fields [key, label, placeholder, secret]
const CREDENTIALS = {
  none: [], apiKey: [["headerName", "Header name", "X-API-Key"], ["apiKey", "API key", "", true]], bearer: [["token", "Bearer token", "", true]],
  oauth: [["tokenUrl", "Token URL", "https://auth.example.com/oauth/token"], ["clientId", "Client ID"], ["clientSecret", "Client secret", "", true], ["scope", "Scope (optional)"], ["accessToken", "…or paste an access token", "", true]],
  basic: [["username", "Username"], ["password", "Password", "", true]],
};
const AUTH_TYPES = [["none", "None"], ["apiKey", "API key"], ["bearer", "Bearer token"], ["oauth", "OAuth 2.0 (client credentials)"], ["basic", "Basic auth"]];
const ENDPOINTS_EXAMPLE = `GET    /api/orders                 List orders
GET    /api/orders/:id             Get one order
POST   /api/orders {customerId*, total:number, status: pending|paid}   Create an order
PATCH  /api/orders/:id {status: pending|paid|refunded}
POST   /api/orders/:id/refund      Refund an order`;

export function ConnectStep() {
  const { w: { connection: c } } = useWizard();
  const [authType, setAuthType] = useState(c.authType);
  const [removeSpecFile, setRemove] = useState(false);
  const saved = c.authType === authType ? c.credentials : {}; // secrets come back masked, and are only shown as "saved"
  const save = async (form) => {
    const { specFile, ...f } = values(form);
    // No API: the company connects an MCP server in the next step instead
    if (!f.baseUrl.trim() && !c.baseUrl) return "No API for now. Connect your MCP server next.";
    const body = { baseUrl: f.baseUrl, specUrl: f.specUrl, endpointsText: f.endpointsText, authType, credentials: Object.fromEntries(CREDENTIALS[authType].map(([k]) => [k, f[`cred.${k}`]])), removeSpecFile };
    if (specFile?.name) {
      if (specFile.size > 1.8e6) throw new Error("Spec file is too large (about 1.8 MB max)");
      Object.assign(body, { specText: await specFile.text(), specName: specFile.name });
    }
    await api("PATCH", "/onboarding/connection", body);
    return "Connection saved. Next, discover what your API can do.";
  };
  return (
    <StepFrame form next="Save and continue" onSave={save}>
      <Hint>Connect your REST API here, or leave the base URL empty and connect an MCP server in the next step. You need at least one; both are fine.</Hint>
      <Field id="su-base" label="API base URL" hint="Endpoint paths from your spec are called relative to this URL."><Input id="su-base" name="baseUrl" type="url" placeholder="https://api.example.com" defaultValue={c.baseUrl} /></Field>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field id="su-spec" label="OpenAPI / Swagger URL (optional)"><Input id="su-spec" name="specUrl" placeholder="/openapi.json or a full URL" defaultValue={c.specUrl} /></Field>
        <Field id="su-file" label="…or upload the spec or a Postman collection (optional)"><Input id="su-file" name="specFile" type="file" accept=".json,.yaml,.yml,application/json" className="py-1.5 file:mr-3 file:text-sm file:font-medium" />
          {c.hasSpecFile && !removeSpecFile && <Hint>Using {c.specName}. <Button variant="link" size="inline" onClick={() => setRemove(true)}>Remove</Button></Hint>}</Field>
      </div>
      <Hint>Leave both empty and we'll look for the spec at common paths such as /openapi.json and /swagger.json.</Hint>
      <Disclosure open={!!c.endpointsText} summary="No spec? List your main endpoints instead"><div className="mt-3 grid gap-2">
        <Textarea name="endpointsText" aria-label="Your main endpoints" rows={7} spellCheck={false} className="font-mono" placeholder={ENDPOINTS_EXAMPLE} defaultValue={c.endpointsText} />
        <Hint>One per line: method, path, optional fields in <Code>{"{ }"}</Code>, then a short description. <Code>*</Code> = required, <Code>status: a|b</Code> = allowed values. Used only when no spec is found.</Hint></div></Disclosure>
      <Field id="su-auth" label="Authentication" hint="Use a read-only service account if you can. These credentials are used for discovery, tests and the playground. Your live users always use their own credentials.">
        <Select id="su-auth" value={authType} onChange={(e) => setAuthType(e.target.value)}>{AUTH_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
      {CREDENTIALS[authType].length > 0 && <div key={authType} className="grid gap-5 sm:grid-cols-2">{CREDENTIALS[authType].map(([k, label, placeholder, secret]) => (
        <Field key={k} id={`su-${k}`} label={label}>{secret ? <Input id={`su-${k}`} name={`cred.${k}`} type="password" autoComplete="new-password" placeholder={saved[k] ? `${saved[k]} saved, leave empty to keep` : ""} /> : <Input id={`su-${k}`} name={`cred.${k}`} autoComplete="off" placeholder={placeholder} defaultValue={saved[k]} />}</Field>))}</div>}
    </StepFrame>
  );
}

export function DiscoverStep() {
  const { w, reload, say } = useWizard(), d = w.discovery;
  const discover = async () => { const { discovery } = await api("POST", "/onboarding/discover", {}); await reload(); say("success", `Found ${discovery.entities} entities and ${discovery.actions} actions.`); };
  return (
    <StepFrame onSave={() => { if (!w.steps.discover) throw new Error("Run discovery first."); }}>
      {!w.connection.baseUrl ? w.sources?.mcp ? <p>No API connected: the copilot uses your MCP server's tools. Nothing to discover here.</p> : <Empty>Connect your API (or an MCP server) first.</Empty> : <>
        <RunButton id="discover" onRun={discover} variant={d ? "outline" : "default"} className="justify-self-start">{d ? "Run discovery again" : "Run discovery"}</RunButton>
        {d && <><Hint>Last run {when(d.at)} from {d.source}: <strong>{d.entities}</strong> entities, <strong>{d.actions}</strong> actions. Auth scheme: {d.scheme}{d.meEndpoint && <>. Current-user endpoint: <Code>{d.meEndpoint}</Code></>}.</Hint>
          <Table className="min-w-120"><TableHeader><TableRow><TableHead>Entity</TableHead><TableHead>Actions</TableHead></TableRow></TableHeader>
            <TableBody>{Object.entries(w.manifest.entities).map(([k, e]) => <TableRow key={k}><TableCell className="align-top font-medium">{k}</TableCell><TableCell>{Object.entries(e.actions).map(([n, a]) => <div key={n}>{n} <Code>{a.method} {a.path}</Code></div>)}</TableCell></TableRow>)}</TableBody></Table></>}
      </>}
    </StepFrame>
  );
}

const RESULT_TONE = { passed: "success", failed: "danger" };
export function TestStep() {
  const { w: { tests: t }, reload, say } = useWizard();
  const test = async () => { const r = await api("POST", "/onboarding/test", {}); await reload(); if (!r.failed) say("success", `All ${r.passed} checks passed.`); };
  const save = async () => {
    if (!t) throw new Error("Run the connection tests first.");
    if (t.failed && !await confirm(`${t.failed} checks failed. The copilot may not work for those entities.`, { title: "Continue anyway?", confirmLabel: "Continue", danger: false })) throw new Error("Fix the failed checks, then run the tests again.");
  };
  return (
    <StepFrame onSave={save}>
      <RunButton id="test" onRun={test} variant={t ? "outline" : "default"} className="justify-self-start">{t ? "Run tests again" : "Run connection tests"}</RunButton>
      {t && <><Hint>{t.passed} passed, {t.failed} failed. Last run {when(t.at)}.</Hint>
        <Table className="min-w-150"><TableHeader><TableRow><TableHead>Entity / server</TableHead><TableHead>Check</TableHead><TableHead>Request</TableHead><TableHead>Result</TableHead></TableRow></TableHeader>
          <TableBody>{t.results.map((r, i) => <TableRow key={i}><TableCell>{r.entity}</TableCell><TableCell>{r.action}</TableCell><TableCell>{r.path ? <Code>{r.method} {r.path}</Code> : "—"}</TableCell>
            <TableCell><span className="flex flex-wrap items-center gap-x-1.5"><Badge tone={RESULT_TONE[r.status]}>{r.status}</Badge>{[r.httpStatus && `HTTP ${r.httpStatus}`, r.count != null && `${r.count} records`, r.ms != null && `${r.ms} ms`].filter(Boolean).join(" · ")}</span>{(r.error || r.note) && <Hint>{r.error || r.note}</Hint>}</TableCell></TableRow>)}</TableBody></Table></>}
    </StepFrame>
  );
}

/* ---- Review: the form's field names are JSON lists, e.g. ["action","invoices","create"] ---- */
const key = (...parts) => JSON.stringify(parts);
function Entity({ name, entity, saved = {} }) {
  const [on, setOn] = useState(saved.enabled !== false);
  const fields = Object.entries(entity.fields);
  return (
    <div className="grid grid-cols-1 gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-center gap-3"><Label className="min-w-32 flex-1"><Checkbox name={key("entity", name)} checked={on} onCheckedChange={(v) => setOn(v === true)} />{name}</Label><Input className="w-full sm:w-56" name={key("label", name)} aria-label={`Display name for ${name}`} placeholder="Display name (optional)" maxLength={60} defaultValue={saved.label || ""} /></div>
      <div className={cn("grid gap-2.5 sm:grid-cols-2", !on && "opacity-50")}>{Object.entries(entity.actions).map(([n, a]) => <Label key={n} className="items-start leading-snug font-normal"><Checkbox className="mt-px" name={key("action", name, n)} defaultChecked={saved.actions?.[n] !== false} /><span>{n} <Code>{a.method} {a.path}</Code></span></Label>)}</div>
      <Disclosure className={cn("text-[13px]", !on && "opacity-50")} summary={`Field descriptions (${fields.length} fields)`}><Table className="mt-3 min-w-130"><TableHeader><TableRow><TableHead>Field</TableHead><TableHead>Type</TableHead><TableHead className="w-1/2">Description for the AI</TableHead></TableRow></TableHeader>
        <TableBody>{fields.map(([f, d]) => <TableRow key={f}><TableCell><Code>{f}</Code></TableCell><TableCell>{d.type}{d.enum ? `: ${d.enum.join(", ")}` : ""}</TableCell><TableCell><Input name={key("field", name, f)} aria-label={`Description of ${name}.${f}`} maxLength={300} defaultValue={saved.fields?.[f] || ""} placeholder={d.description || ""} /></TableCell></TableRow>)}</TableBody></Table></Disclosure>
    </div>
  );
}
export function ReviewStep() {
  const { w } = useWizard(), entities = Object.entries(w.manifest.entities);
  const save = async (form) => {
    const f = new FormData(form);
    await api("PUT", "/onboarding/review", { entities: Object.fromEntries(entities.map(([k, e]) => [k, {
      enabled: f.has(key("entity", k)), label: f.get(key("label", k)),
      actions: Object.fromEntries(Object.keys(e.actions).map((n) => [n, f.has(key("action", k, n))])),
      fields: Object.fromEntries(Object.keys(e.fields).map((n) => [n, f.get(key("field", k, n))])),
    }])) });
    return "Review saved.";
  };
  return <StepFrame form next="Save and continue" onSave={save}>{entities.length ? entities.map(([k, e]) => <Entity key={k} name={k} entity={e} saved={w.review.entities?.[k]} />) : <Empty>Run auto-discovery first.</Empty>}</StepFrame>;
}
