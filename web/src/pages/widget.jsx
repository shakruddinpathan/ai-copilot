// Widget: look and placement with a live preview (the real widget script), install snippet and site keys, identity, debug mode.
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CodeBlock } from "@/components/code-block";
import { confirm } from "@/components/confirm";
import { Field, Hint, Loading, PageHeader } from "@/components/page";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { RadioCards } from "@/components/ui/radio-cards";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { WidgetIdentity } from "@/components/widget-identity";
import { api } from "@/lib/api";
import { imageToDataUrl } from "@/lib/files";
import { when } from "@/lib/format";
import { useLoad, useOwner } from "@/lib/hooks";

const IMAGES = "image/png,image/jpeg,image/gif,image/webp";
const HEX = /^#[0-9a-f]{6}$/i;
const ICONS = {
  chat: <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />,
  spark: <path d="M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z" />,
  help: <><circle cx="12" cy="12" r="9" /><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01" /></>,
  message: <><path d="M4 4h16v12H8l-4 4z" /><path d="M8 9h8M8 12h5" /></>,
};
const iconOptions = [...Object.entries(ICONS).map(([value, d]) => ({ value, label: <><svg className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{d}</svg><span className="sr-only">{value}</span></> })), { value: "custom", label: "Custom image" }];

const toDraft = (s) => ({ brandColor: s.brandColor, logoUrl: s.logoUrl || "", position: s.position, launcherIcon: s.launcherIcon, launcherImageUrl: s.launcherImageUrl || "", showOn: s.showOn, pagesText: (s.pagePatterns || []).join("\n"), allowedDomains: (s.allowedDomains || []).join(", ") });
const toSettings = ({ pagesText, ...d }) => ({ ...d, pagePatterns: pagesText.split("\n").map((x) => x.trim()).filter(Boolean) });

