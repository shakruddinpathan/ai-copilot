// Wizard step "Approve actions": the AI Actions list by module. Reads are on by default; changes are turned on here,
// safe ones per group, the ones that delete or are unclassified one by one. Confirmation always stays on.
import { Link } from "react-router";
import { confirm } from "@/components/confirm";
import { Hint, Loading } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { api } from "@/lib/api";
import { plural } from "@/lib/format";
import { useLoad } from "@/lib/hooks";
import { Empty } from "./api-steps";
import { RunButton, StepFrame } from "./wizard";

const RISK = { write: ["info", "Changes data"], destructive: ["danger", "Deletes / can't be undone"], unknown: ["warning", "Unclassified"] };
const link = "underline underline-offset-4";
const isSafe = (a) => a.risk === "write" && !a.suspicious && !a.confirmationLocked;
export const changesOff = (actions) => (actions || []).filter((a) => a.risk !== "read" && !a.enabled && !a.duplicateOf);

function Action({ a, reload }) {
  const set = (body) => async () => { await api("PATCH", "/ai-actions", { ids: [a.id], ...body }); await reload(); };
  const turnOn = async () => {
    if (!isSafe(a) && !await confirm("This action can delete data or can't be undone. The user still confirms each time.", { title: "Turn it on?", confirmLabel: "Turn on" })) return;
    await set({ enabled: true, requiresConfirmation: true })();
  };
  const [tone, label] = RISK[a.risk] || ["plain", a.risk];
  return (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><strong className="font-medium">{a.label}</strong><Badge tone={tone}>{label}</Badge></div>
        {a.suspicious ? <Hint>Flagged: {a.warning} Review it on the <Link className={link} to="/ai-actions">AI Actions</Link> page.</Hint> : a.risk !== "write" && <Hint>Turn on one by one, only if your users really need it.</Hint>}</div>
      {!a.suspicious && (a.enabled ? <><Badge tone="success">On · asks to confirm</Badge><RunButton id={`off:${a.id}`} variant="outline" size="sm" aria-label={`Turn off: ${a.label}`} onRun={set({ enabled: false })}>Turn off</RunButton></> : <RunButton id={`on:${a.id}`} size="sm" aria-label={`Turn on: ${a.label}`} onRun={turnOn}>Turn on</RunButton>)}
    </li>
  );
}

export function ActionsStep() {
  const { data, error, reload } = useLoad("/ai-actions");
  const all = (data?.actions || []).filter((a) => !a.duplicateOf), off = changesOff(all).length;
  const save = async () => { await api("POST", "/onboarding/actions/done", {}); return off ? `Saved. ${plural(off, "change")} ${off === 1 ? "is" : "are"} still off; you can turn ${off === 1 ? "it" : "them"} on later under AI Actions.` : "Saved."; };
  return (
    <StepFrame onSave={save}>
      {error && <Alert tone="danger">{error}</Alert>}
      {!data ? !error && <Loading /> : !all.length ? <Empty>No actions yet. Connect your API or an MCP server first.</Empty> : <>
        {[...new Set(all.map((a) => a.module))].map((m) => {
          const list = all.filter((a) => a.module === m), reads = list.filter((a) => a.risk === "read"), writes = list.filter((a) => a.risk !== "read"), safe = writes.filter((a) => isSafe(a) && !a.enabled).length;
          const on = (l) => l.filter((a) => a.enabled).length;
          return <section key={m} aria-label={m} className="rounded-lg border px-4 pt-3 pb-1">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2"><h4 className="font-semibold">{m} <span className="text-[13px] font-normal text-muted-foreground">· {on(reads)} of {reads.length} reads on · {on(writes)} of {writes.length} changes on</span></h4>
              {safe > 0 && <RunButton id={`safe:${m}`} variant="outline" size="sm" onRun={async () => { await api("POST", "/ai-actions/bulk", { op: "enable-safe-writes", module: m }); await reload(); }}>Turn on {plural(safe, "safe change")}</RunButton>}</div>
            {writes.length ? <ul className="divide-y border-t">{writes.map((a) => <Action key={a.id} a={a} reload={reload} />)}</ul> : <Hint className="pb-2">Only reads in this group.</Hint>}
          </section>;
        })}
        <Hint>Who may use each action (roles) and anonymous access are set on the <Link className={link} to="/ai-actions">AI Actions</Link> page.</Hint></>}
    </StepFrame>
  );
}
