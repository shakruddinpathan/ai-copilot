// Landing page (/). Its content is written into the HTML at build time (scripts/build-web.js).
import { ArrowRight, Check, ChevronDown, ChartColumn, Database, Inbox, Palette, Shield, X, Zap } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { LinkButton, Section, SectionHead, Container, SiteFooter, SiteHeader } from "./layout";
import { ProductPreview } from "./product-preview";

const NAV = [["#how", "How it works"], ["#features", "Features"], ["#security", "Security"], ["#pricing", "Pricing"], ["#faq", "FAQ"]];
const STEPS = [
  ["Connect your API or MCP server", "Upload your OpenAPI spec or connect an MCP server. We discover every action automatically and test the connection with read-only calls."],
  ["Add your knowledge", "Crawl your website and help center, upload files or add Q&A snippets. Answers always cite their source."],
  ["Paste one script tag", <>Drop <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs break-all text-foreground">{'<script src="…/copilot-widget.js">'}</code> into your app. The copilot appears for every signed-in user.</>],
];
const FEATURES = [
  [Zap, "Real actions", "Create, update and delete records through your API. Every change is previewed and confirmed first."],
  [Database, "Grounded answers", "Answers come from your own docs, with sources. When nothing covers a question, it says so."],
  [Shield, "Your permissions", "The copilot acts as the signed-in user, never with more access than they already have."],
  [Inbox, "Human handoff", "Unsure answers and requests for a person land in a shared inbox, with the full conversation."],
  [Palette, "Your brand and voice", "Set the name, avatar, colors, tone and rules. Preview every change live before publishing."],
  [ChartColumn, "Analytics", "Resolution rate, handoffs, actions taken and the questions it couldn't answer yet."],
];
const COMPARE = [["Answers questions from your docs", true], ["Performs real actions in your product"], ["Respects each user's permissions"], ["Confirms every change before it runs"], ["Discovers your API automatically"], ["Hands off to a human with full context"]];
const SAFETY = [
  [Shield, "Least privilege", "Actions run with the user's own credentials and are checked against your role map."],
  [Check, "Confirm before change", "Anything that writes data is shown to the user and only runs after they confirm."],
  [Database, "Tenant isolation and audit log", "Data and secrets are scoped to your company. Every tool call is logged."],
];
const AUDIT = [["allowed", "success", "invoices:update #1023", "Jane · Finance"], ["allowed", "success", "contacts:list", "Tom · Sales"], ["denied", "danger", "contacts:delete", "Ann · Viewer"], ["pending", "warning", "invoices:mark_paid #1025", "Awaiting confirm"]];
const PLANS = [
  { name: "Free", desc: "For trying Copilot on a side project.", price: "$0", cta: "Get started", href: "/admin", items: ["100 conversations / month", "1 knowledge source", "Read-only actions", "Community support"] },
  { name: "Pro", desc: "For growing SaaS teams going live.", price: "$49", cta: "Start free trial", href: "/admin", featured: true, items: ["5,000 conversations / month", "Unlimited knowledge sources", "Write actions with confirmation", "Shared inbox and analytics"] },
  { name: "Enterprise", desc: "For scale, compliance and custom needs.", price: "Custom", cta: "Contact sales", href: "mailto:sales@example.com", items: ["Unlimited conversations", "SSO and audit export", "Dedicated database", "Priority support and SLA"] },
];
const FAQ = [
  ["Do I need to write integration code?", "No. Copilot reads your OpenAPI or Swagger spec and builds the list of actions automatically. You review and turn actions on or off in the admin."],
  ["Can the copilot change data without the user knowing?", "No. Every action that creates, changes or deletes data is shown to the user first and only runs after they confirm."],
  ["Whose permissions does it use?", "The signed-in user's. The widget forwards their own credentials, or a server-signed identity, so the copilot can never do more than they can."],
  ["Which AI models do you support?", "Copilot works with hosted models and with self-hosted models, so you can choose the trade-off between quality, cost and data residency."],
  ["What happens when it doesn't know the answer?", "It says so instead of guessing, and can hand the conversation to your team. Unanswered questions show up in Analytics so you know what to document next."],
];

const IconBox = ({ icon: Icon, className }) => <span className={cn("grid size-10 shrink-0 place-items-center rounded-lg border bg-background shadow-xs", className)}><Icon className="size-4.5" aria-hidden="true" /></span>;
const Mark = ({ yes }) => <span role="img" aria-label={yes ? "Yes" : "No"} className={cn("inline-grid size-6 place-items-center rounded-full", yes ? "bg-success/12 text-success" : "bg-muted text-muted-foreground")}>{yes ? <Check className="size-3.5" /> : <X className="size-3.5" />}</span>;
const Ctas = () => <div className="flex flex-wrap justify-center gap-3"><LinkButton big href="/admin">Get started free <ArrowRight /></LinkButton><LinkButton big variant="outline" href="/demo">Try the demo</LinkButton></div>;

const Hero = () => (
  <section className="relative overflow-hidden pt-14 pb-16 sm:pt-20 sm:pb-24">
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[linear-gradient(var(--border)_1px,transparent_1px),linear-gradient(90deg,var(--border)_1px,transparent_1px)] mask-[radial-gradient(ellipse_70%_50%_at_50%_0%,#000_20%,transparent_75%)] bg-size-[48px_48px] opacity-70" />
    <Container className="relative text-center">
      <a href="/demo" className="group mb-7 inline-flex items-center gap-2 rounded-full border bg-background py-1 pr-1 pl-3 text-[11.5px] whitespace-nowrap text-muted-foreground shadow-xs sm:pl-3.5 sm:text-[13px] transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        Try it on your own MCP server or OpenAPI spec <span className="inline-flex items-center gap-1 rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-foreground">Start <ArrowRight className="size-3 transition-transform group-hover:translate-x-0.5" aria-hidden="true" /></span>
      </a>
      <h1 className="mx-auto max-w-4xl text-4xl leading-[1.08] font-semibold tracking-[-0.035em] text-balance sm:text-6xl">An AI copilot that actually does the work inside your product</h1>
      <p className="mx-auto mt-6 mb-8 max-w-2xl text-base text-pretty text-muted-foreground sm:text-lg">Add one script tag. Your users ask in plain English, and the copilot answers from your docs or performs real actions through your API, with their own permissions.</p>
      <Ctas />
      <p className="mt-5 text-[13px] text-muted-foreground">No credit card required · Set up in about 10 minutes</p>
      <ProductPreview />
    </Container>
  </section>
);

const Compare = () => (
  <div className="mx-auto max-w-4xl overflow-hidden rounded-xl border bg-card shadow-xs">
    <table className="w-full text-[13px] sm:text-sm">
      <thead className="border-b bg-muted/55"><tr><th scope="col" className="px-3 py-3.5 text-left font-medium sm:px-5">Capability</th><th scope="col" className="w-1/4 px-2 font-semibold">Copilot</th><th scope="col" className="w-1/4 px-2 font-medium text-muted-foreground">Regular chatbot</th></tr></thead>
      <tbody>{COMPARE.map(([what, both]) => <tr key={what} className="border-b last:border-0"><td className="px-3 py-3.5 sm:px-5">{what}</td><td className="bg-muted/40 text-center"><Mark yes /></td><td className="text-center"><Mark yes={both} /></td></tr>)}</tbody>
    </table>
  </div>
);

const Security = () => (
  <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-2 lg:gap-16">
    <div>
      <p className="mb-3 text-sm font-medium text-muted-foreground">Security</p>
      <h2 className="text-3xl font-semibold text-balance sm:text-4xl">Safe by design, not by prompt</h2>
      <p className="mt-4 mb-8 text-base text-muted-foreground sm:text-lg">Guardrails are enforced in code, so no prompt can talk the copilot into doing more than it should.</p>
      <ul className="grid gap-6">{SAFETY.map(([icon, title, text]) => <li key={title} className="flex gap-4"><IconBox icon={icon} /><div><h3 className="text-[15px] font-semibold">{title}</h3><p className="mt-0.5 text-muted-foreground">{text}</p></div></li>)}</ul>
    </div>
    <Card role="group" aria-label="Example audit log" className="gap-0 px-5 py-4 sm:px-6">
      <h3 className="pb-3 text-[13px] font-medium tracking-normal text-muted-foreground">Audit log</h3>
      {AUDIT.map(([result, tone, what, who]) => <div key={what} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t py-3.5 text-[13px]"><Badge tone={tone} className="w-19">{result}</Badge><code className="font-mono text-xs sm:flex-1">{what}</code><span className="text-muted-foreground max-sm:w-full">{who}</span></div>)}
    </Card>
  </div>
);

const Plan = ({ name, desc, price, cta, href, featured, items }) => (
  <Card className={cn("relative gap-0 p-6", featured && "border-primary shadow-lg ring-1 ring-primary")}>
    {featured && <span className="absolute -top-3 left-6 rounded-full bg-primary px-2.5 py-0.5 text-xs font-medium text-primary-foreground">Most popular</span>}
    <h3 className="text-[15px] font-semibold">{name}</h3>
    <p className="mt-1 text-[13px] text-muted-foreground">{desc}</p>
    <p className="my-6 flex items-baseline gap-1.5"><span className="text-4xl font-semibold tracking-tight">{price}</span>{price !== "Custom" && <span className="text-[13px] text-muted-foreground">/ month</span>}</p>
    <LinkButton href={href} variant={featured ? "default" : "outline"} className="w-full">{cta}</LinkButton>
    <ul className="mt-6 grid gap-3 border-t pt-6">{items.map((x) => <li key={x} className="flex gap-2.5"><Check className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />{x}</li>)}</ul>
  </Card>
);

export const Landing = () => (
  <>
    <SiteHeader links={NAV}><LinkButton href="/admin" size="sm">Get started</LinkButton></SiteHeader>
    <main id="main">
      <Hero />
      <Section id="how" tinted>
        <SectionHead eyebrow="How it works" title="Live in three steps">No model training and no custom integration code. Point us at your API and docs, then paste one tag.</SectionHead>
        <ol className="grid grid-cols-1 gap-5 md:grid-cols-3">{STEPS.map(([title, text], i) => <li key={title}><Card className="h-full gap-2 p-6"><span className="mb-4 grid size-9 place-items-center rounded-lg bg-primary font-semibold text-primary-foreground" aria-hidden="true">{i + 1}</span><h3 className="text-base font-semibold">{title}</h3><p className="text-muted-foreground">{text}</p></Card></li>)}</ol>
      </Section>
      <Section id="features">
        <SectionHead eyebrow="Features" title="Everything a support team needs, in one widget">From the first question to the final action, with your team in the loop when it matters.</SectionHead>
        <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border bg-border sm:grid-cols-2 lg:grid-cols-3">{FEATURES.map(([icon, title, text]) => <div key={title} className="bg-card p-6 sm:p-8"><IconBox icon={icon} className="mb-5" /><h3 className="text-[15px] font-semibold">{title}</h3><p className="mt-1.5 text-muted-foreground">{text}</p></div>)}</div>
      </Section>
      <Section id="compare" tinted>
        <SectionHead eyebrow="Why Copilot" title="Copilot vs a regular chatbot">Most chatbots can only talk. Copilot performs real actions in your product, safely.</SectionHead>
        <Compare />
      </Section>
      <Section id="security"><Security /></Section>
      <Section id="pricing" tinted>
        <SectionHead eyebrow="Pricing" title="Simple, predictable pricing">Start free. Upgrade when your users love it.</SectionHead>
        <div className="mx-auto grid max-w-md grid-cols-1 gap-6 md:max-w-none md:grid-cols-3">{PLANS.map((p) => <Plan key={p.name} {...p} />)}</div>
      </Section>
      <Section id="faq">
        <SectionHead eyebrow="FAQ" title="Frequently asked questions" />
        <div className="mx-auto max-w-3xl border-t">{FAQ.map(([q, a]) => (
          <details key={q} className="group border-b">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-sm py-5 text-[15px] font-medium outline-none hover:underline hover:underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">{q}<ChevronDown className="size-4.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden="true" /></summary>
            <p className="max-w-2xl pb-5 text-muted-foreground">{a}</p>
          </details>
        ))}</div>
      </Section>
      <Section className="pt-0 sm:pt-0">
        <div className="rounded-2xl border bg-muted/50 px-6 py-14 text-center sm:py-20">
          <h2 className="text-3xl font-semibold text-balance sm:text-4xl">Give your users a copilot that gets things done</h2>
          <p className="mt-4 mb-8 text-base text-muted-foreground sm:text-lg">Set up in minutes. Free while you test.</p>
          <Ctas />
        </div>
      </Section>
    </main>
    <SiteFooter />
  </>
);
