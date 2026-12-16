import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ErrorBoundary } from "./ErrorBoundary.tsx";

afterEach(() => {
  cleanup();
});

/** Throws unconditionally during render -- never actually returns. */
function Thrower(): never {
  throw new Error("boom from Thrower");
}

describe("ErrorBoundary", () => {
  // The critical one: DashboardPage.tsx's own comment claims mounting this
  // around a row introduces "zero new DOM nodes" into application-list's
  // flex layout. That claim has no coverage anywhere else -- a later
  // refactor that wraps `children` in, say, `<div className="contents">`
  // would keep every other test in this app green while quietly breaking
  // application-list's row geometry. Guard it directly by comparing actual
  // rendered innerHTML, not by reasoning about the source.
  it("renders children with no extra DOM element interposed -- happy-path markup is byte-identical to the unwrapped children", () => {
    const children = (
      <div data-testid="child-root">
        <span>hello</span>
      </div>
    );

    const direct = render(children);
    const directHtml = direct.container.innerHTML;
    direct.unmount();

    const wrapped = render(
      <ErrorBoundary fallback={<div>fallback, not exercised here</div>}>{children}</ErrorBoundary>,
    );

    expect(wrapped.container.innerHTML).toBe(directHtml);
  });

  it("renders the fallback when a child throws during render, instead of letting the throw propagate", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <ErrorBoundary fallback={<div data-testid="fallback">this card couldn't be displayed</div>}>
        <Thrower />
      </ErrorBoundary>,
    );

    expect(screen.getByTestId("fallback")).toBeInTheDocument();

    errorSpy.mockRestore();
  });

  // The ticket's acceptance criteria require the real error be "logged
  // with enough detail to debug, not swallowed silently." Asserting only
  // `toHaveBeenCalled()` on a console.error spy is satisfied by React's
  // OWN dev-mode error logging regardless of whether this boundary logs
  // anything at all -- proven by temporarily renaming componentDidCatch to
  // dead_componentDidCatch in ErrorBoundary.tsx: that assertion still
  // passed. Pinning the exact call this boundary itself makes is what
  // actually exercises componentDidCatch.
  it("logs the real error via its own componentDidCatch, with the error and component stack, not just React's dev-mode noise", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(
      <ErrorBoundary fallback={<div>fallback</div>}>
        <Thrower />
      </ErrorBoundary>,
    );

    expect(errorSpy).toHaveBeenCalledWith(
      "ErrorBoundary caught a render error:",
      expect.any(Error),
      expect.anything(),
    );

    errorSpy.mockRestore();
  });

  it("does not auto-recover once tripped -- a later re-render with non-throwing children still shows the fallback", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { rerender } = render(
      <ErrorBoundary fallback={<div data-testid="fallback">this card couldn't be displayed</div>}>
        <Thrower />
      </ErrorBoundary>,
    );

    expect(screen.getByTestId("fallback")).toBeInTheDocument();

    // Same ErrorBoundary element position (no `key` change), non-throwing
    // children this time -- same instance, no remount. Per the component's
    // own doc comment, a tripped instance keeps rendering `fallback` for
    // the rest of its lifetime; only a remount (a `key` change) resets it.
    rerender(
      <ErrorBoundary fallback={<div data-testid="fallback">this card couldn't be displayed</div>}>
        <div data-testid="recovered">no longer throwing</div>
      </ErrorBoundary>,
    );

    expect(screen.getByTestId("fallback")).toBeInTheDocument();
    expect(screen.queryByTestId("recovered")).not.toBeInTheDocument();

    errorSpy.mockRestore();
  });
});
