// Copied from vercel/ai-elements@6a9d5b1822ffb10bba4bd97175f01edd7d8651cd
// (packages/shadcn-ui/lib/utils.ts). Owned code: edited freely, never re-synced.
import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
    return twMerge(clsx(inputs));
}