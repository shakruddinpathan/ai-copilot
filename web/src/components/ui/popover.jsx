// shadcn/ui Popover.
import { Popover as PopoverPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

export const Popover = PopoverPrimitive.Root;
export const PopoverTrigger = PopoverPrimitive.Trigger;
export const PopoverContent = ({ className, sideOffset = 6, ...props }) => (
  <PopoverPrimitive.Portal><PopoverPrimitive.Content sideOffset={sideOffset} collisionPadding={12} className={cn("animate-pop z-50 w-72 rounded-md border bg-popover p-4 text-sm text-popover-foreground shadow-md outline-none", className)} {...props} /></PopoverPrimitive.Portal>
);
