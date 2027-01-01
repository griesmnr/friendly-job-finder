import type {
  ApplicationResponse,
  ApplyBotHeldSessionSubmitOutcome,
} from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  APPLYBOT_HELD_SESSION_STREAM_URL,
  getApplyBotHeldSession,
  submitApplyBotHeldSession,
} from "@/lib/api";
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
 * AND SHE PRESSES SUBMIT HERE (ticket 35b79cd, step 3)
 * -----------------------------------------------------------------------
 *
 * **THE COPY IN THIS PANEL CHANGED IN THE SAME COMMIT THAT MADE THE OLD
 * COPY FALSE, WHICH IS WHAT STEP 2 SAID HAD TO HAPPEN.** What stood here
 * was: "There is no cursor, no keyboard and no click here ... So the panel
 * says 'watch only' in those words. **STEP 3 (THE CLICK) MUST CHANGE THAT
 * SENTENCE IN THE SAME COMMIT THAT MAKES IT FALSE.** It is the exact shape
 * of failure CLAUDE.md's copy rule exists for -- the preferences page once
 * stated as fact that ApplyBot 'does not type anything into the page', and
 * one policy edit made it a lie that outlived the behaviour it described."
 *
 * So: the retired sentence is in `RETIRED_CLAIMS` in
 * ../../pages/ApplicationPreferencesPage.test.tsx, whose source scan reads
 * every shipped file under `apps/web/src` including this one, and it cannot
 * come back anywhere a user can read it.
 *
 * WHAT IS TRUE NOW, AND IT IS A NARROW THING: there is exactly ONE control
 * in this panel that reaches the page, and it presses the submit button
 * ApplyBot already located. There is still no cursor, no keyboard, no
 * coordinates and no way to type -- see
 * `HeldPageReader.submitOnUserRequest` in
 * apps/api/src/applybot/held-sessions.ts for why only-the-submit-control
 * was chosen over relaying her mouse, and for what that narrowness costs
 * her on an awkward posting. The copy says exactly that, because "you can
 * press Submit and nothing else" is both the truth and the thing she needs
 * to know before she looks at the form.
 *
 * AND THE PANEL STILL DOES NOT CLAIM "nothing was sent to the employer" --
 * which step 2 left out on the grounds that step 3 could falsify it, and
 * step 3 did. The sentence now belongs to whichever thing actually knows:
 * `heldSessionEndReason` on a hold nobody pressed, and §5.4's own verdict
 * on one she did.
 *
 * -----------------------------------------------------------------------
 * WHAT A PRESS COSTS IF IT GOES WRONG, which is why this component is
 * careful in ways a button normally is not
 * -----------------------------------------------------------------------
 *
 * `submit_attempted_at` is write-once and a row past the submit boundary is
 * unrecoverable by Nicole's own decision (`8d6db9b`); three of her
 * applications are already stuck there, burned by a submit-time bot check
 * (ticket af267d5). So: the button disables itself the instant it is
 * pressed, the panel refuses to close while a press is in flight, a press
 * whose REQUEST fails says "check the row", never "try again", and there is
 * no retry anywhere in this file. The server refuses a second press three
 * different ways regardless; none of that is a reason for the UI to invite
 * one.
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

/**
 * HER PRESS OF SUBMIT, as this component has to render it (ticket 35b79cd).
 *
 *   "idle"        she has not pressed it. The button is offered.
 *   "sending"     pressed, and the employer has not answered yet. This can
 *                 genuinely take tens of seconds -- the server waits for
 *                 design §5.4's observation before replying -- so it is a
 *                 state with its own sentence rather than a spinner.
 *   "done"        the server answered. `outcome` is which of the five, and
 *                 `reason` is its sentence where it has one.
 *   "unreachable" the REQUEST failed. Deliberately NOT "it did not submit":
 *                 the press crosses the boundary in the worker and runs to
 *                 its verdict whatever happens to the connection, so the
 *                 only honest instruction is to go and read the row.
 */
type PressState =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "done"; outcome: ApplyBotHeldSessionSubmitOutcome; reason: string | null }
  | { kind: "unreachable" };

