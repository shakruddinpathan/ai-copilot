// cn(): joins class names; a later Tailwind class wins over an earlier one (shadcn/ui helper).
import { clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export const cn = (...inputs) => twMerge(clsx(inputs));
