// Wizard step "Go live": what is done, what is still off, the allowed domains, and the snippet with the site key (shown once).
import { useState } from "react";
import { Link } from "react-router";
import { Circle, CircleCheck } from "lucide-react";
import { CodeBlock } from "@/components/code-block";
import { confirm } from "@/components/confirm";
import { Field, Hint } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { plural, setupTook, when } from "@/lib/format";
import { useKept, useLoad } from "@/lib/hooks";
import { cn } from "@/lib/utils";
import { changesOff } from "./actions";
import { Code } from "./api-steps";
import { RunButton, StepFrame, useWizard } from "./wizard";

function ChangesOff() {
  const { data } = useLoad("/ai-actions");
  const off = changesOff(data?.actions), on = (data?.actions || []).filter((a) => a.risk !== "read" && a.enabled).length;
  return off.length > 0 && <Hint role="status"><strong>{on ? `${plural(on, "change")} on; still off:` : "Read-only for now. Changes still off:"}</strong> {off.slice(0, 8).map((a) => a.label).join(", ")}{off.length > 8 && ` and ${off.length - 8} more`}. Turn them on in “Approve actions” or under AI Actions.</Hint>;
}

export function LiveStep() {
  const { w, reload, say } = useWizard(), { steps: s, live } = w, training = w.training || { ready: true, items: [] };
  const [snippet, setSnippet] = useKept("setup.snippet", ""); // the key in it can't be shown again: kept while the panel is open
  const [domains, setDomains] = useState((w.allowedDomains || []).join(", "));
  const connected = s.connect && s.discover;
  const checks = [["company", "Company basics"], ["connect", w.sources?.api || !w.sources?.mcp ? "API connected" : "MCP server connected"], ["discover", "Capabilities discovered"], ["test", "Connection tests passing"], ["review", "Entities reviewed"], ["actions", "Actions approved"], ["permissions", "Users and roles set"], ["playground", "Tried in the playground"]].map(([k, label]) => ({ label, done: s[k] }));
  const list = [...checks, ...training.items.filter((i) => i.required).map((i) => ({ label: `Training: ${i.label}`, done: i.done }))];
  const goLive = async () => {
    if (live && !await confirm("The current site key stops working right away. Update your website after this.", { title: "Generate a new snippet?", confirmLabel: "Generate" })) return;
    const r = await api("POST", "/onboarding/go-live", { allowedDomains: domains });
    setSnippet(r.snippet); // first: whatever fails after this, the key is not lost
    say("success", [`Your copilot is live${r.setupMinutes != null ? `. Setup took ${setupTook(r.setupMinutes)}` : ""}. Add the snippet to your site.`, ...(r.warnings || [])].join(" "));
    await reload();
  };
  return (
    <StepFrame>
      <ul className="grid gap-2.5 sm:grid-cols-2">{list.map(({ label, done }) => { const Icon = done ? CircleCheck : Circle; return <li key={label} className={cn("flex items-center gap-2.5", !done && "text-muted-foreground")}><Icon className={cn("size-4.5 shrink-0", done ? "text-chart-4" : "text-border")} aria-hidden="true" />{label}<span className="sr-only">{done ? "(done)" : "(not done)"}</span></li>; })}</ul>
      <ChangesOff />
      {!w.identity?.secret && (!w.permissions || w.permissions.mode === "token") && <Alert tone="info"><strong>No sign-in set up:</strong> every visitor is anonymous. They get answers, and actions ask them to sign in first. You can go live now and set this up later in “Users and roles”.</Alert>}
      {!training.ready && <Alert tone="warning">Your copilot must finish <Link className="underline underline-offset-4" to="/training">Company Training</Link> before it can go live.</Alert>}
      <Field id="su-domains" label="Allowed website domains" hint="The site key only works on these domains. Use *.example.com for all subdomains."><Input id="su-domains" placeholder="example.com, *.example.com" autoComplete="off" value={domains} onChange={(e) => setDomains(e.target.value)} /></Field>
      {snippet ? <div className="grid grid-cols-1 gap-3"><strong className="font-medium">Embed snippet</strong><CodeBlock label="HTML" code={snippet} />
        <Hint>Paste it before <Code>{"</body>"}</Code> on every page where the copilot should appear. The site key is public: it only identifies your company. It's shown once, so copy it now.</Hint>
        <Hint>To let the copilot act as the signed-in user, define <Code>{'window.CopilotConfig = { headers: () => ({ Authorization: "Bearer …" }) }'}</Code> before the tag.</Hint></div>
        : live ? <div className="grid gap-3"><p>Live since {when(live.at)}{w.setupMinutes != null && ` · setup took ${setupTook(w.setupMinutes)}`} with site key <Code>{live.keyPrefix}…</Code></p><RunButton id="live" variant="outline" className="justify-self-start" onRun={goLive}>Generate a new snippet</RunButton><Hint>This revokes the current site key. Update your website right after.</Hint></div>
          : <div className="grid gap-3"><RunButton id="live" className="justify-self-start" disabled={!connected || !training.ready} onRun={goLive}>Go live and generate snippet</RunButton>{!connected && <Hint>Connect your API and run discovery, or connect an MCP server, first.</Hint>}</div>}
    </StepFrame>
  );
}
