// A large MCP server's groups of tools (product › group): the owner picks which to import; a starter set is suggested.
import { useState } from "react";
import { toast } from "sonner";
import { Disclosure, Hint } from "@/components/page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { plural } from "@/lib/format";
import { RunButton, useWizard } from "./wizard";

const nameOf = (f) => f.group || f.product || f.key;
const sum = (list) => list.reduce((n, f) => n + (f.count || 0), 0);

export function McpFeatures({ c, onImport }) {
  const { owner } = useWizard();
  const all = c.features || [], pending = c.featuresPending;
  const [picked, setPicked] = useState(() => new Set(all.filter((f) => (pending ? f.suggested : f.selected)).map((f) => f.key)));
  const [q, setQ] = useState("");
  const [opened, setOpened] = useState({}); // product → open?
  if (!all.length) return null;
  const products = [...Map.groupBy(all, (f) => f.product || "All tools")], term = q.trim().toLowerCase();
  const pick = (list, on) => { const next = new Set(picked); for (const f of list) next[on ? "add" : "delete"](f.key); setPicked(next); };
  const only = (list) => setPicked(new Set(list.map((f) => f.key)));
  const suggested = () => { only(all.filter((f) => f.suggested)); setOpened(Object.fromEntries(products.map(([p, list]) => [p, list.some((f) => f.suggested)]))); };
  const importPicked = () => (picked.size ? onImport({ features: all.filter((f) => picked.has(f.key)).map((f) => f.key) }) : void toast.error("Pick at least one group."));
  // "Import the rest" of one group: everything imported so far stays
  const importRest = (f) => onImport({ features: [...new Set([...all.filter((x) => x.selected || x.imported).map((x) => x.key), f.key])], limits: { [f.key]: f.count } });
  const about = all.filter((f) => picked.has(f.key)).reduce((n, f) => n + Math.min(f.count || 0, f.limit || 150), 0);
  return <>
    {all.filter((f) => f.cut).map((f) => <Hint key={f.key} className="flex flex-wrap items-center gap-2"><span><strong>{nameOf(f)}:</strong> {f.imported} of {f.count} tools imported</span>{owner && <RunButton id={`rest:${c.id}:${f.key}`} variant="outline" size="sm" onRun={() => importRest(f)}>Import the rest</RunButton>}</Hint>)}
    <Disclosure open={!!pending} summary={`${plural(products.length, "product")} · ${plural(all.length, "group")} · ${sum(all)} tools on the server${pending ? " · choose what to import" : ""}`}>
      <div className="mt-3 grid grid-cols-1 gap-3">
        <Hint>{pending ? "This server has many tools. Pick the groups your users need; we suggested a starter set." : "Change which groups are imported, then import again."} Up to {all[0].limit || 150} tools are imported per group: list, get, create and update first.</Hint>
        <div className="flex flex-wrap gap-2"><Input type="search" className="sm:w-56" aria-label={`Search groups of ${c.name}`} placeholder="Search groups" value={q} onChange={(e) => setQ(e.target.value)} />
          {owner && <><Button variant="outline" onClick={suggested}>Select suggested</Button><Button variant="outline" onClick={() => only(all)}>Select all</Button><Button variant="outline" onClick={() => only([])}>Clear</Button></>}</div>
        {products.map(([p, list]) => {
          const shown = term && !p.toLowerCase().includes(term) ? list.filter((f) => nameOf(f).toLowerCase().includes(term)) : list;
          return shown.length > 0 && <Disclosure key={p} className="rounded-lg border px-3 py-2.5" open={term ? true : !!opened[p]} onToggle={(e) => { const { open } = e.currentTarget; if (!term && open !== !!opened[p]) setOpened({ ...opened, [p]: open }); }}
            summary={<span><b className="font-medium">{p}</b> <span className="text-[13px] text-muted-foreground">· {plural(list.length, "group")} · {sum(list)} tools · {list.filter((f) => picked.has(f.key)).length} selected</span></span>}>
            {owner && <div className="mt-2 flex flex-wrap items-center gap-2"><Button variant="outline" size="sm" onClick={() => pick(shown, true)}>Select all in {p}</Button><Button variant="outline" size="sm" aria-label={`Clear ${p}`} onClick={() => pick(shown, false)}>Clear</Button>{list.some((f) => f.byEntity) && <Hint>Grouped by the records in the tool names.</Hint>}</div>}
            <ul className="mt-2 grid gap-2">{shown.map((f) => <li key={f.key} className="flex flex-wrap items-center gap-x-3 gap-y-1"><Label className="font-normal"><Checkbox disabled={!owner} checked={picked.has(f.key)} onCheckedChange={(v) => pick([f], v === true)} />{nameOf(f)}</Label><Hint>{plural(f.count, "tool")}{f.imported > 0 && ` · ${f.imported} imported · ${f.approved} approved`}</Hint>{f.suggested && <Badge tone="info">Suggested</Badge>}</li>)}</ul>
          </Disclosure>;
        })}
        <div className="flex flex-wrap items-center justify-between gap-2"><Hint role="status">{plural(picked.size, "group")} selected · about {about} tools</Hint>{owner && <RunButton id={`import:${c.id}`} size="sm" onRun={importPicked}>Import tools</RunButton>}</div>
      </div>
    </Disclosure>
  </>;
}
