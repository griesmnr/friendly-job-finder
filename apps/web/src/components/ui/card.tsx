import * as React from "react";

import { cn } from "@/lib/utils";

const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn("rounded-lg border bg-card text-card-foreground shadow-sm", className)}
      {...props}
    />
  ),
);
Card.displayName = "Card";

const CardHeader = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn("flex flex-col space-y-1.5 p-6", className)} {...props} />
  ),
);
CardHeader.displayName = "CardHeader";

/**
 * CardTitle renders a plain <div> on main, and still does by default here
 * -- it never carried heading semantics, so there is no heading-navigation
 * regression to worry about in this ticket (6a18ebe). Pass `htmlFor` to
 * render with the SAME className -- same cn() call either way, so the
 * resulting className string is guaranteed identical -- as a real
 * <label> instead, for the common case on a form page where a card's
 * title text IS the single field's label (e.g. PreferencesPage's
 * "Hide jobs paying under" card). Only call sites that opt in via a truthy
 * `htmlFor` are affected; every other CardTitle in the app keeps
 * rendering a <div>, unchanged.
 */
const CardTitle = React.forwardRef<
  HTMLDivElement | HTMLLabelElement,
  React.HTMLAttributes<HTMLDivElement> & { htmlFor?: string }
>(({ className, htmlFor, ...props }, ref) => {
  const sharedClassName = cn("text-2xl font-semibold leading-none tracking-tight", className);
  // Truthiness, not `!== undefined`: an empty string must fall back to
  // the <div> branch too, or `htmlFor=""` would render a <label>
  // pointing at nothing -- announcing nothing to a screen reader.
  if (htmlFor) {
    // `props` is typed against HTMLDivElement's event-handler generics
    // (e.g. onCopy: ClipboardEventHandler<HTMLDivElement>); every actual
    // call site only ever passes plain children/data-* props through
    // here, never a handler, so the cast is safe in practice even though
    // the div- and label- flavored HTMLAttributes types aren't otherwise
    // assignable to each other.
    //
    // `children` is pulled out and passed explicitly (not via the rest
    // spread below) so biome's a11y/noLabelWithoutControl can see this
    // label has text content -- it can't see through an opaque prop
    // spread, and would otherwise flag a false positive on every real
    // call site (which always does pass children).
    const { children, ...rest } = props;
    const labelProps = rest as unknown as React.LabelHTMLAttributes<HTMLLabelElement>;
    return (
      <label
        ref={ref as React.Ref<HTMLLabelElement>}
        htmlFor={htmlFor}
        className={sharedClassName}
        {...labelProps}
      >
        {children}
      </label>
    );
  }
  return <div ref={ref as React.Ref<HTMLDivElement>} className={sharedClassName} {...props} />;
});
CardTitle.displayName = "CardTitle";

const CardDescription = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn("text-sm text-muted-foreground", className)} {...props} />
  ),
);
CardDescription.displayName = "CardDescription";

const CardContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn("p-6 pt-0", className)} {...props} />
  ),
);
CardContent.displayName = "CardContent";

const CardFooter = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div ref={ref} className={cn("flex items-center p-6 pt-0", className)} {...props} />
  ),
);
CardFooter.displayName = "CardFooter";

export { Card, CardHeader, CardFooter, CardTitle, CardDescription, CardContent };
