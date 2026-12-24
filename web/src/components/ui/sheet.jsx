// shadcn/ui Sheet: a drawer from the left (phone navigation) or the right.
import { Dialog } from "radix-ui";
import { cn } from "@/lib/utils";

export const Sheet = Dialog.Root;
export const SheetTrigger = Dialog.Trigger;
export const SheetClose = Dialog.Close;
export const SheetTitle = Dialog.Title;
export const SheetContent = ({ side = "left", className, ...props }) => (
  <Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
    <Dialog.Content aria-describedby={undefined} className={cn("fixed inset-y-0 z-50 flex w-72 flex-col bg-sidebar shadow-lg outline-none", side === "left" ? "animate-slide-in left-0 border-r" : "animate-slide-in-right right-0 border-l", className)} {...props} />
  </Dialog.Portal>
);
