// Small building blocks the pages share: title, form field, number card, disclosure, loading placeholder.
import { ChevronRight } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export const PageHeader = ({ title, children }) => <div className="mb-6"><h2 className="text-2xl font-semibold">{title}</h2><p className="mt-1 max-w-2xl text-muted-foreground">{children}</p></div>;
export const Hint = ({ className, ...props }) => <div className={cn("text-[13px] text-muted-foreground", className)} {...props} />;
export const Field = ({ id, label, hint, className, children }) => <div className={cn("grid content-start gap-2", className)}><Label htmlFor={id}>{label}</Label>{children}{hint && <Hint>{hint}</Hint>}</div>;
export const Stat = ({ label, value, hint }) => <Card className="gap-1 p-5"><div className="text-sm font-medium text-muted-foreground">{label}</div><div className="text-[26px] leading-tight font-semibold tracking-tight tabular-nums">{value}</div>{hint && <div className="text-xs text-muted-foreground">{hint}</div>}</Card>;
export const Loading = () => <div className="grid gap-3" aria-busy="true" aria-label="Loading"><Skeleton className="h-14" /><Skeleton className="h-44" /><Skeleton className="h-28" /></div>;
export const Disclosure = ({ summary, className, children, ...props }) => (
  <details className={cn("group", className)} {...props}>
    <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"><ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" aria-hidden="true" />{summary}</summary>
    {children}
  </details>
);
