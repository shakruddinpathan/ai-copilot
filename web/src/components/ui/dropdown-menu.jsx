// shadcn/ui DropdownMenu (the parts the panel uses).
import { DropdownMenu as Menu } from "radix-ui";
import { cn } from "@/lib/utils";

export const DropdownMenu = Menu.Root;
export const DropdownMenuTrigger = Menu.Trigger;
export const DropdownMenuContent = ({ className, sideOffset = 6, ...props }) => (
  <Menu.Portal><Menu.Content sideOffset={sideOffset} className={cn("animate-pop z-50 min-w-40 overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md", className)} {...props} /></Menu.Portal>
);
export const DropdownMenuLabel = ({ className, ...props }) => <Menu.Label className={cn("px-2 py-1.5 text-sm font-medium", className)} {...props} />;
export const DropdownMenuSeparator = ({ className, ...props }) => <Menu.Separator className={cn("-mx-1 my-1 h-px bg-border", className)} {...props} />;
export const DropdownMenuItem = ({ className, ...props }) => (
  <Menu.Item className={cn("flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none select-none focus:bg-accent focus:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground", className)} {...props} />
);
