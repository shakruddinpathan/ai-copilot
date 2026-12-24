// The landing page's picture of the product: an invoices screen with the copilot marking one as paid. Not interactive.
import { ArrowRight, CircleCheck, Database, Inbox, Sparkles, Table as TableIcon, Zap } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const MENU = [[Database, "Contacts"], [TableIcon, "Invoices"], [Inbox, "Inbox"]];
const INVOICES = [["#1021", "Northwind", "$4,200", "paid"], ["#1022", "Globex", "$1,850", "unpaid"], ["#1023", "Initech", "$7,300", "paid"], ["#1024", "Umbrella", "$960", "unpaid"], ["#1025", "Hooli", "$2,480", "overdue"]];
const TONE = { paid: "success", unpaid: "warning", overdue: "danger" };
const mini = "h-7 px-3 text-xs";

const Chat = () => (
  <div className="m-3 mt-0 overflow-hidden rounded-xl border bg-card shadow-xl sm:mr-5 sm:mb-5 sm:ml-auto sm:w-90 lg:absolute lg:right-5 lg:bottom-5 lg:m-0">
    <div className="flex items-center gap-2.5 bg-primary px-3.5 py-3 text-[13px] text-primary-foreground">
      <span className="grid size-7 place-items-center rounded-full bg-primary-foreground/15"><Sparkles className="size-3.5" /></span>
      <div className="leading-tight font-semibold">Copilot<div className="text-[11px] font-normal opacity-80">Acting as Jane (Finance)</div></div>
    </div>
    <div className="grid gap-2.5 bg-muted/40 p-3.5 text-[13px]">
      <div className="max-w-[85%] justify-self-end rounded-2xl rounded-br-sm bg-primary px-3 py-2 text-primary-foreground">Mark invoice 1023 as paid</div>
      <div className="w-[88%] rounded-xl border bg-card p-3 text-xs">
        <div className="mb-2 flex items-center gap-1.5 font-semibold text-muted-foreground"><Zap className="size-3.5" />Confirm change</div>
        <div className="mb-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1"><span className="text-muted-foreground">Invoice</span><b className="font-medium">#1023 · Initech</b><span className="text-muted-foreground">Status</span><b className="font-medium">unpaid → paid</b></div>
        <div className="flex gap-1.5"><span className={cn(buttonVariants(), mini)}>Confirm</span><span className={cn(buttonVariants({ variant: "ghost" }), mini)}>Cancel</span></div>
      </div>
      <div className="flex items-center gap-1.5 text-xs font-medium text-success"><CircleCheck className="size-3.5" />Invoice #1023 updated</div>
      <div className="max-w-[85%] justify-self-start rounded-2xl rounded-bl-sm border bg-card px-3 py-2">Done. Invoice #1023 for Initech is now marked as paid.</div>
    </div>
    <div className="flex items-center justify-between border-t px-3 py-2.5 text-[13px] text-muted-foreground">Ask anything…<span className="grid size-6.5 place-items-center rounded-lg bg-primary text-primary-foreground"><ArrowRight className="size-3.5" /></span></div>
  </div>
);

export const ProductPreview = () => (
  <div role="img" aria-label="Product preview: the copilot marking an invoice as paid" className="relative mx-auto mt-14 max-w-5xl overflow-hidden rounded-2xl border bg-card text-left shadow-2xl shadow-black/10 select-none sm:mt-18">
    <div aria-hidden="true">
      <div className="flex h-10 items-center gap-1.5 border-b bg-muted/60 px-4">
        {[0, 1, 2].map((i) => <span key={i} className="size-2.5 rounded-full bg-foreground/15" />)}
        <span className="mx-auto truncate rounded-md border bg-background px-4 py-0.5 text-xs text-muted-foreground sm:px-10">app.yourproduct.com/invoices</span>
      </div>
      <div className="grid grid-cols-1 lg:min-h-118 lg:grid-cols-[180px_1fr]">
        <div className="hidden content-start gap-1 border-r bg-sidebar p-3 lg:grid">
          {MENU.map(([Icon, label]) => <div key={label} className={cn("flex h-8 items-center gap-2 rounded-md px-2.5 text-[13px] text-muted-foreground", label === "Invoices" && "bg-sidebar-accent font-medium text-foreground")}><Icon className="size-4" />{label}</div>)}
        </div>
        <div className="p-3 sm:p-5 lg:pr-104">
          <div className="mb-3 text-[15px] font-semibold">Invoices</div>
          <div className="overflow-hidden rounded-lg border">
            <table className="w-full text-[13px]">
              <thead className="bg-muted/55 text-left text-xs text-muted-foreground"><tr>{["Invoice", "Customer", "Amount", "Status"].map((h) => <th key={h} className={cn("px-3 py-2.5 font-medium", h === "Amount" && "max-sm:hidden")}>{h}</th>)}</tr></thead>
              <tbody>{INVOICES.map(([no, customer, amount, status]) => <tr key={no} className={cn("border-t", no === "#1023" && "bg-success/8")}><td className="px-3 py-2.5 tabular-nums">{no}</td><td className="px-3">{customer}</td><td className="px-3 tabular-nums max-sm:hidden">{amount}</td><td className="px-3"><Badge tone={TONE[status]} className="capitalize">{status}</Badge></td></tr>)}</tbody>
            </table>
          </div>
        </div>
      </div>
      <Chat />
    </div>
  </div>
);
