// "Widget identity": the widget secret, how to sign and pass user tokens, and a token checker. Used by the Widget page.
import { useState } from "react";
import { toast } from "sonner";
import { CodeBlock } from "@/components/code-block";
import { confirm } from "@/components/confirm";
import { Disclosure, Field, Hint } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { when } from "@/lib/format";
import { useLoad, useOwner } from "@/lib/hooks";

const nodeSample = (companyId) => `// Node.js (npm install jsonwebtoken)
const jwt = require("jsonwebtoken");
const userToken = jwt.sign(
  { user_id: String(user.id), email: user.email, name: user.name, role: user.role, company_id: "${companyId}" },
  process.env.COPILOT_WIDGET_SECRET,
  { algorithm: "HS256", expiresIn: "1h" }
);`;
const phpSample = (companyId) => `<?php // PHP (composer require firebase/php-jwt)
use Firebase\\JWT\\JWT;
$userToken = JWT::encode([
  "user_id" => (string) $user->id, "email" => $user->email, "name" => $user->name, "role" => $user->role,
  "company_id" => "${companyId}", "iat" => time(), "exp" => time() + 3600,
], getenv("COPILOT_WIDGET_SECRET"), "HS256");`;
const PASS_SAMPLE = `<script>
  window.CopilotSettings = { userToken: "<token from your server>" };
</script>
<!-- then the install snippet -->

// Single-page apps, after login / logout:
copilot.setUserToken(newToken);
copilot.setUserToken(null);`;

function Verify() {
  const [token, setToken] = useState("");
  const [r, setResult] = useState(null);
  const check = async () => { try { setResult(await api("POST", "/widget/identity/verify", { token: token.trim() })); } catch (e) { setResult(null); toast.error(e.message); } };
  const perms = r?.valid ? r.user.permissions : [];
  return (
    <div className="mt-3 grid gap-3">
      <Field id="wg-token" label="Paste a token your server made"><Textarea id="wg-token" rows={3} spellCheck={false} className="font-mono" placeholder="eyJhbGciOiJIUzI1NiIs…" value={token} onChange={(e) => { setToken(e.target.value); setResult(null); }} /></Field>
      <Button variant="outline" size="sm" className="justify-self-start" disabled={!token.trim()} onClick={check}>Verify</Button>
      {r && (r.valid
        ? <Alert tone="success">Valid. User <strong>{r.user.name}</strong> ({r.user.id}), role {r.user.role || "none"}, {perms.length} permissions{perms.length ? `: ${perms.slice(0, 8).join(", ")}${perms.length > 8 ? "…" : ""}` : " (no actions)"}. Expires {when(r.expiresAt)}.</Alert>
        : <Alert tone="danger">Rejected: {r.error}</Alert>)}
    </div>
  );
}

export function WidgetIdentity() {
  const owner = useOwner();
  const { data: id, error, reload, setData } = useLoad("/widget/identity");
  const [secret, setSecret] = useState(""); // the full secret, only right after it was made
  const [busy, setBusy] = useState(false);
  const makeSecret = async (rotate) => {
    if (rotate && !await confirm("Tokens signed with the old secret stop working immediately.", { title: "Rotate the widget secret?", confirmLabel: "Rotate" })) return;
    setBusy(true);
    try { const r = await api("POST", "/widget/identity/secret", { rotate }); setSecret(r.secret); await reload(); } catch (e) { toast.error(e.message); }
    setBusy(false);
  };
  const save = async (patch) => {
    const next = { ...id, ...patch };
    setBusy(true);
    try { await api("PATCH", "/settings", { identityEnforced: next.enforced, identityDefaultRole: next.defaultRole || "" }); setData(next); toast.success("Saved."); } catch (e) { toast.error(e.message); }
    setBusy(false);
  };
  return (
    <Card>
      <CardHeader><CardTitle>Widget identity</CardTitle><CardDescription>Tell the copilot who is signed in on your site, so it acts for them with their role's permissions. Your server signs a short token with your widget secret, so nobody can pretend to be someone else. Visitors without a token only get answers from your knowledge base and the lookups you opened to anonymous visitors in AI Actions.</CardDescription></CardHeader>
      <CardContent className="grid grid-cols-1 gap-5">
        {error && <Alert tone="danger">{error}</Alert>}
        {id && <>
          <div className="grid gap-2"><Label asChild><span>Widget secret</span></Label>
            <div className="flex items-center gap-2"><code className="flex min-h-9 min-w-0 flex-1 items-center rounded-md bg-muted px-3 py-1.5 font-mono text-[13px] break-all">{secret || (id.configured ? id.masked : "Not created yet")}</code>
              {owner && <Button variant="outline" disabled={busy} onClick={() => makeSecret(id.configured)}>{id.configured ? "Rotate" : "Create secret"}</Button>}</div>
            {secret && <Alert tone="success">Copy this secret now: it won't be shown again.</Alert>}
            <Hint>The full secret is shown once, when you create or rotate it. Keep it on your server only; never put it in browser code.{!owner && " Only the account owner can create or rotate it."}</Hint></div>
          <Label className="items-start leading-snug font-normal"><Checkbox className="mt-px" checked={!!id.enforced} disabled={!id.configured || busy} onCheckedChange={(v) => save({ enforced: v === true })} />Require a signed token for actions (ignore sign-in cookies or tokens sent from the browser)</Label>
          <Field id="wg-role" label="Role for signed users without a role" hint={id.roles.length ? `The token's “role” maps to your role map (Setup → Users and roles): ${id.roles.join(", ")}.` : "Map roles to permissions in Setup → Users and roles so signed users can take actions."}>
            <Select id="wg-role" value={id.defaultRole || ""} disabled={busy} onChange={(e) => save({ defaultRole: e.target.value })}><option value="">None (no actions)</option>{id.roles.map((r) => <option key={r}>{r}</option>)}</Select></Field>
          <Disclosure open summary="1. Sign the token on your server (HS256, expires within 24 hours)"><div className="mt-3 grid grid-cols-1 gap-3"><CodeBlock label="Node.js" code={nodeSample(id.companyId)} /><CodeBlock label="PHP" code={phpSample(id.companyId)} />
            <Hint><code className="font-mono">company_id</code> is optional; if present it must be <code className="font-mono break-all">{id.companyId}</code>. Tokens valid for more than 24 hours are rejected.</Hint></div></Disclosure>
          <Disclosure summary="2. Pass it to the widget"><div className="mt-3"><CodeBlock label="HTML" code={PASS_SAMPLE} /></div></Disclosure>
          <Disclosure summary="3. Verify my token"><Verify /></Disclosure>
        </>}
      </CardContent>
    </Card>
  );
}
