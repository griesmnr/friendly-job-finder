import type { ApplicationResponse } from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { APPLYBOT_HELD_SESSION_STREAM_URL, getApplyBotHeldSession } from "@/lib/api";
import { roleLabel } from "@/lib/unknownRole";

/**
 * THE SEEING (ticket f2c6c46, step 2 of the four Nicole approved on
 * 2027-01-01, epic 389767f).
 *
 * -----------------------------------------------------------------------
 * WHAT THIS IS FOR
 * -----------------------------------------------------------------------
 *
 * Nicole has not completed a single application through ApplyBot. Two
 * attempts, two honest stops -- an attestation under `submit_on_behalf`, and
 * a `prep_only` run that read a form, typed nothing and marked itself
 * `succeeded` ("it just sorta disappeared"). She chose the fix herself:
 * ApplyBot fills everything, **holds the live page open**, streams it to her
 * dashboard, and she presses submit herself.
 *
 * Step 1 built the hold. This is the part where she can look at it.
 *
 * -----------------------------------------------------------------------
 * WATCH ONLY, AND THE COPY SAYS SO
 * -----------------------------------------------------------------------
 *
 * There is no cursor, no keyboard and no click here: the frames come out of
 * the worker through a read-only interface (`HeldPageReader.screencast`),
 * and nothing in this component can send anything back. So the panel says
 * "watch only" in those words.
 *
 * **STEP 3 (THE CLICK) MUST CHANGE THAT SENTENCE IN THE SAME COMMIT THAT
 * MAKES IT FALSE.** It is the exact shape of failure CLAUDE.md's copy rule
 * exists for -- the preferences page once stated as fact that ApplyBot "does
 * not type anything into the page", and one policy edit made it a lie that
 * outlived the behaviour it described.
 *
 * And note what this panel does NOT claim: it does not say "nothing was sent
 * to the employer". That sentence is true today and step 3 could falsify it,
 * so it is left where it belongs -- on the job's own row, written per-cause
 * by `heldSessionEndReason` in apps/api/src/applybot/held-sessions.ts.
 *
 * -----------------------------------------------------------------------
 * WHEN THERE IS NOTHING TO SEE, WHICH IS MOST OF THE TIME
 * -----------------------------------------------------------------------
 *
 * Nothing renders at all unless ApplyBot is actually holding a page open:
 * not a reassuring empty box, not a "worker offline" strip. Nicole's stated
 * dislike of clutter applies here exactly -- "whenever a plybot queue is
 * empty, let's hide the whole red panel" -- and a machine with no jobs on it
 * having no worker running is the normal state, not news.
 *
 * The cases that DO strand her are the ones where she is already looking,
 * and those are handled inside the panel: the hold expiring while she
 * watches, and the worker going away mid-stream. Both get a sentence.
 *
 * -----------------------------------------------------------------------
 * CLOSING THE PANEL STOPS THE SCREENCAST
 * -----------------------------------------------------------------------
 *
 * Not by sending a "stop" message -- by closing the connection.
 * `EventSource.close()` drops the socket, the API's proxy aborts its upstream
 * fetch, the worker's response closes, and the worker stops the screencast.
 * There is nothing to remember to send, which is why unmounting is enough.
 * That matters because a held session occupies her ENTIRE ApplyBot queue
 * (at most one running job per user), so frames streaming to nobody are a
 * leak inside the one slot she has.
 */

/** How often the dashboard asks whether anything is held. */
const PRESENCE_POLL_MS = 4000;

/** How often the "time left" line reticks. */
const COUNTDOWN_TICK_MS = 1000;

export interface ApplyBotHeldSessionViewProps {
  /** For naming the application in human terms rather than by uuid. */
  applications: ApplicationResponse[];
  /**
   * Does this user have a `running` ApplyBot job right now? `null` until the
   * dashboard's queue read has answered once.
   *
   * THIS IS WHAT KEEPS AN IDLE DASHBOARD FROM POLLING, and it is exact
   * rather than a heuristic: **a held session IS a running job.** Step 1
   * chose "a job that has not finished" over "a context that escaped its
   * job" precisely so the row keeps saying `running`/`filling` while the
   * page is held (see apps/api/src/applybot/held-sessions.ts's header), so
   * `runningCount === 0` means nothing can be held, full stop.
   *
   * The same rule the queue strip uses, for the same reason this page gives
   * for its own poll: "a page that sits idle with a stable queue never
   * refetches at all".
   */
  hasRunningJob: boolean | null;
}

interface HeldSummary {
  jobId: string;
  applicationId: string;
  expiresAt: string;
  url: string;
  title: string;
}

interface LiveFrame {
  jpeg: string;
  width: number;
  height: number;
}