/**
 * WHAT SHE IS TOLD HER PRESS DID. One sentence per outcome, and each one
 * says whether anything reached the employer, because that is the only
 * question she has.
 *
 * NOTE WHICH ONES ARE ALLOWED TO SAY "nothing was sent": exactly the two
 * that are decided BEFORE the control is pressed. Design §5.4 is explicit
 * that there is no "definitely not submitted" afterwards -- an edge can
 * answer 502 over an origin that stored the application perfectly -- so
 * `unresolved` must not imply one, and neither may any sentence this
 * component invents around it.
 */
function pressSentence(outcome: ApplyBotHeldSessionSubmitOutcome, reason: string | null): string {
  switch (outcome) {
    case "submitted":
      return "Submitted. The employer's system confirmed it.";
    case "already_pressed":
      return "Submit has already been pressed for this application. ApplyBot never presses it twice.";
    default:
      // `unresolved`, `refused` and `gone` all arrive with the server's own
      // sentence, which is the one that knows what happened; the fallback
      // exists only so a body with no reason in it still reads as something
      // rather than as an empty box.
      return (
        reason ??
        "ApplyBot could not tell what happened. This application's own row says what it saw."
      );
  }
}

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
  const [press, setPress] = useState<PressState>({ kind: "idle" });
  /**
   * Has Submit been pressed for this hold? Read from inside the presence
   * poll, which cannot see React state -- the same reason `sawFrame` below
   * is a ref.
   *
   * IT IS WHAT STOPS THE ANSWER BEING TAKEN OFF HER SCREEN. A successful
   * press RELEASES the held session, so the very next poll answers `held:
   * null`, which used to unmount the panel -- meaning the one thing she
   * pressed a button to find out would flash past and be gone. After a
   * press, the hold ending is the EXPECTED result of what she did, not news
   * about it, so the poll stops changing what is on screen and she closes
   * the panel herself.
   */
  const pressedRef = useRef(false);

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
      if (pressedRef.current) {
        // SHE HAS PRESSED SUBMIT. See `pressedRef`: from here the hold is
        // expected to end, and the panel is showing her the answer.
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

  // The panel cannot outlive the hold it is showing. (After a press the hold
  // does not end as far as THIS component is concerned -- the poll above
  // stops reporting it -- so this still only fires for a hold that really
  // went away under a viewer who pressed nothing.)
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

  /**
   * SHE PRESSED SUBMIT. The one irreversible gesture in this product.
   *
   * GUARDED AT THE FRONT rather than only by the disabled button: a
   * double-press that arrives before React has re-rendered, or a second tab,
   * must not produce two requests. The server refuses a second press three
   * independent ways (the session's at-most-once, the `filling -> submitting`
   * phase step, and the write-once trigger), and this is simply the first
   * place to stop inviting it.
   *
   * NO CATCH AND NO RETRY. `submitApplyBotHeldSession` never throws -- a
   * failed request comes back as `{ ok: false }` -- and a failure becomes
   * "go and read the row", because the press may well have happened.
   */
  async function pressSubmit(): Promise<void> {
    if (pressedRef.current) {
      return;
    }
    pressedRef.current = true;
    setPress({ kind: "sending" });
    const result = await submitApplyBotHeldSession();
    setPress(
      result.ok
        ? { kind: "done", outcome: result.data.outcome, reason: result.data.reason }
        : { kind: "unreachable" },
    );
  }

  /**
   * Closing the panel. After a press the hold is over, so the strip goes
   * with the panel rather than being left behind claiming ApplyBot is still
   * holding a page open -- which it is not, and which she could not act on
   * if it were.
   */
  function closePanel(): void {
    setOpen(false);
    if (pressedRef.current) {
      pressedRef.current = false;
      setPress({ kind: "idle" });
      setHeld(null);
    }
  }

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
          press={press}
          onSubmit={pressSubmit}
          onClose={closePanel}
        />
      )}
    </>
  );
}

interface HeldSessionPanelProps {
  held: HeldSummary;
  label: string;
  remaining: string | null;
  press: PressState;
  onSubmit: () => void;
  onClose: () => void;
}

