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
 *   backlog          6.52              10.95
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
 * original four statuses, plus lime, orange, violet and indigo for the
 * four new ones -- spread around the color wheel rather than clustered.
 *
 * `backlog` is deliberately NOT slate/gray (an earlier version of this
 * variant used it): this theme's `default` variant (`bg-secondary
 * text-secondary-foreground`, used for "no status yet") resolves to
 * literally the slate scale -- `--secondary`'s light value (hsl(210 40%
 * 96.1%)) is `#f1f5f9`, Tailwind's own `slate-100`, and its dark value
 * (hsl(217.2 32.6% 17.5%)) is `#1e293b`, Tailwind's own `slate-800` --
 * confirmed by computing both as hex, not by eye. A `backlog` badge built
 * from slate would have been visually indistinguishable from "no status
 * yet" despite having a different CSS class name, which is exactly the
 * bug a className-uniqueness test cannot catch (different class, same
 * rendered color). `lime` was picked to replace it because its hue (~90
 * degrees) sits farthest from every other variant's hue below, including
 * the achromatic default/secondary token.
 */
const badgeVariants = cva(
  "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap",
  {
    variants: {
      variant: {
        default: "bg-secondary text-secondary-foreground",
        backlog: "bg-lime-100 text-lime-800 dark:bg-lime-500/20 dark:text-lime-300",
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
