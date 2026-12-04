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
 *   backlog          6.37             10.19
 *   needs_action      6.38              9.37
 *   applied           6.59              9.18
 *   heard_back        6.49             10.47
 *   interviewing      6.73             10.12
 *   offer              6.78              9.92
 *   rejected           6.68              8.85
 *   closed              8.06              8.30
 *
 * backlog/heard_back/interviewing were re-picked on 2026-12-04, replacing
 * the original lime/violet/amber set, after Nicole sampled the actual
 * rendered pixel colors of her previous tracker ("Claude Duet")'s status
 * legend and asked to adopt that palette for status categories: backlog ->
 * amber (a direct hue match for Claude Duet's sampled gold/tan, #caa569,
 * HSL hue 37 -- what was lime read as "bright green, almost putrid"
 * against this app's dark theme), heard_back -> green (Claude Duet's
 * sampled sage, #7dcd9a, hue 142, used for its merged "heard
 * back/interviewing" bucket). interviewing moved off amber (now
 * backlog's) to teal, continuing the green/heard_back -> emerald/offer
 * progression rather than colliding with it.
 *
 * `applied` was also tried as a port of Claude Duet's sampled near-white
 * swatch (#ede9e4) via the nearest neutral Tailwind family, stone --
 * but stone-100 (#f5f5f4) turned out perceptually indistinguishable from
 * this theme's own default/secondary slate-100 (#f1f5f9, see below),
 * caught by the exact distinctness test this comment already describes
 * for backlog, just hitting a different gray family. `applied` was kept
 * as sky rather than force a neutral port that fails that test: the
 * lesson generalizes past backlog specifically -- any very-light desaturated
 * gray-100 shade reads as close to slate-100 by this metric, almost
 * regardless of hue, so no gray family is a safe swap for "no status yet"
 * at this lightness. needs_action/offer/rejected/closed are unchanged:
 * Claude Duet's sampled equivalents for these were either already a close
 * match (needs_action's sampled coral, hue 12, sits close enough to this
 * app's existing orange, hue 25) or didn't translate to a usable swatch at
 * all (Claude Duet's "closed" sample is itself near-black/near-invisible),
 * so existing judgment calls were kept rather than forcing an unclear port.
 *
 * Hues were also chosen to be distinguishable from one another at a glance
 * (not just individually accessible): sky/emerald/rose/indigo from the
 * original four statuses, plus amber, orange, green and teal for the four
 * new ones -- spread around the color wheel rather than clustered, with
 * the one deliberate exception of orange/amber (hues 25/38, ~13 degrees
 * apart) and green/emerald/teal (hues 142/160/175, ~15-18 degrees apart
 * each) -- tight but still each individually distinct per the
 * pairwise-distance test in badge.test.tsx, and no tighter than the
 * orange/amber pairing this palette already shipped with before this
 * change.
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
 * rendered color) -- and exactly what ruled out stone for `applied` above.
 */
const badgeVariants = cva(
  "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap",
  {
    variants: {
      variant: {
        default: "bg-secondary text-secondary-foreground",
        backlog: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
        needs_action: "bg-orange-100 text-orange-800 dark:bg-orange-500/20 dark:text-orange-300",
        applied: "bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300",
        heard_back: "bg-green-100 text-green-800 dark:bg-green-500/20 dark:text-green-300",
        interviewing: "bg-teal-100 text-teal-800 dark:bg-teal-500/20 dark:text-teal-300",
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