function HeldSessionPanel({
  held,
  label,
  remaining,
  press,
  onSubmit,
  onClose,
}: HeldSessionPanelProps): JSX.Element {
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
      // NOT CLOSEABLE MID-PRESS (ticket 35b79cd), and this is the one place
      // a modal's usual courtesy is wrong: a stray backdrop click or Escape
      // while the employer is being waited on would take away the only
      // place the answer is going to appear, for a press that has already
      // crossed the submit boundary and cannot be taken back.
      onClick={() => {
        if (press.kind !== "sending") onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && press.kind !== "sending") onClose();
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
                THE SENTENCE STEP 3 HAD TO REPLACE. The old one said the
                view was watch-only and that she could not type or click in
                it, which stopped being true the moment Submit below became
                pressable; it is in `RETIRED_CLAIMS` now and cannot come
                back. See this file's header.

                WHAT THIS ONE CLAIMS, AND IT IS CHECKED AGAINST THE CODE:
                she can press Submit and nothing else. There is no typing
                here because there is no method that types, and the press
                goes to the submit control ApplyBot already located rather
                than to wherever a cursor is -- so "Submit is the only thing
                this view can press" is a property of the server's surface,
                not a promise this component is making on its own behalf.
              */}
              Check what ApplyBot filled in, then press Submit — it won’t send this for you. Submit
              is the only thing this view can press; you can’t type in the page itself.
              {remaining === null ? "" : ` The page closes in ${remaining}.`}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            data-testid="applybot-held-session-close"
            disabled={press.kind === "sending"}
            onClick={onClose}
          >
            Close
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-muted p-2">
          {/*
            ONCE SHE HAS PRESSED, THE LAST FRAME STAYS (ticket 35b79cd). A
            successful press releases the hold, so the stream's `ended`
            arrives moments later and would otherwise replace the picture --
            including, on a clean submit, the employer's own confirmation
            page, which is the single most useful thing this feature ever
            puts on her screen. The outcome sentence below says what
            happened; this keeps the evidence for it.
          */}
          {press.kind !== "idle" && frame !== null ? (
            <img
              data-testid="applybot-held-session-frame"
              src={`data:image/jpeg;base64,${frame.jpeg}`}
              width={frame.width}
              height={frame.height}
              alt={`Live view of the application page ApplyBot has open for ${label}`}
              className="h-auto max-w-full"
            />
          ) : state === "ended" ? (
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

        {/*
          THE ONE CONTROL THAT REACHES THE PAGE. Its own footer rather than a
          corner of the header, because it is the thing she opened this panel
          to do and because nothing else in this product is irreversible.
        */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t p-3">
          <p
            className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
            data-testid="applybot-held-session-url"
          >
            {held.url}
          </p>
          {press.kind === "idle" ? (
            <Button
              type="button"
              size="sm"
              className="shrink-0"
              data-testid="applybot-held-session-submit"
              // DISABLED ONCE THE LIVE VIEW IS OVER, because by then there is
              // nothing left to press: `ended` means the hold was released,
              // and `unavailable`/`lost` mean this view cannot see the page
              // any more. Pressing into any of those would reach a 404 at
              // best -- and the honest thing is not to offer it.
              disabled={state !== "watching"}
              onClick={onSubmit}
            >
              Submit this application
            </Button>
          ) : (
            <Button type="button" size="sm" className="shrink-0" disabled>
              {press.kind === "sending" ? "Sending…" : "Submit pressed"}
            </Button>
          )}
        </div>
        {press.kind === "idle" ? null : (
          <div className="border-t p-3">
            <p className="text-sm" data-testid="applybot-held-session-press-outcome">
              {press.kind === "sending"
                ? // THE WAIT IS REAL AND IS HERS TO UNDERSTAND: the server
                  // does not answer until the employer's own response has
                  // been observed, which design §5.4 bounds at about twenty
                  // seconds and which is why this is a sentence and not a
                  // spinner.
                  "Pressing Submit and waiting for the employer to answer. This can take up to a minute — don’t close this."
                : press.kind === "unreachable"
                  ? // NOT "it did not submit". The press crosses the submit
                    // boundary inside the worker and runs to its verdict
                    // whatever happens to this request, so "try again" would
                    // be the single most expensive wrong instruction this
                    // product could give.
                    "ApplyBot didn’t answer. Check this application’s own row before doing anything else — it won’t press Submit a second time."
                  : pressSentence(press.outcome, press.reason)}
            </p>
          </div>
        )}
      </motion.div>
    </div>
  );
}
