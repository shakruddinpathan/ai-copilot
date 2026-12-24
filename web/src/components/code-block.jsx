// A code sample with light syntax colours and a Copy button; JsonBlock shows raw data.
import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";

const TOKEN = /(<!--[\s\S]*?-->|\/\/[^\n]*|#[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`|<\/?[a-zA-Z][\w-]*|\/?>|\b(?:const|let|var|function|return|import|require|new|await|async|window|null|true|false|use)\b)/g;
const color = (t) => (/^(<!--|\/\/|#)/.test(t) ? "text-neutral-500 italic" : /^["'`]/.test(t) ? "text-emerald-300" : /^(<|\/?>)/.test(t) ? "text-sky-300" : "text-pink-300");
const paint = (code) => code.split(TOKEN).map((t, i) => (i % 2 ? <span key={i} className={color(t)}>{t}</span> : t));

export function CodeBlock({ code, label }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => { if (!copied) return; const t = setTimeout(() => setCopied(false), 1800); return () => clearTimeout(t); }, [copied]);
  const copy = async () => { try { await navigator.clipboard.writeText(code); setCopied(true); } catch { toast.error("Couldn't copy. Select the text and copy it yourself."); } };
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-neutral-800 bg-neutral-950 text-neutral-200">
      <div className="flex items-center justify-between border-b border-neutral-800 py-1.5 pr-2 pl-3.5 text-xs font-medium text-neutral-400">{label}
        <button type="button" onClick={copy} className="flex h-7 items-center gap-1.5 rounded-md border border-neutral-700 bg-neutral-900 px-2.5 text-neutral-200 outline-none hover:bg-neutral-800 focus-visible:ring-2 focus-visible:ring-neutral-400">{copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{copied ? "Copied!" : "Copy"}</button>
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono text-[12.5px] leading-relaxed"><code>{paint(code)}</code></pre>
    </div>
  );
}
export const JsonBlock = ({ value }) => <pre className="max-h-105 overflow-auto rounded-lg border bg-muted p-3 font-mono text-xs break-words whitespace-pre-wrap">{JSON.stringify(value, null, 2)}</pre>;
