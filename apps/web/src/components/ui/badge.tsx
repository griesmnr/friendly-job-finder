import { type VariantProps, cva } from "class-variance-authority";
import type * as React from "react";

import { STATUS_DOT_CLASS } from "@/components/dashboard/statusVisuals";
import { cn } from "@/lib/utils";

/**
 * Badge is a neutral `bg-secondary text-secondary-foreground` pill, full
 * stop -- for every variant, including the eight status ones. What used
 * to distinguish a status variant was its own colored background wash
 * (`bg-{hue}-100`/`dark:bg-{hue}-500/20`); as of 2026-12-04 it's a small
 * solid-colored square rendered before the label instead, and the pill
 * itself stays neutral.
 *
 * This isn't a style preference -- it's matching Claude Duet's actual
 * legend structure pixel-for-pixel, after two earlier passes (re-hue
 * Tailwind colors, then re-hue ALL of them, closer to Claude Duet's
 * samples) still read as "not even remotely the same" to Nicole. Pixel-
 * sampling Claude Duet's own legend (not just its badge-equivalent
 * swatches) showed why: every one of its pills is a plain dark neutral
 * background with ONE small solid-color square icon and plain light
 * text -- the color never touches the pill's background or text at all.
 * This app's Badge was coloring the whole pill (background wash + colored
 * text) for every status, which is a structurally different look no hue
 * choice could have fixed.
 *
 * The dot colors themselves (STATUS_DOT_CLASS, in
 * apps/web/src/components/dashboard/statusVisuals.ts) are literal hex
 * values pixel-sampled from that same legend, not named Tailwind colors --
 * see that file for the exact samples and the two necessary exceptions
 * (interviewing/offer, which Claude Duet doesn't have as separate
 * categories).
 */
const badgeVariants = cva(
  "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap bg-secondary text-secondary-foreground",
  {
    variants: {
      variant: {
        default: "",
        backlog: "",
        needs_action: "",
        applied: "",
        heard_back: "",
        interviewing: "",
        offer: "",
        rejected: "",
        closed: "",
        not_interested: "",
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

function Badge({ className, variant, children, ...props }: BadgeProps) {
  const dotClass = variant && variant !== "default" ? STATUS_DOT_CLASS[variant] : null;
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props}>
      {dotClass ? (
        <span
          aria-hidden="true"
          data-testid="status-dot"
          className={cn("h-2 w-2 shrink-0 rounded-[2px]", dotClass)}
        />
      ) : null}
      {children}
    </span>
  );
}

export { Badge, badgeVariants };
