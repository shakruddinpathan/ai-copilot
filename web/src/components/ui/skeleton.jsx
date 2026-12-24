// shadcn/ui Skeleton.
import { cn } from "@/lib/utils";

export const Skeleton = ({ className, ...props }) => <div className={cn("animate-pulse rounded-md bg-accent", className)} {...props} />;
