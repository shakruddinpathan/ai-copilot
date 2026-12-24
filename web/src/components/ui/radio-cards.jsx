// shadcn/ui RadioGroup shown as option cards. options: [{ value, label, hint? }]
import { RadioGroup } from "radix-ui";
import { cn } from "@/lib/utils";

export const RadioCards = ({ label, options, value, onChange, className, ...props }) => (
  <RadioGroup.Root aria-label={label} value={value} onValueChange={onChange} className={cn("flex flex-wrap gap-2", className)} {...props}>
    {options.map((o) => (
      <RadioGroup.Item key={o.value} value={o.value} className="group flex min-h-9 items-start gap-2.5 rounded-md border border-input bg-background px-3 py-2 text-left text-sm font-medium shadow-xs outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-accent/60 dark:bg-white/4">
        <span className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-ring/75 group-data-[state=checked]:border-primary"><RadioGroup.Indicator className="size-2 rounded-full bg-primary" /></span>
        <span>{o.label}{o.hint && <span className="block text-[13px] font-normal text-muted-foreground">{o.hint}</span>}</span>
      </RadioGroup.Item>
    ))}
  </RadioGroup.Root>
);
