// shadcn/ui Table: scrolls sideways inside its own frame on small screens ("relative" keeps sr-only labels inside it too).
import { cn } from "@/lib/utils";

export const Table = ({ className, ...props }) => <div className="relative overflow-x-auto rounded-lg border"><table className={cn("w-full text-sm", className)} {...props} /></div>;
export const TableHeader = ({ className, ...props }) => <thead className={cn("bg-muted/55 [&_tr]:border-b", className)} {...props} />;
export const TableBody = ({ className, ...props }) => <tbody className={cn("[&>tr:last-child]:border-0", className)} {...props} />;
export const TableRow = ({ className, ...props }) => <tr className={cn("border-b transition-colors hover:bg-muted/40", className)} {...props} />;
export const TableHead = ({ className, ...props }) => <th scope="col" className={cn("h-10 px-3 text-left align-middle text-[13px] font-medium whitespace-nowrap text-muted-foreground", className)} {...props} />;
export const TableCell = ({ className, ...props }) => <td className={cn("px-3 py-3 align-middle", className)} {...props} />;
