import type { ApplicationResponse } from "@friendly-job-finder/shared";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  APPLYBOT_HELD_SESSION_STREAM_URL,
  getApplyBotHeldSession,
  submitApplyBotHeldSession,
} from "@/lib/api";

import { ApplyBotHeldSessionView } from "./ApplyBotHeldSessionView";

/**
 * TICKET f2c6c46, step 2 of epic 389767f -- the dashboard half of "she sees
 * the filled form".
 *
 * WHAT A FAKE EVENTSOURCE CAN AND CANNOT PROVE, said plainly so nobody reads
 * more into this file than is in it. jsdom has no `EventSource`, so these
 * tests install one. They therefore prove the COMPONENT's behaviour -- that a
 * frame event paints, that `ended` and a dropped connection each produce a
 * true sentence, and above all that closing the panel CLOSES THE CONNECTION,
 * which is the whole mechanism by which the screencast stops. They prove
 * nothing about the frames being real; that is
 * apps/api/test/applybot-held-session-stream.test.ts's job, and it does it by
 * decoding the JPEG.
 *
 * PRIVACY: every value here is invented.
 */

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return { ...actual, getApplyBotHeldSession: vi.fn(), submitApplyBotHeldSession: vi.fn() };
});

const mockPresence = vi.mocked(getApplyBotHeldSession);
const mockSubmit = vi.mocked(submitApplyBotHeldSession);

/** A controllable stand-in for the browser's EventSource. */
class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  onerror: (() => void) | null = null;
  closed = false;
  private readonly listeners = new Map<string, Array<(event: MessageEvent<string>) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: MessageEvent<string>) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  close(): void {
    this.closed = true;
  }

  /** Delivers one server-sent event to whatever the component registered. */
  emit(type: string, data: string): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener({ data } as MessageEvent<string>);
    }
  }

  fail(): void {
    this.onerror?.();
  }
}

function lastSource(): FakeEventSource {
  const source = FakeEventSource.instances.at(-1);
  if (source === undefined) {
    throw new Error("no EventSource was opened");
  }
  return source;
}

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function makeApplication(overrides: Partial<ApplicationResponse> = {}): ApplicationResponse {
  return {
    id: "app-1",
    company: "Example Co",
    role: "Staff Engineer",
    notes: null,
    jobUrl: "https://example.invalid/job",
    createdAt: "2026-12-01T00:00:00.000Z",
    currentStatus: "backlog",
    statusHistory: [],
    resumeScores: [],
    bestMatchScore: null,
    hasPosting: true,
    origin: "app",
    activeApplyBotJob: null,
    // Required on ApplicationResponse as of 843d8d9, which landed while this
    // branch was in flight. Vitest strips types, so an inline fixture missing
    // it keeps the whole web suite green and only `tsc` objects -- CLAUDE.md's
    // named hazard verbatim, and the reason the gate runs `build` and not just
    // the suites. Four other fixtures on main carry the same line.
    lastApplyBotOutcome: null,
    ...overrides,
  };
}

/** A held session expiring `seconds` from now. */
function heldFor(seconds: number, overrides: Record<string, unknown> = {}) {
  return {
    ok: true as const,
    data: {
      workerReachable: true,
      held: {
        jobId: "job-1",
        applicationId: "app-1",
        heldAt: new Date(Date.now()).toISOString(),
        expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
        url: "https://example.invalid/job/apply",
        title: "Apply — Staff Engineer",
        ...overrides,
      },
    },
  };
}

/** A tiny but genuinely-decodable 1x1 JPEG, base64. Invented content. */
const FRAME_JPEG =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==";

function frameEvent(): string {
  return JSON.stringify({ jpeg: FRAME_JPEG, w: 1280, h: 800 });
}

