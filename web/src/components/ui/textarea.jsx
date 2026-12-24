// shadcn/ui Textarea.
import { cn } from "@/lib/utils";

export const Textarea = ({ className, ...props }) => (
  <textarea className={cn("min-h-16 w-full rounded-md border border-input bg-background px-3 py-2 text-base shadow-xs transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 md:text-sm dark:bg-white/4", className)} {...props} />
);
