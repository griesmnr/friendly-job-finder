import { type AnchorHTMLAttributes, useEffect, useState } from "react";

/**
 * Deliberately not react-router (or any routing library): this app has
 * exactly two routes right now -- "/" (the splash page, logged out) and
 * "/dashboard" (auth-gated). A dependency that diffs route trees and
 * manages nested layouts
 * would be solving a problem we don't have yet. This is ~20 lines built on
 * nothing but the History API; it's revisited the moment routes grow
 * nested params, guards, or code-splitting needs.
 *
 * Updated for the dashboard ticket (the first auth-gated route): navigate()
 * now takes an optional { replace: true }, closing the "no replace-
 * navigation" gap called out above. An unauthenticated visit to /dashboard
 * has to redirect to "/" -- pushing a new history entry for that redirect
 * would leave "/dashboard" sitting in history, so Back from the splash page
 * would land back on /dashboard and immediately bounce again (a back-button
 * loop). Replacing collapses the redirect into the entry that triggered it
 * instead. Still not addressed: route params, and unknown paths still
 * silently fall back to the splash page instead of a real 404 -- neither is
 * needed by the dashboard route, so both stay deferred.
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

interface NavigateOptions {
  /**
   * Replace the current history entry instead of pushing a new one. Use
   * this for a redirect the user did not ask for (e.g. an auth gate
   * bouncing a signed-out visitor away from a protected route) so it
   * doesn't leave the protected URL as a Back-able history entry.
   */
  replace?: boolean;
}

/** Pushes (or replaces) a path onto history and notifies any mounted usePathname() hooks. */
export function navigate(path: string, options?: NavigateOptions): void {
  if (options?.replace) {
    window.history.replaceState({}, "", path);
  } else {
    window.history.pushState({}, "", path);
  }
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
