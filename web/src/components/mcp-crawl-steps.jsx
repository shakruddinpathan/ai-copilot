// The log of a discovery crawl on an MCP server: each call, its arguments and what came back.
import { Disclosure } from "@/components/page";
import { Badge } from "@/components/ui/badge";

export const MCP_SHAPES = { structured: "structured", "json-text": "JSON in text", "text-list": "text list", text: "plain text", empty: "empty", error: "error" };
export const McpCrawlSteps = ({ crawl, open }) => (crawl?.steps?.length ? (
  <Disclosure open={open} className="text-[13px] text-muted-foreground" summary={`Crawl steps (${crawl.steps.length})`}>
    <ol className="mt-2 grid list-decimal gap-1.5 pl-6">{crawl.steps.map((s, i) => <li key={i} className="break-words">{s.note ? <em>{s.note}</em> : <>
      <code className="font-mono text-xs">{s.tool}</code> {JSON.stringify(s.args)} → {s.shape && <><Badge>{MCP_SHAPES[s.shape] || s.shape}</Badge> </>}
      {s.guessed?.length > 0 && <><Badge tone="warning" title="Not from a listing step: taken from the schema's examples or suggested by the AI">guessed: {s.guessed.join(", ")}</Badge> </>}{s.result} ({s.ms} ms)</>}</li>)}
    </ol>
  </Disclosure>
) : null);
