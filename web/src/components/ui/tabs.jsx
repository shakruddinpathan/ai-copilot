// shadcn/ui segmented control: a row of buttons, one pressed. items: [[value, label, extra?]]
import { cn } from "@/lib/utils";

export const Segmented = ({ label, items, value, onChange, className }) => (
  <div role="group" aria-label={label} className={cn("flex w-fit flex-wrap rounded-lg bg-muted p-[3px]", className)}>
    {items.map(([v, text, extra]) => (
      <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)} className={cn("h-7.5 rounded-md px-2.5 text-[13px] font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50", v === value && "bg-background text-foreground shadow-sm dark:bg-white/14")}>
        {text}{extra != null && <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{extra}</span>}
      </button>))}
  </div>
);
