// shadcn/ui Card.
import { cn } from "@/lib/utils";

const part = (base, Tag = "div") => ({ className, ...props }) => <Tag className={cn(base, className)} {...props} />;
export const Card = part("flex flex-col gap-6 rounded-xl border bg-card py-6 text-card-foreground shadow-xs");
export const CardHeader = part("grid gap-1.5 px-6");
export const CardTitle = part("text-base leading-tight font-semibold", "h3");
export const CardDescription = part("text-sm text-muted-foreground", "p");
export const CardContent = part("px-6");
export const CardFooter = part("flex items-center px-6");
