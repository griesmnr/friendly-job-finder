import "@testing-library/jest-dom/vitest";

/**
 * Take `requestAnimationFrame` away from jsdom and drive it from a timer the
 * fake clock can never own (ticket bfd78bd).
 *
 * THE BUG THIS FIXES. A test that installs fake timers, mounts a Framer
 * Motion component and advances the clock used to kill the animation
 * frameloop for every LATER test in the same file. Any `<motion.div
 * initial={{ opacity: 0 }} animate={{ opacity: 1 }}>` mounted afterwards sat
 * at `opacity: 0` forever, and because `toBeVisible()` is the only common
 * matcher that reads computed opacity, the only failures were
 * `toBeVisible()` assertions -- at any distance downstream, with the element
 * otherwise perfectly present and correct. The victims in DashboardPage were
 * 5 and 7 tests away from the fake-timer test that poisoned them, which is
 * why this read as CPU contention for so long.
 *
 * THE MECHANISM, two latches that both stick:
 *
 * 1. jsdom (`browser/Window.js`) only runs animation frames while at least
 *    one is outstanding: the first `requestAnimationFrame` starts a single
 *    `setInterval(..., 1000/60)` driver, and the interval is cleared again
 *    once the last callback has run. If the driver interval happens to be
 *    (re-)created while vitest's fake clock is installed, it is a FAKE
 *    interval -- and `vi.useRealTimers()` uninstalls the clock, discarding
 *    it. jsdom's own `numberOfOngoingAnimationFrameCallbacks` never returns
 *    to 0, so its `=== 1` re-arm branch never fires again: animation frames
 *    are dead for the rest of the file.
 * 2. Framer Motion's frameloop is a module singleton that captures
 *    `requestAnimationFrame` once, at import, and guards re-scheduling with a
 *    private `runNextFrame` flag (`frameloop/batcher.mjs`). That flag is
 *    cleared only by a batch actually running. With the frame it scheduled
 *    discarded by (1), `runNextFrame` stays `true`, so `wake()` is never
 *    called again and no further batch is ever scheduled.
 *
 * WHY THIS LAYER. Neither latch is reachable from outside. `runNextFrame`
 * lives in a closure with no reset exported, and jsdom's frame counter is
 * module-private too -- so "reset Framer's frameloop in a global afterEach"
 * cannot be written, and would not be enough anyway, because (1) breaks every
 * other rAF consumer in the file as well. `MotionGlobalConfig.skipAnimations`
 * does not help either: skipped animations still apply their final keyframe
 * through `frame.update()`, i.e. through the same dead loop. Replacing rAF
 * itself removes jsdom's conditional driver entirely and hands Framer a
 * scheduler at import time that no clock install/uninstall can touch, so
 * neither latch can be set in the first place.
 *
 * Note this must stay in the setup file: it has to run before any test module
 * imports framer-motion, because framer-motion binds whatever
 * `requestAnimationFrame` it finds at import and never looks at the global
 * again. A per-file fix would be too late, and the next file would rediscover
 * the bug.
 *
 * WHAT THIS LAYER DOES NOT DO, stated because the intuitive guess is the
 * exact opposite. A test that opts into `vi.useFakeTimers({ toFake:
 * ["requestAnimationFrame"] })` does NOT put the fake clock back in charge of
 * Framer's frames and CANNOT re-create latch (2). Framer bound the scheduler
 * installed below at import and never reads the global again (same reason
 * this has to live in the setup file), so faking the global rAF reaches every
 * other consumer and never reaches Framer. The real footgun is the reverse
 * one: because the fake clock cannot drive Framer's frameloop at all,
 * `vi.advanceTimersByTime` will not move a Framer animation forward no matter
 * how far it is advanced. Drive those with real frames -- `await waitFor(...)`
 * -- not with the clock.
 */
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
const realNow = globalThis.performance.now.bind(globalThis.performance);

/** Matches jsdom's own animation-frame cadence. */
const FRAME_INTERVAL_MS = 1000 / 60;

const pendingFrames = new Map<number, ReturnType<typeof realSetTimeout>>();
let nextFrameHandle = 0;

globalThis.requestAnimationFrame = (callback: FrameRequestCallback): number => {
  const handle = ++nextFrameHandle;
  pendingFrames.set(
    handle,
    realSetTimeout(() => {
      pendingFrames.delete(handle);
      callback(realNow());
    }, FRAME_INTERVAL_MS),
  );
  return handle;
};

globalThis.cancelAnimationFrame = (handle: number): void => {
  const timer = pendingFrames.get(handle);
  if (timer === undefined) return;
  realClearTimeout(timer);
  pendingFrames.delete(handle);
};
