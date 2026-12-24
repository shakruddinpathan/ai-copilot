// shadcn/ui NativeSelect: the browser's own <select> (best on phones and with a keyboard), styled like the other inputs.
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

export const Select = ({ className, size = "default", ...props }) => (
  <span className={cn("relative inline-flex w-full", className)}>
    <select className={cn("w-full appearance-none rounded-md border border-input bg-background pr-9 pl-3 text-base shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm dark:bg-white/4 dark:[&_option]:bg-popover", size === "sm" ? "h-8" : "h-9")} {...props} />
    <ChevronDown className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
  </span>
);