/**
 * How the live view ended, when it has.
 *
 *   "watching"    frames are arriving (or the first one is on its way).
 *   "ended"       the worker said the hold is over -- the `ended` event.
 *   "unavailable" the stream never opened: nothing is held any more, or the
 *                 worker is not reachable.
 *   "lost"        it was working and the connection dropped.
 */
type ViewState = "watching" | "ended" | "unavailable" | "lost";

/** "4:38", "0:09" -- or null once there is nothing left to count. */
function timeLeft(expiresAt: string, now: number): string | null {
  const remainingMs = Date.parse(expiresAt) - now;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return null;
  }
  const seconds = Math.floor(remainingMs / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function ApplyBotHeldSessionView({
  applications,
  hasRunningJob,
}: ApplyBotHeldSessionViewProps): JSX.Element | null {
  const [held, setHeld] = useState<HeldSummary | null>(null);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  // ---- IS ANYTHING HELD? A poll, because a held session has no durable
  // marker on the job row by design (step 1's argument: a durable `held` on
  // a row whose liveness dies with the worker process would LIE after a
  // SIGKILL, which is the "disappeared" defect in new clothes). The worker's
  // own registry is the only source of truth, and the API asks it.
  useEffect(() => {
    if (hasRunningJob !== true) {
      // Nothing is running, so nothing can be held -- see `hasRunningJob`.
      // `!== true` and not `!hasRunningJob`: `null` is "not known yet", and
      // an unknown must not be read as an answer in either direction.
      if (hasRunningJob === false) {
        setHeld(null);
      }
      return;
    }
    let cancelled = false;
    async function poll(): Promise<void> {
      const result = await getApplyBotHeldSession();
      if (cancelled) {
        return;
      }
      if (!result.ok) {
        // A failed poll is NOT evidence that nothing is held -- leave
        // whatever is on screen alone rather than yanking the panel away on
        // a hiccup. Same posture as the queue strip's failed-read branch.
        return;
      }
      if (result.data.held === null && !result.data.workerReachable) {
        // NEITHER IS A WORKER THAT DID NOT ANSWER, and this branch is a
        // review fix for a real bug rather than a precaution. A 200 carrying
        // `workerReachable: false` used to fall through to `setHeld(null)`,
        // which unmounted the panel and closed her EventSource mid-watch --
        // measured: one unreachable answer killed an open stream. The answer
        // is easy to provoke, not exotic: `lookupHeldSession` times out after
        // two seconds, and the worker's reply awaits `page.title()` against a
        // real employer page while Chromium is encoding frames at ~50fps.
        //
        // So an unreachable worker holds whatever is on screen, exactly as
        // the comment above promises. If the stream itself is really gone,
        // its own error path says so ("lost"), which is a truer sentence than
        // a panel that vanishes; and a hold that has genuinely ended still
        // clears, either on the next reachable answer or when the queue says
        // nothing is running (see `hasRunningJob`).
        return;
      }
      setHeld(result.data.held);
    }
    void poll();
    const timer = window.setInterval(() => void poll(), PRESENCE_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [hasRunningJob]);

  // The countdown ticks only while something is actually held, so an idle
  // dashboard runs no timer at all.
  useEffect(() => {
    if (held === null) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), COUNTDOWN_TICK_MS);
    return () => window.clearInterval(timer);
  }, [held]);

  // The panel cannot outlive the hold it is showing.
  useEffect(() => {
    if (held === null) {
      setOpen(false);
    }
  }, [held]);

  if (held === null) {
    return null;
  }

  const application = applications.find((candidate) => candidate.id === held.applicationId);
  const label =
    application === undefined
      ? "an application"
      : `${application.company} — ${roleLabel(application.role)}`;
  const remaining = timeLeft(held.expiresAt, now);

  return (
    <>
      <div
        data-testid="applybot-held-session-strip"
        className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3"
      >
        <p className="min-w-0 text-sm" data-testid="applybot-held-session-summary">
          <span className="font-medium">
            ApplyBot has filled {label} and is holding the page open.
          </span>{" "}
          <span className="text-muted-foreground">
            {remaining === null
              ? "It is closing now."
              : `The page closes in ${remaining} if nothing submits it.`}
          </span>
        </p>
        <Button
          type="button"
          size="sm"
          data-testid="applybot-held-session-open"
          onClick={() => setOpen(true)}
        >
          Look at the page
        </Button>
      </div>
      {open && (
        <HeldSessionPanel
          held={held}
          label={label}
          remaining={remaining}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

interface HeldSessionPanelProps {
  held: HeldSummary;
  label: string;
  remaining: string | null;
  onClose: () => void;
}

function HeldSessionPanel({ held, label, remaining, onClose }: HeldSessionPanelProps): JSX.Element {
  const titleId = useId();
  const [frame, setFrame] = useState<LiveFrame | null>(null);
  const [state, setState] = useState<ViewState>("watching");
  /**
   * Whether a frame has ever arrived, read from inside the EventSource's own
   * error handler -- which cannot see React state. It is what distinguishes
   * "this never opened" from "it was working and then dropped", and those
   * two get different sentences.
   */
  const sawFrame = useRef(false);

  useEffect(() => {
    sawFrame.current = false;
    const source = new EventSource(APPLYBOT_HELD_SESSION_STREAM_URL);

    source.addEventListener("frame", (event) => {
      try {
        const payload = JSON.parse((event as MessageEvent<string>).data) as {
          jpeg: string;
          w: number;
          h: number;
        };
        sawFrame.current = true;
        setFrame({ jpeg: payload.jpeg, width: payload.w, height: payload.h });
        setState("watching");
      } catch {
        // A malformed frame is a dropped frame, not a broken view: the next
        // repaint replaces it.
      }
    });

    source.addEventListener("ended", () => {
      // The hold is over while she is looking at it. Say so, and stop --
      // without the close, EventSource would reconnect and the view would
      // flicker between "ended" and "nothing to show".
      setState("ended");
      source.close();
    });

    source.onerror = () => {
      // CLOSE FIRST. EventSource reconnects on its own by default, which
      // against a 404 or a 503 means an endless retry loop against the API.
      source.close();
      setState(sawFrame.current ? "lost" : "unavailable");
    };

    // CLOSING THE VIEW STOPS THE SCREENCAST -- see this file's header. This
    // cleanup is the whole mechanism, so it must stay unconditional.
    return () => source.close();
  }, []);

  return (
    <div
      data-testid="applybot-held-session-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        // biome-ignore lint/a11y/useSemanticElements: same reasoning as JobDescriptionDialog -- a native <dialog> needs imperative showModal()/close() calls, which fits this conditional-render + click-outside pattern poorly; role + aria-modal + aria-labelledby reproduce the accessible contract directly.
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="applybot-held-session-panel"
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-lg border bg-card text-card-foreground shadow-lg"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b p-4">
          <div className="min-w-0">
            <h2 id={titleId} className="min-w-0 break-words text-lg font-semibold">
              {label}
            </h2>
            <p
              className="text-sm text-muted-foreground"
              data-testid="applybot-held-session-subhead"
            >
              {/*
                WATCH ONLY, in those words. Step 3 is the click, and the
                commit that adds it has to change this sentence -- see this
                file's header on why that is the costliest class of mistake
                on this project.
              */}
              Watch only for now — you can see the filled form here, but you can’t type or click in
              it yet.
              {remaining === null ? "" : ` The page closes in ${remaining}.`}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            data-testid="applybot-held-session-close"
            onClick={onClose}
          >
            Close
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted p-2">
          {state === "ended" ? (
            <p className="p-8 text-center text-sm" data-testid="applybot-held-session-ended">
              ApplyBot has closed the page it was holding open. The application’s own row says what
              happened.
            </p>
          ) : state === "unavailable" ? (
            <p className="p-8 text-center text-sm" data-testid="applybot-held-session-unavailable">
              ApplyBot isn’t holding this page open any more, so there’s nothing to show. It may
              have closed, or the worker may have restarted.
            </p>
          ) : state === "lost" ? (
            <p className="p-8 text-center text-sm" data-testid="applybot-held-session-lost">
              The live view stopped — ApplyBot’s browser is no longer reachable. Close this and
              reopen it to try again.
            </p>
          ) : frame === null ? (
            <p
              className="p-8 text-center text-sm text-muted-foreground"
              data-testid="applybot-held-session-connecting"
            >
              Opening the page ApplyBot is holding…
            </p>
          ) : (
            <img
              data-testid="applybot-held-session-frame"
              src={`data:image/jpeg;base64,${frame.jpeg}`}
              width={frame.width}
              height={frame.height}
              // The page as the employer's site is rendering it right now.
              // Intentionally not described beyond that: an alt text that
              // summarised the form's contents would be a second, stale
              // description of the thing next to it.
              alt={`Live view of the application page ApplyBot has open for ${label}`}
              className="h-auto max-w-full"
            />
          )}
        </div>

        {held.url === "" ? null : (
          <div className="border-t p-3">
            <p
              className="truncate text-xs text-muted-foreground"
              data-testid="applybot-held-session-url"
            >
              {held.url}
            </p>
          </div>
        )}
      </motion.div>
    </div>
  );
}
