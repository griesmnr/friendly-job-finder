import { type AnchorHTMLAttributes, useEffect, useState } from "react";

/**
 * Deliberately not react-router (or any routing library): this app has
 * exactly two logged-out routes right now ("/" and "/connect-email"), both
 * static. A dependency that diffs route trees and manages nested layouts
 * would be solving a problem we don't have yet. This is ~20 lines built on
 * nothing but the History API; it's revisited the moment routes grow
 * nested params, guards, or code-splitting needs.
 */

/** Reads the current path and re-renders on both back/forward nav and in-app navigate() calls. */
export function usePathname(): string {
  const [pathname, setPathname] = useState(() => window.location.pathname);

  useEffect(() => {
    const onChange = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", onChange);
    window.addEventListener("pushstate", onChange);
    return () => {
      window.removeEventListener("popstate", onChange);
      window.removeEventListener("pushstate", onChange);
    };
  }, []);

  return pathname;
}

/** Pushes a new path onto history and notifies any mounted usePathname() hooks. */
export function navigate(path: string): void {
  window.history.pushState({}, "", path);
  window.dispatchEvent(new Event("pushstate"));
}

interface LinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  to: string;
}

/** A plain <a> (so it still works without JS, shows up as a real link, and is ctrl/cmd-clickable) that intercepts a plain left-click to navigate client-side instead of a full page reload. */
export function Link({ to, onClick, children, ...props }: LinkProps) {
  return (
    <a
      href={to}
      onClick={(event) => {
        onClick?.(event);
        const isModifiedClick =
          event.defaultPrevented ||
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey;
        if (isModifiedClick) return;
        event.preventDefault();
        navigate(to);
      }}
      {...props}
    >
      {children}
    </a>
  );
}
