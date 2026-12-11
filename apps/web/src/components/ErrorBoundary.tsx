import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * Generic per-subtree render error boundary (ticket 60ddc47).
 *
 * Why this exists: a single bad field in one application's data (e.g. the
 * API and the deployed web bundle briefly disagreeing about a response
 * shape -- exactly the condition a friends-scale app on cheap hosting with
 * no staged rollout will hit) can throw during render deep inside one
 * dashboard row. With NO boundary anywhere, React unmounts the entire root
 * on an uncaught render error -- the whole dashboard, search box and all,
 * becomes an empty `<div />`. See ticket 9f4da16/6d1d223 for a real
 * instance of exactly this throw (`resumeScores.length` in
 * ResumeScoreBars.tsx) reaching all the way up and taking out a test's
 * entire render.
 *
 * This is deliberately a small, local, hand-written class component, not a
 * hook (React has no hook-based way to catch render errors -- only
 * `static getDerivedStateFromError` and `componentDidCatch`, both
 * class-only lifecycle methods) and not a new dependency (nothing here
 * needs more than React itself provides).
 *
 * Renders `children` directly -- NOT wrapped in any extra DOM element --
 * on the happy path, so mounting this around a subtree changes NOTHING
 * about that subtree's rendered output: no wrapper `div`, not even a
 * `display: contents` one, sits between this boundary's parent and
 * `children`'s own root node. See DashboardPage.tsx's call site for how
 * this keeps the per-row list geometry byte-identical.
 *
 * What this does NOT catch (React's own documented limits on error
 * boundaries, not a gap specific to this implementation):
 *  - Errors in event handlers (e.g. a row's own onClick) -- those are
 *    ordinary JS exceptions in a callback, not a render-phase throw, and
 *    are entirely unrelated to this mechanism.
 *  - Errors in asynchronous code (`setTimeout`, promise rejections, a
 *    `fetch` callback) -- same reason; by the time that code runs, the
 *    render that would have been "wrapped" has already committed.
 *  - Errors in effects that run AFTER commit (`useEffect`/`useLayoutEffect`
 *    bodies) -- these run after React has already committed the tree this
 *    boundary covers, outside the render phase this class component's
 *    lifecycle methods observe.
 *  - Errors thrown during server-side rendering, and errors thrown in the
 *    boundary's own `render` (here, trivial by construction -- it only
 *    ever returns `fallback` or `children`).
 * Only a genuine render-phase throw -- a component's own function body (or
 * something it calls synchronously during render) throwing while building
 * the tree -- is caught.
 *
 * No automatic recovery: once a given mounted instance catches an error,
 * it keeps rendering `fallback` for the rest of its lifetime, even if a
 * later re-render would have passed non-throwing `children` (same default
 * behavior as React's own documented error boundary pattern). A full
 * remount -- e.g. this element's `key` changing -- is what resets it,
 * which callers get for free wherever they already key this per list item
 * (see DashboardPage.tsx).
 */
interface ErrorBoundaryProps {
  children: ReactNode;
  fallback: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    // No error-reporting service is wired up for this app yet (ticket
    // scope explicitly excludes adding one) -- the console is the only
    // place this is recorded, so it carries the full error plus React's
    // component stack (errorInfo.componentStack), not just a message.
    console.error("ErrorBoundary caught a render error:", error, errorInfo.componentStack);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}
