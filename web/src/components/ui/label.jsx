// shadcn/ui Label.
import { Label as LabelPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

export const Label = ({ className, ...props }) => <LabelPrimitive.Root className={cn("flex items-center gap-2 text-sm leading-none font-medium select-none", className)} {...props} />;
