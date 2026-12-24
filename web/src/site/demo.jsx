// Public demo (/demo): connect your own MCP server or upload your own OpenAPI spec; both lead into the setup wizard.
// Its content is written into the HTML at build time, like the landing page.
import { ArrowRight, Check, FileJson, Shield, Zap } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Container, LinkButton, SiteFooter, SiteHeader } from "./layout";

const PATHS = [
  { icon: Zap, title: "Connect an MCP server", href: "/admin?start=mcp", text: "Paste your server's URL. We sync its tools, sort them by risk and keep every change off until you approve it.",
    items: ["Streamable HTTP or SSE", "No auth, a key in the URL, bearer token, custom headers or OAuth", "Large servers: pick the features to import"] },
  { icon: FileJson, title: "Upload an OpenAPI spec", href: "/admin?start=api", text: "Upload your API description and your API's base URL. We discover the records and actions, then test them with read-only calls.",
    items: ["OpenAPI 3.x or Swagger 2.0, JSON or YAML", "No spec? A Postman collection or an endpoint list works too", "Your users' own permissions, from your role map"] },
];
const NEXT = [["Create an account", "Free while you test, no card."], ["Connect", "Your MCP server or your API and its spec."], ["Try it", "Chat in the playground as any of your roles."], ["Go live", "Paste one script tag into your app."]];

export const Demo = () => (
  <>
    <SiteHeader />
    <main id="main">
      <Container className="max-w-5xl pb-20">
        <div className="mx-auto max-w-2xl py-14 text-center sm:py-20">
          <h1 className="text-4xl leading-[1.1] font-semibold tracking-[-0.03em] text-balance sm:text-5xl">Try Copilot on your own system</h1>
          <p className="mt-5 text-base text-pretty text-muted-foreground sm:text-lg">The demo runs on your own API. Connect an MCP server or upload an OpenAPI spec, then chat with your copilot in the playground. Setup takes a few minutes and nothing is written to your system without your approval.</p>
        </div>
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">{PATHS.map(({ icon: Icon, title, href, text, items }) => (
          <Card key={href} className="gap-0 p-6 sm:p-8">
            <span className="mb-5 grid size-10 place-items-center rounded-lg border bg-background shadow-xs"><Icon className="size-4.5" aria-hidden="true" /></span>
            <h2 className="text-xl font-semibold">{title}</h2>
            <p className="mt-2 text-muted-foreground">{text}</p>
            <ul className="mt-5 mb-8 grid gap-2.5">{items.map((x) => <li key={x} className="flex gap-2.5"><Check className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />{x}</li>)}</ul>
            <LinkButton big href={href} className="mt-auto w-full">{title} <ArrowRight /></LinkButton>
          </Card>
        ))}</div>
        <h2 className="mt-20 mb-8 text-center text-xl font-semibold">What happens next</h2>
        <ol className="grid grid-cols-1 gap-6 sm:grid-cols-2 md:grid-cols-4">{NEXT.map(([title, text], i) => (
          <li key={title} className="flex gap-3 md:block"><span className="grid size-7 shrink-0 place-items-center rounded-full bg-secondary text-[13px] font-semibold md:mb-3" aria-hidden="true">{i + 1}</span><div><h3 className="font-semibold">{title}</h3><p className="mt-0.5 text-[13px] text-muted-foreground">{text}</p></div></li>
        ))}</ol>
        <div className="mt-14 flex gap-3.5 rounded-xl border bg-muted/40 p-5"><Shield className="mt-0.5 size-4.5 shrink-0" aria-hidden="true" /><p className="text-muted-foreground">Setup only reads. Connection tests send GET requests and read-only tool calls; creates, updates and deletes stay off until you turn them on, and each one asks your user to confirm before it runs.</p></div>
      </Container>
    </main>
    <SiteFooter />
  </>
);
