import type { ApplicationStatus } from "@friendly-job-finder/shared";

/**
 * Solid fill color per status, used for the dashboard's status-summary bar.
 *
 * Deliberately the SAME hue family as each status's Badge variant in
 * apps/web/src/components/ui/badge.tsx (amber/orange/sky/green/teal/
 * emerald/rose/indigo) -- matched hue, not matched shade. The badge uses a
 * pastel wash (`{color}-100`/`{color}-800`, or the `{color}-500/20` dark
 * pair) because it sits under running text and has to clear a contrast
 * floor; a summary-bar segment is a small decorative fill with no text on
 * top of it, so it can use the fully-saturated `{color}-500` directly
 * without failing any contrast check -- there's no text to contrast
 * against.
 */
export const STATUS_BAR_COLOR: Record<ApplicationStatus, string> = {
  backlog: "bg-amber-500",
  needs_action: "bg-orange-500",
  applied: "bg-sky-500",
  heard_back: "bg-green-500",
  interviewing: "bg-teal-500",
  offer: "bg-emerald-500",
  rejected: "bg-rose-500",
  closed: "bg-indigo-500",
};
