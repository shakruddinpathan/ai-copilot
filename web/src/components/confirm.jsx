// confirm(message, { title, confirmLabel, danger }) → Promise<boolean>: a shadcn/ui alert dialog. <Confirmer /> is mounted once, in app.jsx.
import { useEffect, useState } from "react";
import { AlertDialog } from "radix-ui";
import { Button } from "@/components/ui/button";

let show = null;
export const confirm = (message, opts = {}) => new Promise((resolve) => (show ? show({ message, title: "Are you sure?", confirmLabel: "Confirm", danger: true, ...opts, resolve }) : resolve(false)));

export function Confirmer() {
  const [q, setQ] = useState(null);
  useEffect(() => { show = setQ; return () => { show = null; }; }, []);
  const answer = (yes) => { q?.resolve(yes); setQ(null); };
  return (
    <AlertDialog.Root open={!!q} onOpenChange={(open) => { if (!open) answer(false); }}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <AlertDialog.Content className="animate-pop fixed top-1/2 left-1/2 z-50 grid w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl border bg-popover p-6 text-popover-foreground shadow-lg outline-none">
          <div className="grid gap-2"><AlertDialog.Title className="text-lg leading-tight font-semibold">{q?.title}</AlertDialog.Title><AlertDialog.Description className="text-sm text-muted-foreground">{q?.message}</AlertDialog.Description></div>
          <div className="flex justify-end gap-2">
            <AlertDialog.Cancel asChild><Button variant="outline">Cancel</Button></AlertDialog.Cancel>
            <Button variant={q?.danger ? "destructive" : "default"} onClick={() => answer(true)}>{q?.confirmLabel}</Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
