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
 * becomes an empty `<div />`. See ticket 9f4da16 (fixed by commit
 * 6d1d223) for a real instance of exactly this throw (`resumeScores.length`
 * in ResumeScoreBars.tsx) reaching all the way up and taking out a test's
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
 * What this DOES catch, beyond the obvious case of a component's own
 * function body throwing synchronously while React builds the tree:
 * errors thrown from that same subtree's `useEffect` and
 * `useLayoutEffect` bodies also reach this boundary. React treats a throw
 * during the commit phase the same as a render-phase throw and routes it
 * to the nearest boundary above the component that threw
 * (`captureCommitPhaseError`) -- this is not an edge case this
 * implementation happens to handle, it is documented React behavior.
 * Verified empirically against this exact component on React 18.3.1: a
 * child whose `useEffect` throws, and a child whose `useLayoutEffect`
 * throws, both trip this boundary's fallback and its `componentDidCatch`,
 * exactly like a render-phase throw does.
 *
 * What this does NOT catch (React's own documented limits on error
 * boundaries, not a gap specific to this implementation):
 *  - Errors in event handlers (e.g. a row's own onClick) -- confirmed
 *    empirically alongside the effect cases above: an onClick that throws
 *    does not trip this boundary, does not log via `componentDidCatch`,
 *    and leaves the clicked element exactly as it was. These are ordinary
 *    JS exceptions in a callback invoked by the browser, not by React
 *    while it is building or committing a tree -- wrap anything that can
 *    throw in an event handler in its own try/catch.
 *  - Errors in asynchronous code (`setTimeout` callbacks, promise
 *    rejections, a `fetch` callback) -- same reason: that code runs on its
 *    own turn of the event loop, outside any render or commit React is
 *    actively performing, so there is no render for React to decline to
 *    commit and no commit for it to roll back.
 *  - Errors thrown during server-side rendering, and errors thrown in the
 *    boundary's own `render` (here, trivial by construction -- it only
 *    ever returns `fallback` or `children`).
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
