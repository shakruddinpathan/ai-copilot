// shadcn/ui Checkbox.
import { Checkbox as CheckboxPrimitive } from "radix-ui";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

export const Checkbox = ({ className, ...props }) => (
  <CheckboxPrimitive.Root className={cn("size-4 shrink-0 rounded-[4px] border border-ring/75 bg-background shadow-xs outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground dark:bg-white/4", className)} {...props}>
    <CheckboxPrimitive.Indicator className="grid place-items-center"><Check className="size-3.5" strokeWidth={3} /></CheckboxPrimitive.Indicator>
  </CheckboxPrimitive.Root>
);
