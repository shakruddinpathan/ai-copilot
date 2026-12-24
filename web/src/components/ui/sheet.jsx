// shadcn/ui Sheet: a drawer from the left (phone navigation).
import { Dialog } from "radix-ui";
import { cn } from "@/lib/utils";

export const Sheet = Dialog.Root;
export const SheetTrigger = Dialog.Trigger;
export const SheetTitle = Dialog.Title;
export const SheetContent = ({ className, ...props }) => (
  <Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
    <Dialog.Content aria-describedby={undefined} className={cn("animate-slide-in fixed inset-y-0 left-0 z-50 flex w-72 flex-col border-r bg-sidebar shadow-lg outline-none", className)} {...props} />
  </Dialog.Portal>
);
