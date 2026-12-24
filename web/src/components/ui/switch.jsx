// shadcn/ui Switch.
import { Switch as SwitchPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

export const Switch = ({ className, ...props }) => (
  <SwitchPrimitive.Root className={cn("inline-flex h-5 w-8.5 shrink-0 items-center rounded-full bg-[color-mix(in_srgb,var(--foreground)_16%,transparent)] p-0.5 shadow-xs transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary", className)} {...props}>
    <SwitchPrimitive.Thumb className="pointer-events-none block size-4 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-3.5 dark:data-[state=checked]:bg-primary-foreground" />
  </SwitchPrimitive.Root>
);
