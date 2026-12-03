import { type VariantProps, cva } from "class-variance-authority";
import type * as React from "react";

import { cn } from "@/lib/utils";

/**
 * Status-category colors beyond the base shadcn token set (which only
 * defines primary/secondary/muted/accent/destructive -- not enough
 * distinct hues for four application statuses). These use Tailwind's
 * built-in palette directly rather than new CSS variables: a narrower
 * change than extending the shared token set, and each variant still
 * carries a light/dark pair the way the token-based colors do.
 */
const badgeVariants = cva(
  "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap",
  {
    variants: {
      variant: {
        default: "bg-secondary text-secondary-foreground",
        applied: "bg-sky-100 text-sky-800 dark:bg-sky-500/20 dark:text-sky-300",
        interviewing: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
        offer: "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300",
        rejected: "bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-300",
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
