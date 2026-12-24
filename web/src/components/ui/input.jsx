// shadcn/ui Input. 16px on phones, so iOS doesn't zoom into a focused field.
import { cn } from "@/lib/utils";

export const Input = ({ className, type = "text", ...props }) => (
  <input type={type} className={cn("h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 text-base shadow-xs transition-[color,box-shadow] outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger aria-invalid:ring-danger/20 md:text-sm dark:bg-white/4", className)} {...props} />
);
