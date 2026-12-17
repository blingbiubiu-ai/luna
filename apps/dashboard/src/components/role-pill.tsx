import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type RolePillTone = "owner" | "admin" | "neutral" | "danger" | "info" | "outline";

const TONES: Record<RolePillTone, string> = {
  owner: "bg-amber-500/15 font-medium text-amber-800 dark:text-amber-300",
  admin: "bg-emerald-500/15 font-medium text-emerald-700 dark:text-emerald-300",
  neutral: "bg-muted text-muted-foreground",
  danger: "bg-destructive/15 font-medium text-destructive",
  info: "bg-secondary font-medium text-secondary-foreground",
  outline: "border text-muted-foreground",
};

/** A small rounded label for a role or status; one palette for accounts, teams and members. */
export function RolePill({ tone = "neutral", children, className }: { readonly tone?: RolePillTone; readonly children: ReactNode; readonly className?: string }) {
  return <span className={cn("inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs", TONES[tone], className)}>{children}</span>;
}
