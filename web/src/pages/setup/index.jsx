// Setup wizard: connect the product, choose what the copilot may do, try it, go live. A step lives at #/setup/<step>.
import { useCallback, useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { Check, Sparkles } from "lucide-react";
import { Loading, PageHeader } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Sheet, SheetContent, SheetTrigger } from "@/components/ui/sheet";
import { api } from "@/lib/api";
import { setupTook } from "@/lib/format";
import { useLoad, useOwner } from "@/lib/hooks";
import { cn } from "@/lib/utils";
import { ActionsStep } from "./actions";
import { Assistant } from "./assistant";
import { CompanyStep, ConnectStep, DiscoverStep, ReviewStep, TestStep } from "./api-steps";
import { LiveStep } from "./live";
import { McpStep } from "./mcp";
import { PermissionsStep } from "./permissions";
import { PlaygroundStep } from "./playground";
import { OWNER_STEPS, STEPS, WizardContext } from "./wizard";

const VIEW = { company: CompanyStep, connect: ConnectStep, mcp: McpStep, discover: DiscoverStep, test: TestStep, review: ReviewStep, actions: ActionsStep, permissions: PermissionsStep, playground: PlaygroundStep, live: LiveStep };

// Back from an MCP vendor's sign-in (see readStart in app.jsx)
const SIGN_IN = { connected: { tone: "success", text: "MCP server connected." }, error: { tone: "danger", text: "Signing in to the MCP server didn't work. See the error on the server below." } };

function Steps({ w, step, go }) {
  const done = STEPS.filter((s) => w.steps[s.id]).length;
  return (
    <div className="grid grid-cols-1 gap-4">
      <div className="flex items-center gap-3 text-[13px] text-muted-foreground"><div role="progressbar" aria-label="Setup progress" aria-valuemin={0} aria-valuemax={STEPS.length} aria-valuenow={done} className="h-2 flex-1 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${(done / STEPS.length) * 100}%` }} /></div><span>{done} of {STEPS.length} steps done</span></div>
      <ol className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-5">{STEPS.map((s, i) => { const ok = w.steps[s.id]; return (
        <li key={s.id}><button type="button" aria-current={s.id === step ? "step" : undefined} onClick={() => go(s.id)} className={cn("flex h-full w-full items-center gap-2 rounded-lg border border-transparent px-2 py-2 text-left text-[13px] font-medium text-muted-foreground outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50", s.id === step && "border-border bg-card text-foreground shadow-xs")}>
          <span aria-hidden="true" className={cn("grid size-5.5 shrink-0 place-items-center rounded-full border text-xs", ok && "border-primary bg-primary text-primary-foreground")}>{ok ? <Check className="size-3.5" strokeWidth={3} /> : i + 1}</span>{s.title}{ok && <span className="sr-only"> (done)</span>}</button></li>); })}</ol>
    </div>
  );
}

function Wizard({ w, setW }) {
  const owner = useOwner(), navigate = useNavigate();
  const inUrl = useParams()["*"], [query] = useSearchParams();
  const [last, setLast] = useState(() => STEPS.find((s) => !w.steps[s.id])?.id || "live"); // for the bare #/setup: the first open step, later the last one seen
  const step = VIEW[inUrl] ? inUrl : last;
  const [message, setMessage] = useState(() => { const m = SIGN_IN[query.get("signin")]; return m ? { step: "mcp", ...m } : null; });
  const [busy, setBusy] = useState("");
  const [drawer, setDrawer] = useState(false);
  const help = useLoad("/onboarding/assistant");
  const [chat, setChat] = useState([]);

  useEffect(() => { setLast(step); if (inUrl !== step || query.size) navigate(`/setup/${step}`, { replace: true }); }, [inUrl, step, query, navigate]);

  const reload = useCallback(async () => { const next = await api("GET", "/onboarding"); setW(next); return next; }, [setW]);
  const say = (tone, text) => setMessage(text ? { step, tone, text } : null);
  const go = (id, text) => { setMessage(text ? { step: id, tone: "success", text } : null); setDrawer(false); navigate(`/setup/${id}`); };
  const run = async (key, fn) => {
    setBusy(key); setMessage(null);
    try { await fn(); } catch (e) { say("danger", e.message); }
    setBusy(""); help.reload();
  };

  const Step = VIEW[step];
  const value = { w, owner, viewOnly: !owner && OWNER_STEPS.includes(step), step, go, reload, busy, msg: message?.step === step ? message : null, say, run, refreshHelp: help.reload };
  return (
    <WizardContext value={value}>
      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div className="grid grid-cols-1 gap-6">
          <Sheet open={drawer} onOpenChange={setDrawer}>
            <SheetTrigger asChild><Button variant="outline" className="justify-self-start xl:hidden"><Sparkles />Setup assistant</Button></SheetTrigger>
            <SheetContent side="right" className="w-90 max-w-[92vw] overflow-y-auto bg-card p-5"><Assistant sheet help={help} chat={chat} setChat={setChat} /></SheetContent>
          </Sheet>
          <Steps w={w} step={step} go={go} />
          <Step key={step} />
        </div>
        <Card role="complementary" aria-label="Setup assistant" className="hidden max-h-[calc(100vh-7rem)] gap-0 overflow-y-auto p-5 xl:sticky xl:top-20 xl:flex"><Assistant help={help} chat={chat} setChat={setChat} /></Card>
      </div>
    </WizardContext>
  );
}

export function SetupPage() {
  const { data, error, setData } = useLoad("/onboarding");
  return (
    <>
      <PageHeader title="Setup">{data?.setupMinutes != null ? `Your copilot is live. Setup took ${setupTook(data.setupMinutes)}.` : `Connect your product to the copilot in ${STEPS.length} steps.`}</PageHeader>
      {data ? <Wizard w={data} setW={setData} /> : error ? <Alert tone="danger">{error}</Alert> : <Loading />}
    </>
  );
}
