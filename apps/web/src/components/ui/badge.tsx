import { type VariantProps, cva } from "class-variance-authority";
import type * as React from "react";

import { cn } from "@/lib/utils";

/**
 * Status-category colors beyond the base shadcn token set (which only
 * defines primary/secondary/muted/accent/destructive -- not enough
 * distinct hues for eight application statuses). These use Tailwind's
 * built-in palette directly rather than new CSS variables: a narrower
 * change than extending the shared token set, and each variant still
 * carries a light/dark pair the way the token-based colors do.
 *
 * All eight pairs are WCAG AA-verified for normal text (>= 4.5:1), not
 * eyeballed -- computed with the standard relative-luminance contrast
 * formula against the actual rendered colors: light mode's solid
 * `{color}-100`/`{color}-800` pair, and dark mode's `{color}-300` text
 * against the `{color}-500` fill blended at 20% alpha over the dark theme's
 * card background (hsl(222.2 84% 4.9%), apps/web/src/index.css's `.dark
 * --card`) -- the actual background the 20%-alpha fill composites onto.
 * Measured ratios (all comfortably above the 4.5:1 floor):
 *
 *   variant        light(100/800)   dark(blended-500/20% / 300)
 *   backlog          13.35             11.23
 *   needs_action      6.38              9.37
 *   applied           6.59              9.18
 *   heard_back         7.57              8.92
 *   interviewing       6.37             10.19
 *   offer              6.78              9.92
 *   rejected           6.68              8.85
 *   closed              8.06              8.30
 *
 * Hues were also chosen to be distinguishable from one another at a glance
 * (not just individually accessible): sky/amber/emerald/rose from the
 * original four statuses, plus slate (neutral gray, "not started"),
 * orange, violet and indigo for the four new ones -- spread around the
 * color wheel rather than clustered.
 */
const badgeVariants = cva(
  "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap",
  {
    variants: {
      variant: {
        default: "bg-secondary text-secondary-foreground",
        backlog: "bg-slate-100 text-slate-800 dark:bg-slate-500/20 dark:text-slate-300",
        needs_action: "bg-orange-100 text-orange-800 dark:bg-orange-500/20 dark:text-orange-300",
        applied: "bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300",
        heard_back: "bg-violet-100 text-violet-800 dark:bg-violet-500/20 dark:text-violet-300",
        interviewing: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
        offer: "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300",
        rejected: "bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300",
        closed: "bg-indigo-100 text-indigo-800 dark:bg-indigo-500/20 dark:text-indigo-300",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