describe("ApplyBotHeldSessionView", () => {
  it("does not even ASK while no ApplyBot job is running", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    // `null` is "the queue read has not answered yet" and `false` is "nothing
    // is running". A held session IS a running job, so in neither case can
    // anything be held -- and an idle dashboard must not poll, which is the
    // same rule the queue strip follows.
    const idle = render(
      <ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={null} />,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockPresence).not.toHaveBeenCalled();
    expect(idle.container).toBeEmptyDOMElement();
    idle.unmount();

    const stopped = render(
      <ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={false} />,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mockPresence).not.toHaveBeenCalled();
    expect(stopped.container).toBeEmptyDOMElement();
  });

  it("drops the panel the moment the queue says nothing is running any more", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    const view = render(
      <ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />,
    );
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    const source = lastSource();

    view.rerender(
      <ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={false} />,
    );

    await waitFor(() => expect(screen.queryByTestId("applybot-held-session-strip")).toBeNull());
    expect(screen.queryByTestId("applybot-held-session-panel")).toBeNull();
    expect(source.closed).toBe(true);
  });

  it("renders NOTHING while nothing is held, even with the worker down", async () => {
    mockPresence.mockResolvedValue({ ok: true, data: { held: null, workerReachable: false } });
    const { container } = render(
      <ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />,
    );

    await waitFor(() => expect(mockPresence).toHaveBeenCalled());
    // An offline worker with nothing held is the ordinary state of a machine
    // with no jobs on it, not news -- see the component's header.
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByTestId("applybot-held-session-strip")).toBeNull();
    // And nothing opens a stream on its own.
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("renders NOTHING when the presence poll itself fails", async () => {
    mockPresence.mockResolvedValue({ ok: false, status: 500 });
    const { container } = render(
      <ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />,
    );

    await waitFor(() => expect(mockPresence).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("names the application and counts the page down while a session is held", async () => {
    mockPresence.mockResolvedValue(heldFor(278));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);

    const summary = await screen.findByTestId("applybot-held-session-summary");
    expect(summary.textContent).toContain(
      "ApplyBot has filled Example Co — Staff Engineer and is holding the page open.",
    );
    // 278s -> "4:38". The number she needs most is how long she has.
    expect(summary.textContent).toContain("The page closes in 4:3");
    expect(screen.getByTestId("applybot-held-session-open")).toBeTruthy();
    // Opening the STREAM is her gesture, not the page's: no socket until
    // she asks for one.
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("paints the frames she is sent, and says what she can and cannot do in the page", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);

    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    expect(screen.getByTestId("applybot-held-session-connecting")).toBeTruthy();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(lastSource().url).toBe(APPLYBOT_HELD_SESSION_STREAM_URL);

    // THE SENTENCE STEP 3 HAD TO REPLACE (ticket 35b79cd). Until her press
    // existed this said the view was watch-only and that she could not type
    // or click in it; both became false the moment Submit became pressable,
    // and both are now in `RETIRED_CLAIMS` in
    // ../../pages/ApplicationPreferencesPage.test.tsx, whose source scan
    // reads this file too.
    //
    // WHAT IS PINNED INSTEAD IS THE NARROW TRUTH, both halves of it: she
    // presses Submit, and Submit is ALL she can press. Dropping the second
    // half would leave the panel implying she can fix a field she can see is
    // wrong, which she cannot.
    const subhead = screen.getByTestId("applybot-held-session-subhead");
    expect(subhead.textContent).toMatch(/press Submit/);
    expect(subhead.textContent).toMatch(/Submit is the only thing this view can press/);
    expect(subhead.textContent).toMatch(/can.t type in the page itself/);
    expect(subhead.textContent).not.toContain("Watch only for now");

    act(() => {
      lastSource().emit("held", JSON.stringify({ jobId: "job-1" }));
      lastSource().emit("frame", frameEvent());
    });

    const image = (await screen.findByTestId("applybot-held-session-frame")) as HTMLImageElement;
    expect(image.getAttribute("src")).toBe(`data:image/jpeg;base64,${FRAME_JPEG}`);
    expect(image.getAttribute("width")).toBe("1280");
    expect(image.getAttribute("height")).toBe("800");
    expect(screen.queryByTestId("applybot-held-session-connecting")).toBeNull();
    // The page she is looking at is named, so she can tell which it is.
    expect(screen.getByTestId("applybot-held-session-url").textContent).toBe(
      "https://example.invalid/job/apply",
    );
  });

  it("replaces a painted frame with the next one", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));

    act(() => lastSource().emit("frame", JSON.stringify({ jpeg: "AAAA", w: 1280, h: 800 })));
    expect(
      (screen.getByTestId("applybot-held-session-frame") as HTMLImageElement).getAttribute("src"),
    ).toBe("data:image/jpeg;base64,AAAA");

    act(() => lastSource().emit("frame", JSON.stringify({ jpeg: "BBBB", w: 1280, h: 800 })));
    expect(
      (screen.getByTestId("applybot-held-session-frame") as HTMLImageElement).getAttribute("src"),
    ).toBe("data:image/jpeg;base64,BBBB");
  });

  it("CLOSES THE CONNECTION when she closes the panel -- which is what stops the screencast", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    act(() => lastSource().emit("frame", frameEvent()));
    const source = lastSource();
    expect(source.closed).toBe(false);

    fireEvent.click(screen.getByTestId("applybot-held-session-close"));

    await waitFor(() => expect(screen.queryByTestId("applybot-held-session-panel")).toBeNull());
    // Frames streaming to nobody run inside her only ApplyBot slot.
    expect(source.closed).toBe(true);
    // The strip is still there -- closing the view does not end the hold.
    expect(screen.getByTestId("applybot-held-session-strip")).toBeTruthy();
  });

  it("closes the connection when the whole view unmounts", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    const view = render(
      <ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />,
    );
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    const source = lastSource();

    view.unmount();

    expect(source.closed).toBe(true);
  });

  it("closes the connection when the backdrop is clicked", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    const source = lastSource();

    fireEvent.click(screen.getByTestId("applybot-held-session-backdrop"));

    await waitFor(() => expect(screen.queryByTestId("applybot-held-session-panel")).toBeNull());
    expect(source.closed).toBe(true);
  });

  it("tells her the hold ended when it ends while she is looking", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    act(() => lastSource().emit("frame", frameEvent()));

    act(() => lastSource().emit("ended", JSON.stringify({ jobId: "job-1" })));

    const ended = await screen.findByTestId("applybot-held-session-ended");
    expect(ended.textContent).toContain("ApplyBot has closed the page it was holding open.");
    // The per-cause sentence lives on the job's own row, not duplicated
    // here -- see the component header on why this panel makes no claim
    // about what did or did not reach the employer.
    expect(ended.textContent).toMatch(/own row says what happened/);
    expect(screen.queryByTestId("applybot-held-session-frame")).toBeNull();
    // Stopped, not reconnecting: EventSource retries by default, which
    // against an ended hold is an endless retry loop.
    expect(lastSource().closed).toBe(true);
  });

  it("says nothing is held when the stream never opens, and says the view dropped when it opened first", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);

    // (a) It never opened -- a 404 or a 503 from the API reaches EventSource
    // as an error before any frame.
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    act(() => lastSource().fail());
    expect((await screen.findByTestId("applybot-held-session-unavailable")).textContent).toContain(
      "ApplyBot isn’t holding this page open any more",
    );
    expect(lastSource().closed).toBe(true);

    // (b) It was working, then dropped. A DIFFERENT sentence, because
    // "nothing is held" would be a guess about something that demonstrably
    // was held a second ago.
    fireEvent.click(screen.getByTestId("applybot-held-session-close"));
    await waitFor(() => expect(screen.queryByTestId("applybot-held-session-panel")).toBeNull());
    fireEvent.click(screen.getByTestId("applybot-held-session-open"));
    act(() => lastSource().emit("frame", frameEvent()));
    act(() => lastSource().fail());
    expect((await screen.findByTestId("applybot-held-session-lost")).textContent).toContain(
      "ApplyBot’s browser is no longer reachable",
    );
  });

  it("does NOT close her panel because one poll found the worker unreachable", async () => {
    // A REAL BUG THE REVIEW FOUND, not a precaution. A 200 carrying
    // `workerReachable: false` used to fall through to `setHeld(null)`, which
    // unmounted the panel and closed her EventSource mid-watch -- and it
    // contradicted the component's own comment that a failed poll is not
    // evidence nothing is held. The answer is easy to provoke: the API's
    // lookup times out after two seconds while the worker's reply awaits
    // page.title() on a real employer page under a ~50fps encode.
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    act(() => lastSource().emit("frame", frameEvent()));
    const source = lastSource();

    mockPresence.mockResolvedValue({ ok: true, data: { held: null, workerReachable: false } });
    await waitFor(() => expect(mockPresence.mock.calls.length).toBeGreaterThan(1), {
      timeout: 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Still watching: the strip is there, the panel is there, the frame she
    // was looking at is there, and the connection was never closed.
    expect(screen.getByTestId("applybot-held-session-strip")).toBeTruthy();
    expect(screen.getByTestId("applybot-held-session-panel")).toBeTruthy();
    expect(screen.getByTestId("applybot-held-session-frame")).toBeTruthy();
    expect(source.closed).toBe(false);
  }, 20_000);

  it("takes the panel away when the hold disappears between polls", async () => {
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    const source = lastSource();

    mockPresence.mockResolvedValue({ ok: true, data: { held: null, workerReachable: true } });
    await waitFor(
      () => {
        expect(screen.queryByTestId("applybot-held-session-strip")).toBeNull();
      },
      { timeout: 10_000 },
    );
    expect(screen.queryByTestId("applybot-held-session-panel")).toBeNull();
    expect(source.closed).toBe(true);
  }, 15_000);

  // ======================================================================
  // HER PRESS (ticket 35b79cd, step 3). What this block can and cannot
  // prove, said as plainly as this file's header says it about frames: the
  // API call is mocked here, so these tests prove the COMPONENT's
  // behaviour -- that one press produces one call, that the wait has a
  // sentence, that every outcome renders a true one, and that a failed
  // request never says "try again". They prove nothing about a real
  // submission; that is apps/api/test/applybot-held-session-submit.test.ts's
  // job, and it does it by recording the POST the employer's form makes.
  // ======================================================================

  async function openPanelWithFrame(): Promise<void> {
    mockPresence.mockResolvedValue(heldFor(300));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);
    fireEvent.click(await screen.findByTestId("applybot-held-session-open"));
    act(() => lastSource().emit("frame", frameEvent()));
  }

  it("presses Submit ONCE, however many times the button is clicked", async () => {
    // THE FIELD THAT BURNS AN APPLICATION. `submit_attempted_at` is
    // write-once and a row past the boundary is unrecoverable by Nicole's
    // own decision; three of her applications are already stuck there. The
    // server refuses a second press three independent ways, and this is the
    // first: the UI must not even ASK twice.
    let settle:
      | ((value: { ok: true; data: { outcome: "submitted"; reason: null } }) => void)
      | undefined;
    mockSubmit.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve as typeof settle;
      }) as ReturnType<typeof submitApplyBotHeldSession>,
    );
    await openPanelWithFrame();

    const button = screen.getByTestId("applybot-held-session-submit");
    fireEvent.click(button);
    // Three more, including two before React has re-rendered the disabled
    // state -- a double-click, or an impatient person.
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByTestId("applybot-held-session-press-outcome")).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId("applybot-held-session-close"));

    expect(mockSubmit).toHaveBeenCalledTimes(1);

    // AND THE WAIT HAS A SENTENCE, because the server does not answer until
    // the employer has -- tens of seconds, not a blink.
    const waiting = screen.getByTestId("applybot-held-session-press-outcome").textContent ?? "";
    expect(waiting).toContain("waiting for the employer to answer");
    expect(waiting).toMatch(/don.t close this/);
    // And she cannot close it out from under the answer.
    expect((screen.getByTestId("applybot-held-session-close") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByTestId("applybot-held-session-panel")).toBeTruthy();

    act(() => settle?.({ ok: true, data: { outcome: "submitted", reason: null } }));
    await waitFor(() =>
      expect(screen.getByTestId("applybot-held-session-press-outcome").textContent).toContain(
        "Submitted.",
      ),
    );
    // The button is gone as an offer, and pressing anything else cannot
    // produce a second call.
    expect(screen.queryByTestId("applybot-held-session-submit")).toBeNull();
    expect(mockSubmit).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "unresolved" as const,
      "Submit was pressed, and ApplyBot could not establish that the application went through.",
      "Submit was pressed, and ApplyBot could not establish",
    ],
    [
      "refused" as const,
      "ApplyBot no longer had hold of this application when you pressed Submit, so it did not press anything. Nothing was sent to the employer.",
      "Nothing was sent to the employer",
    ],
    [
      "gone" as const,
      "ApplyBot is not holding that page open any more, so nothing was sent to the employer.",
      "nothing was sent to the employer",
    ],
  ])("renders the server's own sentence for outcome=%s", async (outcome, reason, expected) => {
    // THE SERVER'S SENTENCE AND NOT A LOCAL PARAPHRASE. Only the server
    // knows which side of the click the outcome was decided on, and design
    // §5.4 forbids implying "nothing was sent" on the wrong side of it --
    // so the component renders what it was given rather than inventing a
    // second description of the same event.
    mockSubmit.mockResolvedValue({ ok: true, data: { outcome, reason } });
    await openPanelWithFrame();

    fireEvent.click(screen.getByTestId("applybot-held-session-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("applybot-held-session-press-outcome").textContent).toContain(
        expected,
      ),
    );
  });

  it("says to check the row -- never to try again -- when the request itself fails", async () => {
    // THE MOST EXPENSIVE WRONG SENTENCE THIS PRODUCT COULD SHOW. A failed
    // request is not evidence that nothing was sent: the press crosses the
    // submit boundary inside the worker and runs to its verdict whatever
    // happens to this connection. "Try again" would invite a second
    // application to a real employer.
    mockSubmit.mockResolvedValue({ ok: false, status: 503 });
    await openPanelWithFrame();

    fireEvent.click(screen.getByTestId("applybot-held-session-submit"));
    const outcome = await screen.findByTestId("applybot-held-session-press-outcome");
    expect(outcome.textContent).toMatch(/ApplyBot didn.t answer/);
    expect(outcome.textContent).toMatch(/Check this application.s own row/);
    expect(outcome.textContent).not.toMatch(/try again/i);
    expect(screen.queryByTestId("applybot-held-session-submit")).toBeNull();
  });

  it("keeps the answer on screen when her own press ends the hold", async () => {
    // THE DEFECT THIS IS THE GUARD AGAINST, and it is the obvious one: a
    // successful press RELEASES the held session, so the very next presence
    // poll answers `held: null` -- which unmounts the panel. The one thing
    // she pressed a button to find out would flash past and be gone, and
    // the only place left to read it would be a row she has not been told
    // to look at.
    mockSubmit.mockResolvedValue({ ok: true, data: { outcome: "submitted", reason: null } });
    await openPanelWithFrame();

    fireEvent.click(screen.getByTestId("applybot-held-session-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("applybot-held-session-press-outcome").textContent).toContain(
        "Submitted.",
      ),
    );

    // The hold is over, which is exactly what her press was for.
    mockPresence.mockResolvedValue({ ok: true, data: { held: null, workerReachable: true } });
    await waitFor(() => expect(mockPresence.mock.calls.length).toBeGreaterThan(1), {
      timeout: 10_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.getByTestId("applybot-held-session-panel")).toBeTruthy();
    expect(screen.getByTestId("applybot-held-session-press-outcome").textContent).toContain(
      "Submitted.",
    );
    // AND THE LAST FRAME STAYS -- on a clean submit that is the employer's
    // own confirmation page, which is the best evidence this feature ever
    // produces.
    expect(screen.getByTestId("applybot-held-session-frame")).toBeTruthy();

    // Closing it takes the strip with it, rather than leaving a strip that
    // claims ApplyBot is still holding a page open.
    fireEvent.click(screen.getByTestId("applybot-held-session-close"));
    await waitFor(() => expect(screen.queryByTestId("applybot-held-session-strip")).toBeNull());
  }, 20_000);

  it("does not offer Submit once the live view has ended or dropped", async () => {
    // Nothing to press: `ended` means the hold was released, and a dropped
    // view cannot see the page at all. Offering the button there would send
    // her press to a 404 and teach her the button is unreliable.
    mockSubmit.mockResolvedValue({ ok: true, data: { outcome: "submitted", reason: null } });
    await openPanelWithFrame();
    expect((screen.getByTestId("applybot-held-session-submit") as HTMLButtonElement).disabled).toBe(
      false,
    );

    act(() => lastSource().emit("ended", JSON.stringify({ jobId: "job-1" })));
    await waitFor(() =>
      expect(
        (screen.getByTestId("applybot-held-session-submit") as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    fireEvent.click(screen.getByTestId("applybot-held-session-submit"));
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it("falls back to a neutral label when the application is not in the list", async () => {
    mockPresence.mockResolvedValue(heldFor(300, { applicationId: "app-not-loaded" }));
    render(<ApplyBotHeldSessionView applications={[makeApplication()]} hasRunningJob={true} />);

    const summary = await screen.findByTestId("applybot-held-session-summary");
    // Never a raw uuid, and never a confident name for a row we do not have.
    expect(summary.textContent).toContain("ApplyBot has filled an application");
    expect(summary.textContent).not.toContain("app-not-loaded");
  });
});
