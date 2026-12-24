// shadcn/ui Alert, with the panel's four tones. An error is announced at once, the others politely.
import { cva } from "class-variance-authority";
import { cn } from "@/lib/utils";

const alertVariants = cva("rounded-lg border px-3.5 py-3 text-[13px] leading-normal", {
  variants: { tone: {
    danger: "border-danger/25 bg-danger/6 text-danger",
    success: "border-success/25 bg-success/6 text-success",
    warning: "border-warning/25 bg-warning/6 text-warning",
    info: "border-info/25 bg-info/6 text-info",
  } },
  defaultVariants: { tone: "info" },
});
export const Alert = ({ className, tone, ...props }) => <div role={tone === "danger" ? "alert" : "status"} className={cn(alertVariants({ tone }), className)} {...props} />;
