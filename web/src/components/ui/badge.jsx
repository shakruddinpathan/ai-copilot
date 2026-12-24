// shadcn/ui Badge, with the panel's status tones (a coloured dot, except the plain one).
import { cva } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva("inline-flex h-5.5 w-fit shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs font-medium whitespace-nowrap", {
  variants: { tone: {
    plain: "border-transparent bg-secondary text-secondary-foreground",
    success: "border-success/25 bg-success/8 text-success",
    warning: "border-warning/25 bg-warning/8 text-warning",
    danger: "border-danger/25 bg-danger/8 text-danger",
    info: "border-info/25 bg-info/8 text-info",
  } },
  defaultVariants: { tone: "plain" },
});
export const Badge = ({ className, tone = "plain", children, ...props }) => (
  <span className={cn(badgeVariants({ tone }), className)} {...props}>{tone !== "plain" && <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />}{children}</span>
);
