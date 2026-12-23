import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import * as React from "react";

import { cn } from "@/lib/utils";

/**
 * Standard shadcn/ui wrapper around @radix-ui/react-tooltip (added by
 * ticket 9f87110, approved by Nicole in that ticket's comment 9efd827 --
 * see this repo's one other Radix dependency, @radix-ui/react-slot, in
 * button.tsx).
 *
 * Radix's own Trigger already does the accessibility work this ticket
 * cares about, with no extra wiring needed here:
 *   - `TooltipTrigger`'s `onFocus` calls the same open handler as pointer
 *     hover (not the hover-delay path), so keyboard focus reveals the
 *     content immediately.
 *   - `TooltipTrigger` sets `aria-describedby` on the trigger element
 *     itself, pointing at the content's id, whenever the tooltip is open
 *     -- by hover OR by focus. A screen reader on the button announces the
 *     description without a pointer ever entering the picture.
 */
const TooltipProvider = TooltipPrimitive.Provider;
const Tooltip = TooltipPrimitive.Root;
const TooltipTrigger = TooltipPrimitive.Trigger;

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 6, ...props }, ref) => (
  <TooltipPrimitive.Content
    ref={ref}
    sideOffset={sideOffset}
    className={cn(
      "z-50 max-w-xs rounded-md border border-border bg-popover px-3 py-1.5 text-sm text-popover-foreground shadow-md",
      className,
    )}
    {...props}
  />
));
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