// The real widget script inside an iframe, in preview mode (no requests are made)
export function previewHtml(st, d, open) {
  const opts = { preview: true, storageKey: "wg-preview-" + Date.now(), title: st.assistantName, avatarUrl: st.avatarUrl, greeting: st.welcomeMessage, brandColor: HEX.test(d.brandColor) ? d.brandColor : st.brandColor,
    logoUrl: d.logoUrl, position: d.position, launcherIcon: d.launcherIcon, launcherImageUrl: d.launcherImageUrl, examples: ["How do I reset my password?", "What plans do you offer?"] };
  const json = JSON.stringify(opts).replace(/</g, "\\u003c"); // no "</script>" from a setting can end the script
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;font:15px system-ui,sans-serif;color:#555;background:#f6f7fb;height:100vh}.fake{padding:28px;max-width:320px}.fake i{display:block;height:10px;background:#e3e5ee;border-radius:5px;margin:12px 0}</style></head>
<body><div class="fake"><b>Your website</b><i style="width:80%"></i><i></i><i style="width:60%"></i></div>
<script src="${location.origin}/copilot-widget.js"></script><script>const w = CopilotWidget.mount(${json}); ${open ? "w.open();" : ""}</script></body></html>`;
}
function Preview({ st, draft }) {
  const [open, setOpen] = useState(true);
  const [html, setHtml] = useState(() => previewHtml(st, draft, true));
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const t = setTimeout(() => setHtml(previewHtml(st, draft, open)), 150);
    return () => clearTimeout(t);
  }, [st, draft, open]);
  return (
    <Card role="complementary" aria-label="Live preview" className="gap-0 overflow-hidden py-0 xl:sticky xl:top-20">
      <div className="flex items-center justify-between border-b px-4 py-3"><strong className="font-semibold">Live preview</strong><Label className="font-normal"><Checkbox checked={open} onCheckedChange={(v) => setOpen(v === true)} />Show chat open</Label></div>
      <iframe title="Widget preview" srcDoc={html} className="block h-170 w-full" />
    </Card>
  );
}

function Upload({ label, onImage, onError }) {
  const input = useRef(null);
  const pick = async (e) => { const f = e.target.files[0]; if (!f) return; try { onImage(await imageToDataUrl(f)); } catch (err) { onError(err.message); } e.target.value = ""; };
  return <><input ref={input} type="file" hidden aria-label={label} accept={IMAGES} onChange={pick} /><Button variant="outline" size="sm" onClick={() => input.current.click()}>Upload image</Button></>;
}

function Appearance({ draft, set, dirty, msg, setMsg, busy, onSave }) {
  const fail = (text) => setMsg({ tone: "danger", text });
  return (
    <Card>
      <CardHeader><CardTitle>Appearance</CardTitle><CardDescription>Changes show in the preview right away. Save to publish them to your website.</CardDescription></CardHeader>
      <CardContent><form onSubmit={onSave} className="grid grid-cols-1 gap-5">
        <div className="grid gap-5 sm:grid-cols-2">
          <Field id="wg-color" label="Brand color"><div className="flex gap-2"><input type="color" aria-label="Pick brand color" className="h-9 w-11 shrink-0 cursor-pointer rounded-md border border-input bg-background p-1 shadow-xs" value={HEX.test(draft.brandColor) ? draft.brandColor : "#000000"} onChange={(e) => set({ brandColor: e.target.value })} /><Input id="wg-color" maxLength={7} pattern="#[0-9a-fA-F]{6}" title="A color like #5b5bd6" required value={draft.brandColor} onChange={(e) => set({ brandColor: e.target.value.trim() })} /></div></Field>
          <Field id="wg-logo" label="Logo"><Input id="wg-logo" type="url" placeholder="https://… or upload" value={draft.logoUrl.startsWith("data:") ? "" : draft.logoUrl} onChange={(e) => set({ logoUrl: e.target.value.trim() })} />
            <div className="flex gap-2"><Upload label="Logo image" onImage={(logoUrl) => set({ logoUrl })} onError={fail} />{draft.logoUrl && <Button variant="ghost" size="sm" onClick={() => set({ logoUrl: "" })}>Remove</Button>}</div></Field>
        </div>
        <div className="grid gap-2"><Label asChild><span>Position</span></Label><RadioCards label="Position" options={[{ value: "right", label: "Bottom right" }, { value: "left", label: "Bottom left" }]} value={draft.position} onChange={(position) => set({ position })} /></div>
        <div className="grid gap-2"><Label asChild><span>Launcher icon</span></Label><RadioCards label="Launcher icon" options={iconOptions} value={draft.launcherIcon} onChange={(launcherIcon) => set({ launcherIcon })} />
          {draft.launcherIcon === "custom" && <div className="flex items-center gap-3">{draft.launcherImageUrl && <img src={draft.launcherImageUrl} alt="Launcher" className="size-9 rounded-md border object-cover" />}<Upload label="Launcher image" onImage={(launcherImageUrl) => set({ launcherImageUrl })} onError={fail} /><Hint>Square image, at least 120×120 px.</Hint></div>}</div>
        <CardTitle className="border-t pt-6">Where it shows</CardTitle>
        <Field id="wg-show" label="Show the widget on"><Select id="wg-show" value={draft.showOn} onChange={(e) => set({ showOn: e.target.value })}><option value="all">All pages</option><option value="only">Only these pages</option><option value="except">All pages except these</option></Select></Field>
        {draft.showOn !== "all" && <Field id="wg-pages" label="Page paths" hint="One path per line. Use * as a wildcard, e.g. /docs/* matches every docs page."><Textarea id="wg-pages" rows={3} placeholder={"/pricing\n/docs/*\n/app/*"} value={draft.pagesText} onChange={(e) => set({ pagesText: e.target.value })} /></Field>}
        <Field id="wg-domains" label="Allowed website domains" hint="The widget only works on these domains."><Input id="wg-domains" placeholder="www.yourcompany.com, app.yourcompany.com" value={draft.allowedDomains} onChange={(e) => set({ allowedDomains: e.target.value })} /></Field>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        <div className="flex items-center justify-end gap-3 border-t pt-5">{dirty && <Hint className="mr-auto font-medium text-warning">Unsaved changes</Hint>}<Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button></div>
      </form></CardContent>
    </Card>
  );
}

const snippet = (key) => `<script src="${location.origin}/copilot-widget.js" data-site-key="${key}" async></script>`;
function Install() {
  const owner = useOwner();
  const { data, error, reload } = useLoad("/api-keys");
  const [fresh, setFresh] = useState(null); // { id, key }: the full key, only right after it was made
  const [busy, setBusy] = useState(false);
  const run = async (fn) => { setBusy(true); try { await fn(); } catch (e) { toast.error(e.message); } await reload(); setBusy(false); };
  const create = () => run(async () => { const k = await api("POST", "/api-keys", { name: "Website embed (site key)" }); setFresh(k); toast.success("Site key created. Copy the snippet now: the full key is shown once.", { duration: 6000 }); });
  const revoke = async (k) => { if (await confirm("Websites using this key stop showing the copilot.", { title: "Revoke site key?", confirmLabel: "Revoke" })) run(async () => { await api("DELETE", `/api-keys/${k.id}`); if (fresh?.id === k.id) setFresh(null); }); };
  const active = (data || []).filter((k) => !k.revokedAt);
  return (
    <Card>
      <CardHeader><CardTitle>Install</CardTitle><CardDescription>Paste this before <code className="font-mono">&lt;/body&gt;</code> on every page of your website.</CardDescription></CardHeader>
      <CardContent className="grid grid-cols-1 gap-4">
        <CodeBlock label="HTML" code={snippet(fresh?.key || "YOUR_SITE_KEY")} />
        {error && <Alert tone="danger">{error}</Alert>}
        {data && (active.length ? <Table className="min-w-130">
          <TableHeader><TableRow><TableHead>Site key</TableHead><TableHead>Created</TableHead><TableHead>Last used</TableHead><TableHead><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
          <TableBody>{active.map((k) => <TableRow key={k.id}><TableCell><code className="font-mono text-xs">{k.prefix}…</code> {k.name}</TableCell><TableCell>{when(k.createdAt)}</TableCell><TableCell>{k.lastUsedAt ? when(k.lastUsedAt) : "—"}</TableCell><TableCell className="text-right">{owner && <Button variant="outline" size="sm" disabled={busy} onClick={() => revoke(k)}>Revoke</Button>}</TableCell></TableRow>)}</TableBody>
        </Table> : <Hint>No active site keys.</Hint>)}
        {owner ? <div className="flex flex-wrap items-center gap-3"><Button variant="outline" size="sm" disabled={busy} onClick={create}>Create a site key</Button><Hint>The full key is shown once.</Hint></div> : <Hint>Only the account owner can create or revoke site keys.</Hint>}
      </CardContent>
    </Card>
  );
}

function DebugMode({ value }) {
  const [mode, setMode] = useState(value || "off");
  const [busy, setBusy] = useState(false);
  const save = async (debugMode) => { setBusy(true); try { await api("PATCH", "/settings", { debugMode }); setMode(debugMode); toast.success("Saved."); } catch (e) { toast.error(e.message); } setBusy(false); };
  return (
    <Card>
      <CardHeader><CardTitle>Debug mode</CardTitle><CardDescription>Your users only see friendly messages and short status lines like “Updating invoice…”. Debug mode also shows the raw tool calls and errors in the chat, to help you troubleshoot. They are always in the server logs.</CardDescription></CardHeader>
      <CardContent><Field id="wg-debug" label="Show raw tool calls in the widget" hint="Anyone who adds ?debug=1 to the page address will see the details while this is set to “Only on pages opened with ?debug=1”. Turn it off when you're done.">
        <Select id="wg-debug" value={mode} disabled={busy} onChange={(e) => save(e.target.value)}><option value="off">Off (recommended)</option><option value="url">Only on pages opened with ?debug=1</option><option value="on">Always, for every visitor</option></Select></Field></CardContent>
    </Card>
  );
}

function Widget({ settings }) {
  const [st, setSt] = useState(settings);
  const [draft, setDraft] = useState(() => toDraft(settings));
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (patch) => { setDraft((d) => ({ ...d, ...patch })); setMsg(null); };
  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(st));
  const save = async (e) => {
    e.preventDefault(); setBusy(true); setMsg(null);
    try { const next = await api("PATCH", "/settings", toSettings(draft)); setSt(next); setDraft(toDraft(next)); setMsg({ tone: "success", text: "Saved. Your website picks up the changes on the next page load." }); }
    catch (err) { setMsg({ tone: "danger", text: err.message }); }
    setBusy(false);
  };
  return (
    <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_420px]">
      <div className="grid grid-cols-1 gap-6"><Appearance {...{ draft, set, dirty, msg, setMsg, busy }} onSave={save} /><Install /><WidgetIdentity /><DebugMode value={settings.debugMode} /></div>
      <Preview st={st} draft={draft} />
    </div>
  );
}

export function WidgetPage() {
  const { data, error } = useLoad("/settings");
  return (
    <>
      <PageHeader title="Widget">How the chat looks on your website, where it shows, and who your users are.</PageHeader>
      {data ? <Widget settings={data} /> : error ? <Alert tone="danger">{error}</Alert> : <Loading />}
    </>
  );
}
