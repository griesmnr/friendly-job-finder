import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { motion } from "framer-motion";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Harness regression test for ticket bfd78bd: a fake-timer test must not be
 * able to kill the animation frameloop for the tests that follow it.
 *
 * Without the `requestAnimationFrame` replacement in `src/test/setup.ts`, the
 * third test below fails deterministically -- the `<motion.div>` is mounted,
 * connected, unhidden and `visibility: visible`, but sits at `opacity: 0`
 * forever, and `toBeVisible()` is the only common matcher that reads opacity.
 * In the real world the victims were 5 and 7 tests downstream of the
 * fake-timer test, with no visible connection between them. See the long
 * comment in `src/test/setup.ts` for the two latches that stick.
 *
 * THE ORDERING BELOW IS THE REPRODUCTION, and every step of it is load-bearing
 * against the unfixed harness:
 *
 *   1. the first test runs an entry animation to completion on real timers and
 *      then waits, so that the frameloop goes quiet and jsdom tears down its
 *      animation-frame driver interval -- zero frames outstanding;
 *   2. the second test waits once more on REAL time first (React unmounting
 *      the previous tree in `afterEach` schedules a frame of its own, and that
 *      frame has to land before the fake clock arrives, or jsdom's existing
 *      real interval survives and nothing breaks), then installs the fake
 *      clock and mounts. That mount is what makes jsdom create its driver
 *      interval ON THE FAKE CLOCK;
 *   3. `vi.useRealTimers()` discards that interval with a frame still
 *      outstanding, and nothing ever re-arms it.
 *
 * Measured against the unfixed harness: after step 3 not one further animation
 * frame is requested or run for the remainder of the file.
 */

/** Captured before any test can install a fake clock. */
const realSetTimeout = setTimeout;
const waitOnRealTime = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

/** Mirrors DashboardPage's own header wrapper, the original victim. */
function EntryAnimation({ label }: { label: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
    >
      <span data-testid={label}>{label}</span>
    </motion.div>
  );
}

afterEach(() => {
  cleanup();
});

describe("Framer Motion's frameloop survives a fake-to-real timer handoff (ticket bfd78bd)", () => {
  it("runs an entry animation to completion on real timers, then goes quiet", async () => {
    render(<EntryAnimation label="before" />);
    await waitFor(() => {
      expect(screen.getByTestId("before")).toBeVisible();
    });
    await waitOnRealTime(500);
    expect(screen.getByTestId("before").parentElement).toHaveStyle({ opacity: "1" });
  });

  it("mounts a motion component under fake timers and advances the clock a long way", async () => {
    // Let the previous test's unmount frame land, so there is genuinely no
    // animation frame outstanding when the fake clock takes over (step 2).
    await waitOnRealTime(100);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<EntryAnimation label="during" />);
      await vi.advanceTimersByTimeAsync(5500);
      expect(screen.getByTestId("during")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still drives a later entry animation to opacity 1 on real timers -- the assertion a wedged frameloop fails", async () => {
    render(<EntryAnimation label="after" />);
    await waitFor(
      () => {
        expect(screen.getByTestId("after")).toBeVisible();
      },
      { timeout: 1500 },
    );
  });
});
