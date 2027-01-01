import type { Page } from "playwright";

// --------------------------------------------------------------------------
// A BROWSER SESSION THAT OUTLIVES THE FILL STEP (ticket 26e06fe, step 1 of
// the four Nicole approved on 2027-01-01, epic 389767f).
//
// HER DECISION, which is the whole reason this file exists: ApplyBot fills
// everything, then **holds the live page open** and streams it to her
// dashboard so she can press submit herself. She chose that after an evening
// in which both existing modes dead-ended -- `submit_on_behalf` stopped at an
// attestation, and `prep_only` read a form, typed nothing and marked itself
// `succeeded`: "it just sorta disappeared."
//
// THE FACT THAT MADE THIS THE FOUNDATION. ./browser-job.ts closes the job's
// context in a `finally` the moment `onPageReady` returns, so "fill
// everything and stop before submit" used to fill a page that then
// evaporated. There was nothing left for her to click.
//
// HOW THE HOLD IS IMPLEMENTED, AND WHY IT IS THE BORING WAY. A held session
// is not a context that escaped its job -- it is a job that has not finished.
// `hold()` below returns a promise that does not resolve until the session is
// released, and the worker awaits it from inside `onPageReady`. So the
// context, the page and the job's own egress proxy all stay open for exactly
// the reason they were ever open: the job is still running.
//
// Everything that already makes a running job safe therefore keeps working,
// unchanged and unweakened:
//
//   - the row stays `running` / `filling`, which the
//     `applybot_jobs_one_active_per_application` index counts as active, so
//     the user cannot queue a second job for that application while one is
//     held;
//   - the worker's heartbeat keeps beating, so the recovery sweep does not
//     declare a held session abandoned while it is genuinely being held;
//   - `submit_attempted_at` stays NULL, because `stepPhase` is never called
//     toward a boundary phase on this path -- the write-once trigger is not
//     touched, let alone routed around;
//   - and when the worker process dies, the heartbeat stops and the sweep
//     requeues the row exactly as it does for any other pre-submit crash.
//
// THE ALTERNATIVE WAS TO HAND THE CONTEXT OUT and tear it down from
// somewhere else. That would have meant a second owner for the context, a
// second owner for the proxy, and a row whose status no longer described
// what the worker was doing -- three new ways to leak a Chromium, for no
// gain over "the job has not finished yet", which is true anyway.
//
// TWO CONSEQUENCES OF THE HOLD WORTH KNOWING BEFORE YOU DEBUG THEM.
//
//   1. The job's egress proxy stays up for the whole hold, which is what
//      keeps the held page filtered -- but `runBrowserJob` checks
//      `proxy.blocked` AFTER `onPageReady` returns, so a page that reaches
//      for a private address while it sits idle fails the job with
//      `SsrfBlockedError` instead of recording the release's own sentence.
//      That is the filter doing its job and the right outcome; it is just
//      not the message the release would have written.
//
//   2. Nothing outside this process can release a session. A user who
//      cancels, or an operator who wants the slot back, reaches the API,
//      and the API is a different process (see ../applybot/worker.ts's
//      header). The TTL is the backstop for every such case today, and a
//      transport between the two is step 2's to design.
//
// NOTHING HERE TYPES, CLICKS OR SUBMITS ANYTHING. The page is exposed only
// through `HeldPageReader`, which can read FIVE things and write none; the
// `Page` itself is deliberately private to this module. Step 3 (the click)
// is the ticket that has to widen that surface, and widening it is then a
// visible, reviewable act rather than something it inherits by default --
// the same posture as `stepPhase` being private so `'submitting'` is
// reachable only through `beginApplyJobSubmit`.
//
// FIVE, NOT FOUR, AS OF STEP 2 (ticket f2c6c46) -- and that widening is the
// act this paragraph said it would be. `read.screencast()` is the fifth, and
// it is a READ: it streams JPEG frames of whatever the page is already
// showing and accepts nothing back. The CDP session it needs is created
// here, used for exactly three commands (`Page.startScreencast`,
// `Page.screencastFrameAck`, `Page.stopScreencast`) and never handed out, so
// no caller can send a CDP command of its own -- which matters because the
// CDP protocol that carries screencast frames also carries
// `Input.dispatchMouseEvent`. Handing a caller the session instead of the
// frames would have given step 3's capability away by accident. Step 3 still
// has to add a named, reviewable method, and the key-list assertion in
// test/applybot-held-session.test.ts will make it say so out loud.
//
// SIX AS OF STEP 3 (ticket 35b79cd), AND THE SIXTH IS NOT A READ. The
// paragraph above promised that widening this surface would be "a visible,
// reviewable act rather than something it inherits by default", and
// `read.submitOnUserRequest()` is that act: it is the only thing in this
// module that can cause anything to happen to the page, it exists because
// NICOLE PRESSES IT, and the key-list assertion in
// test/applybot-held-session.test.ts now reads six names instead of five so
// that no reviewer can miss it.
//
// **THE LINE THIS MODULE DRAWS, AND IT IS THE WHOLE OF STEP 3: the click is
// HERS.** Three runs against three employers on 2027-01-01 all failed
// identically at a bot check invoked AT SUBMIT TIME (ticket af267d5), which
// is a check a human can satisfy and ApplyBot cannot and must never try to.
// So this module does not choose to submit and has nothing that decides
// when to: `submitOnUserRequest` does nothing at all unless something calls
// it, its only production caller is one HTTP route that requires her own
// session cookie (../applybot/worker-control.ts -> ./routes.ts), and what it
// actually performs is supplied by the holder
// (`HoldSessionInput.submitOnUserRequest`) rather than written here. There
// is no timer, no retry, no "if she has not pressed it by now" anywhere in
// this file, and a reviewer should treat the appearance of one as the
// defect this paragraph exists to name.
//
// WHY NOT A GENERAL `click(x, y)`, which is the design call step 3 was asked
// to argue rather than default. See `HeldPageReader.submitOnUserRequest`'s
// own comment for the argument and for what the narrow version costs.
// --------------------------------------------------------------------------

/**
 * How long a filled page is held open waiting for the user, by default.
 *
 * THE ARGUMENT FOR FIVE MINUTES, since picking a number without one is how
 * this ends up at an hour.
 *
 * What a hold COSTS is the bound that matters, and it is bigger than "a
 * worker slot". `claimNextApplyJob`'s predicate already refuses to claim a
 * job for a user who has a `running` one -- at most one running job per user,
 * by design -- so a held session stalls that user's ENTIRE queue for as long
 * as it is held, not just one of the worker's two slots. For Nicole, who is
 * the only user, a held session means ApplyBot does nothing else at all.
 *
 * That cost is not as bad as it sounds, because it is ALIGNED with the
 * feature: the point of holding is that she looks at the filled form and
 * presses submit, and she can only look at one form at a time. A queue that
 * ran ahead and filled five forms she cannot see would be worse than one
 * that waits. But it does mean the TTL should be measured in minutes, not
 * tens of minutes.
 *
 * The lower bound is her reading time: a real application form is long, and
 * expiring while she is still scrolling it would be the rudest possible
 * failure. That rules out anything under a couple of minutes.
 *
 * The upper bound is attention. Jobs reach this path because she pressed
 * "Apply with ApplyBot" (`origin = 'user'`), so she is at her desk when it
 * starts; the realistic gap between "ApplyBot finished filling" and "she
 * looks at it" is seconds to a couple of minutes. If she has walked away for
 * nine minutes she has walked away for ninety, and the right thing then is
 * to expire honestly and let her run it again -- which costs nothing, since
 * nothing was sent to the employer.
 *
 * One more argument for the short end, stated as the guess it is: a filled
 * ATS form usually carries a session cookie and a CSRF token with a lifetime
 * we have never measured. A page held for an hour may well fail at submit
 * anyway, and failing at submit is a far worse outcome than expiring before
 * it -- an unmeasured bound is a reason to stay well inside it.
 *
 * Five minutes sits between those. It is an option (`heldSessionTtlMs`) and
 * not a constant precisely because the argument above is about a person, and
 * the first thing Nicole's own dogfooding will do is tell us whether it is
 * too short.
 */
export const DEFAULT_HELD_SESSION_TTL_MS = 300_000;

/** Why a hold ended. Exactly the three release paths 26e06fe requires. */
export type HeldSessionReleaseCause =
  /** Nobody submitted it in time; the TTL above ran out. */
  | "ttl"
  /** Something asked for it back -- `HeldSession.release`. */
  | "requested"
  /** The worker is shutting down (SIGTERM/SIGINT -> `worker.stop()`). */
  | "shutdown"
  /**
   * THE USER PRESSED SUBMIT AND THE EMPLOYER HAS ANSWERED (ticket 35b79cd,
   * step 3). The fourth release path, and the only one that is not a
   * disappointment: the hold ended because it did the thing it was being
   * held for.
   *
   * ALWAYS LAST, NEVER RACED. `submitOnUserRequest` releases with this cause
   * only AFTER the press has settled, and `release` refuses every other
   * cause while a press is in flight -- see both of their comments. A TTL
   * that fired mid-submit must not close the page out from under an
   * observation that is still reading the employer's answer, which would
   * turn a submission that happened into one nobody can describe.
   */
  | "submitted";

/**
 * Every way a job's hold can END, including the one that never began.
 * `"declined"` and `"unviewable"` are NOT releases and this module never
 * produces either: the worker refuses to hold when it is already holding its
 * limit, and refuses again when nothing could show the page, and says so with
 * these causes so that the sentences the user reads live in the one table
 * below with the release ones.
 */
export type HeldSessionEndCause = HeldSessionReleaseCause | "declined" | "unviewable";

/**
 * WHAT THE USER IS TOLD, which ticket 26e06fe makes part of this step rather
 * than a follow-up -- a held session that ends without being submitted is the
 * exact shape of the defect that started this epic ("it just sorta
 * disappeared"), and the difference between that defect and this feature is
 * entirely whether the row says what happened.
 *
 * Every sentence says the same two things, because they are the two she
 * needs: **nothing was sent to the employer**, and **what to do now**. The
 * minutes are interpolated from the TTL actually in force, so the sentence
 * cannot drift from the configuration the way a hard-coded "5 minutes"
 * would.
 *
 * These land verbatim in `applybot_jobs.error` via `recordApplyJobError`,
 * which -- reading the phase, in SQL -- makes the job `failed`, because the
 * phase is still pre-submit. `failed` is the honest status for this: the job
 * did not do what it was queued to do, it is terminal, it is not
 * auto-retried, and it is not in `ACTIVE_STATUSES`, so the application
 * becomes enqueueable again the instant it commits and she can simply press
 * the button once more. Calling it `succeeded` is precisely what `prep_only`
 * did.
 */
export function heldSessionEndReason(cause: HeldSessionEndCause, ttlMs: number): string {
  const minutes = formatMinutes(ttlMs);
  switch (cause) {
    case "ttl":
      return `ApplyBot filled this application and held the page open for ${minutes}, but nothing submitted it, so the page has closed. Nothing was sent to the employer. Run it again when you are ready to press submit.`;
    case "requested":
      return "ApplyBot let go of this application's filled page without submitting it. Nothing was sent to the employer. Run it again when you are ready to press submit.";
    case "shutdown":
      return "ApplyBot was restarted while it was holding this filled application open for you. Nothing was sent to the employer, and the filled page is gone. Run it again when you are ready to press submit.";
    case "submitted":
      // **THIS SENTENCE MUST NEVER REACH A ROW, AND SAYING SO IS NOT THE
      // SAME AS IT BEING TRUE -- corrected by this ticket's review, which
      // found a path that put it on a row for an application that HAD been
      // sent.** What stood here said it was unreachable "because the switch
      // is total rather than because something needs it". It was reachable:
      // a database exception out of the boundary left
      // ../applybot/worker.ts unable to tell a press from no press, and
      // this sentence -- which points the reader at the row it is written
      // on -- was recorded as that job's whole explanation.
      //
      // It is now unreachable for a reason rather than by assumption: the
      // worker records an outcome for the press on every path including a
      // throw, and refuses outright to fall through to a release sentence
      // after a `"submitted"` cause. Both halves are in
      // `holdFilledSession`. Keep this case total, keep it saying nothing
      // about whether the application went through -- this module never
      // learns that, and claiming it would be the exact false certainty
      // §5.4 spends a page forbidding -- and if a row is ever seen carrying
      // it, the defect is in the worker, not here.
      return "You pressed Submit on this application's filled page, so ApplyBot let the page go. The application's own row says what happened next.";
    case "declined":
      // THE "for you" AND THE INSTRUCTION CAME OUT (review of this ticket),
      // because both were false in the ONLY case this sentence can reach a
      // user. `claimNextApplyJob` refuses a second `running` job per user, so
      // one person can never have two sessions held at once -- the cap is hit
      // only when ANOTHER user's session holds the slot. Telling B that
      // ApplyBot is "already holding another one open for you" and that B
      // should "finish that one" names a page B cannot see and cannot finish.
      // CLAUDE.md's copy rule, exactly: a user-facing claim must describe what
      // is true for the user reading it, never a build-state or someone
      // else's.
      return "ApplyBot filled this application but could not hold the page open, because it is already holding another application open. Nothing was sent to the employer. Try again in a few minutes.";
    case "unviewable":
      // **THE REFUSAL THIS FEATURE WOULD BE WORSE WITHOUT, found at the
      // merge gate of ticket 35b79cd.**
      //
      // Holding a page is only worth anything if somebody can look at it and
      // press Submit in it. The live view is off unless the worker's control
      // surface is actually listening (../applybot/worker-control.ts; it
      // opens no port at all without `APPLYBOT_WORKER_CONTROL_TOKEN`, which
      // is how the feature is OFF by default -- frames carry her name, her
      // address and her answers). With it off, holding would park her ENTIRE
      // queue for the whole TTL -- at most one running job per user --
      // showing her nothing, and then end `failed` anyway. That is strictly
      // worse than every option it replaced, which is the test a new
      // behaviour has to pass.
      //
      // So the job declines the hold instead, immediately, and says why.
      // What it must NOT do is fall through to ApplyBot pressing Submit
      // itself: that is the behaviour three burned applications argue
      // against (ticket af267d5) and it is Nicole's to restore, not ours.
      //
      // NO ENVIRONMENT VARIABLE IN THE SENTENCE. She is the operator today
      // and a friend will not be; the variable's name belongs in the
      // worker's own log line, which is where an operator is looking.
      return "ApplyBot filled this application but could not show you the page, because its live view is not switched on -- so there would have been nothing for you to press Submit in. Nothing was sent to the employer. Run it again once the live view is on, or apply from what ApplyBot found.";
  }
}

/** "5 minutes", "90 seconds", "1 minute" -- for the sentences above. */
function formatMinutes(ttlMs: number): string {
  const seconds = Math.round(ttlMs / 1000);
  if (seconds < 120) {
    return `${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** How a hold ended, and how long it lasted. */
export interface HeldSessionRelease {
  cause: HeldSessionReleaseCause;
  /** `heldSessionEndReason(cause, ttlMs)`, resolved once, at release. */
  reason: string;
  heldForMs: number;
}

/**
 * FIVE READS AND, SINCE STEP 3, EXACTLY ONE WRITE -- and the write is hers.
 *
 * **THE NAME NOW UNDERSTATES THIS INTERFACE, deliberately and on the
 * ticket's own instruction, so read this paragraph before trusting it.**
 * Until ticket 35b79cd a `HeldPageReader` really was only a reader: there
 * was no `click`, no `fill`, no `evaluate`, no `keyboard` and no way to
 * reach the `Page` its methods close over, and the cheapest way to hold
 * ticket 26e06fe's "nothing is submitted, typed or clicked by this ticket"
 * was for the capability to be ABSENT rather than merely unused -- design
 * §5.5's argument about `prep_only` applied to a page handle instead of a
 * step function. The name is kept because the key-list assertion in
 * test/applybot-held-session.test.ts is written against this object and is
 * the tripwire a reviewer is meant to trip over; what changed is that the
 * list now has six names on it and the sixth is `submitOnUserRequest`.
 *
 * What is STILL absent, and is the whole posture: there is no `click`, no
 * `fill`, no `type`, no `evaluate`, no `keyboard`, no `goto`, no CDP
 * session and no `Page`. One named method does one named thing, and what
 * that thing IS comes from the holder, not from here.
 *
 * Every method REFUSES once the session has been released, rather than
 * returning whatever a half-closed Playwright page happens to answer: a
 * reader that silently served stale data would be a worse failure than one
 * that throws, because step 2 is going to show whatever it returns to a
 * human as a picture of a live page.
 */
export interface HeldPageReader {
  /** The page's current URL. Synchronous; Playwright caches it. */
  url(): string;
  title(): Promise<string>;
  /** `null` when the selector matches nothing. */
  textContent(selector: string): Promise<string | null>;
  /** The live value of an input/select/textarea -- what the form SAYS now. */
  inputValue(selector: string): Promise<string>;
  /**
   * Streams JPEG frames of the page to `onFrame` until the returned handle is
   * stopped, the session is released, or `onFrame` throws (ticket f2c6c46,
   * step 2 -- the seeing).
   *
   * STILL A READ, AND THE FIFTH THING THIS INTERFACE CAN DO. It takes a
   * callback and returns a stop handle; there is no way to send anything
   * back through it, and the CDP session underneath never leaves this
   * module. See this file's header for why that distinction is load-bearing:
   * the same protocol that carries these frames carries
   * `Input.dispatchMouseEvent`.
   *
   * FRAMES FOLLOW REPAINTS, NOT A CLOCK, which is the property Nicole's
   * "it should look continuous, not like a slideshow" rests on. Measured
   * here before any of this was written, and re-measured independently by
   * this ticket's review: **3 seconds of an idle page produced 0 frames**;
   * one text change produced 1; filling an input produced 4; a 2-second
   * animation at 16ms produced ~106 (≈53fps); `Page.stopScreencast`
   * produced 0 more.
   *
   * AND `Page.startScreencast` EMITS EXACTLY ONE FRAME WITH NO REPAINT AT
   * ALL. That single frame is why the panel is not blank on a filled form
   * waiting for a human: such a page repaints never, so without the initial
   * frame there would be nothing to show until something happened to change,
   * which on that page is possibly never.
   *
   * BACK-PRESSURE IS THE REASON `onFrame` MAY RETURN A PROMISE, and it is
   * not decoration -- it is the whole reason the push transport was rejected
   * (see ../applybot/worker-control.ts). Chromium will not send the next
   * screencast frame until the previous one is acknowledged, and this method
   * acknowledges a frame only AFTER `onFrame` has resolved -- measured, not
   * assumed: with the ack withheld, a page repainting 60 times a second
   * produced **3 frames and then stopped**, and delivered ~90 once acks
   * flowed again. So a viewer on a slow connection slows the camera rather
   * than filling this process's memory with frames nobody has read.
   *
   * WHAT THAT IS WORTH, measured by the review against a raw-socket viewer
   * paused for 6 seconds while the page repainted ~375 times: **62 frames
   * delivered, one ack pending, Chromium held** -- against **347 frames and
   * 16MB of worker heap** with the ack moved ahead of the write. A dense
   * 1280x800 form is ~58KB of base64 per frame, which is where the 16MB came
   * from. `test/applybot-held-session-stream.test.ts` pins this with a
   * paused socket and a delivered-frame ceiling.
   *
   * AT MOST ONE SCREENCAST PER SESSION, and a second call REPLACES the
   * first rather than being refused. A refusal reads as the safer choice and
   * is not: a viewer whose network blipped leaves a handle this process
   * still believes in, and refusing the reconnect would lock the user out of
   * her own held page until the TTL expired. Replacing costs the first
   * viewer a stopped stream, which is exactly what it already has.
   */
  screencast(onFrame: HeldPageFrameSink): Promise<HeldPageScreencast>;
  /**
   * THE USER PRESSED SUBMIT (ticket 35b79cd, step 3 of the four Nicole
   * approved on 2027-01-01). The sixth member of this interface and the only
   * one that is not a read.
   *
   * ---------------------------------------------------------------------
   * THE DESIGN CALL STEP 3 WAS ASKED TO ARGUE: ONLY THE SUBMIT CONTROL, NOT
   * ANY CLICK IN THE FRAME
   * ---------------------------------------------------------------------
   *
   * This method takes NO COORDINATES. It cannot be asked to click at (x, y),
   * and there is nothing in this module, the worker's control surface or the
   * dashboard that translates a point on the displayed JPEG into a point on
   * the real viewport. The alternative -- relaying her mouse through
   * `Input.dispatchMouseEvent`, which epic 389767f's body sketches -- was
   * rejected, and the question was deliberately NOT decided on "which is
   * smaller". It was decided on **which is the smallest capability that can
   * actually finish an application on the class of site that defeated her**,
   * which is the right question and the one that makes the answer
   * non-obvious.
   *
   * **THE MEASUREMENT THAT DECIDED IT, run against a local fixture on
   * 2027-01-01 in this worker's own Chromium. A press does not change what a
   * bot check sees, because what identifies this session was never the
   * click.**
   *
   *   - A Playwright `.click()` -- which IS CDP's
   *     `Input.dispatchMouseEvent`, the same call take-control would use --
   *     arrives at the page as `{ isTrusted: true, detail: 1, screenX/Y
   *     set }`. A script-synthesised click (`evaluate(el => el.click())`)
   *     arrives as `{ isTrusted: false, detail: 0, screenX/Y 0 }`. So at the
   *     DOM level a dispatched click is ALREADY indistinguishable from a
   *     physical one -- and was before this ticket, whoever asked for it.
   *   - And in the same browser, in the same probe: `navigator.webdriver ===
   *     true`, the User-Agent reads `HeadlessChrome/159.0.8154.6`, and
   *     `navigator.plugins.length === 0`. Any one of those three is a
   *     one-line detection.
   *
   * **So the provenance of the click is not what is being checked; the
   * BROWSER is.** Relaying more of her clicks into the same browser, from
   * the same shared egress address, does not move that needle at all -- it
   * is the same fact the preferences page already tells her ("ApplyBot
   * drives a real browser, from an address shared by everyone using
   * ApplyBot"). Any-click therefore helps in exactly one world: hCaptcha
   * renders a VISIBLE, CLICK-SOLVABLE widget after the press AND accepts a
   * solution from a browser announcing `webdriver: true`.
   *
   * **WHETHER IT DOES EITHER IS UNKNOWN, AND THIS TICKET COULD NOT
   * ESTABLISH IT.** Finding out needs hCaptcha itself -- a third party, on a
   * live employer page -- which is forbidden here and which no fixture can
   * simulate. Nobody has ever seen what one of these pages looks like AFTER
   * the click either: `plan`'s challenge read runs before the fill, and the
   * three burned attempts recorded requests, not pixels. Building a
   * remote-control browser on a guess about a widget nobody has seen is the
   * wrong order, and step 3 is the thing that produces the observation (see
   * below).
   *
   * The three reasons that survive that reframing, in descending order of
   * what they cost if ignored:
   *
   *   1. **A COORDINATE CLICK CANNOT BE VERIFIED AND CANNOT MISS SAFELY.**
   *      What this method performs instead is the submit control `plan`
   *      already resolved, re-verified against the element at that address
   *      immediately before the click (../applybot/submission/submit-
   *      control.ts's `resolveSubmitControl`: "one element is not the same
   *      claim as the RIGHT element"). A point has nothing to re-verify
   *      against, and the things next to a submit button on a real
   *      application form are "Save draft", "Withdraw", a file input and
   *      links off the page. Any scaling error -- and the panel renders the
   *      frame with `max-w-full`, so on any window narrower than 1280 CSS
   *      pixels the displayed image is NOT the viewport's size -- and the
   *      click lands on one of those, silently, because a mis-click looks
   *      exactly like a click. On the one press that burns an application.
   *   2. **"ANY CLICK" DOES NOT ACTUALLY COVER THE CAPABILITY IT IS BEING
   *      ARGUED FOR.** Clearing a challenge may mean clicking images (clicks),
   *      dragging a slider (a `mousemove`/`mousedown`/`mouseup` sequence) or
   *      typing (`Input.dispatchKeyEvent`). A click relay covers the first
   *      and dead-ends on the other two -- while taking on the coordinate
   *      hazard and the remote-control-browser surface in full. If the
   *      conclusion is "she must be able to clear arbitrary challenges",
   *      the honest build is FULL take-control, which is epic 389767f's
   *      original scope, and it should be chosen with an observation in
   *      hand rather than as a halfway house that finishes nothing.
   *   3. **IT WOULD MAKE APPLYBOT A REMOTE-CONTROL BROWSER.** Epic 389767f
   *      names the specific hazard: arbitrary input can navigate the page,
   *      and "confirm the UI design doesn't accidentally add" an address
   *      bar. A method that can only press one pre-resolved control has no
   *      such reachable set. (Per-job egress filtering still applies either
   *      way -- this is about the size of the capability, not about SSRF.)
   *
   * **AND ONE ARGUMENT THAT WAS OFFERED FOR THE NARROW VERSION AND IS
   * WITHDRAWN, because it is an inference presented as her words.** "It is
   * what she asked for" rested on the quiz option text that scoped this to
   * "the one click rather than full take-control". That phrasing is the
   * PM's compression, not hers -- and her own recorded words cut the other
   * way: asked which pauses take-control is for, she answered "Both. It
   * can't get past, or it can't answer, or it's a liability to answer", and
   * `389767f` #3/#4 name CAPTCHA explicitly as the "cannot get past" class,
   * with the epic's own note that "take-control may be the only real fix
   * here". Whatever is built next, it must not be justified by this
   * sentence. CLAUDE.md rule 1, applied to the argument rather than to a
   * label.
   *
   * ---------------------------------------------------------------------
   * WHAT HAPPENS WHEN A CHALLENGE RENDERS AFTER HER CLICK -- the case she
   * will hit first, said plainly rather than left to be discovered
   * ---------------------------------------------------------------------
   *
   * On all three of the applications burned on 2027-01-01 the hCaptcha
   * request was the FIRST thing after the click (ticket af267d5). So assume
   * it fires again. Then, exactly:
   *
   *   1. `submit_attempted_at` is stamped before the click, as it must be.
   *   2. One click is dispatched. `submit.ts` waits 20 seconds for a request
   *      matching Lever's declared submit endpoint; with a challenge in the
   *      way, none matches.
   *   3. §5.4's verdict is `unknown`. The panel tells her Submit was pressed
   *      and that ApplyBot could not establish that it went through; the row
   *      becomes `needs_human` at phase `submitting` with §5.4's question.
   *   4. **THE APPLICATION IS BURNED, exactly as it was burned tonight.**
   *      Step 3 does not fix that, and nothing in this file pretends it
   *      does.
   *   5. She cannot clear the challenge. The hold is released once the
   *      verdict is in, so the page closes with the challenge on it. That is
   *      this step's known limitation, and it is the thing a follow-up would
   *      be for.
   *
   * **WHAT IS NEW, AND IS WHY THIS IS STILL WORTH SHIPPING IN THIS SHAPE:
   * for the first time there is a PICTURE of what blocked it.** Frames keep
   * arriving throughout the press -- the hold is released only after the
   * verdict -- and the panel deliberately keeps the last frame on screen
   * afterwards. So the first real press answers the question that decides
   * the next ticket: did a visible, solvable widget appear, or did nothing
   * appear at all? Neither the plan's pre-fill challenge read nor the
   * request record can answer that, and it is not answerable by argument.
   *
   * **WHAT THE NARROW VERSION COSTS THE REST OF THE TIME, said plainly
   * because it is a real cost and she will meet it.** She cannot scroll the
   * held page, cannot correct a field ApplyBot filled wrongly, cannot
   * dismiss a cookie banner or an overlay sitting over the submit button,
   * and cannot advance a multi-page form. On a posting that needs any of
   * those, the hold expires and she applies by hand in her own browser --
   * which is what she does today, so the floor is unchanged.
   *
   * **AND WHAT NEITHER VERSION MAY EVER DO: touch the check itself.** No
   * solving, no detection-evasion, no retry loop around it, no reading it.
   * If she solves one, she solves it. That line is not a consequence of
   * choosing the narrow version and does not move if a later ticket widens
   * this surface.
   *
   * ---------------------------------------------------------------------
   * WHAT IT GUARANTEES
   * ---------------------------------------------------------------------
   *
   * - **AT MOST ONCE PER SESSION.** A second press -- a double-click, a
   *   retried fetch, two dashboard tabs -- is answered `already-pressed`
   *   and the action is not called again. That is the FIRST of three
   *   independent guards on `submit_attempted_at`, the field that burns an
   *   application: this one, `beginApplyJobSubmit`'s `filling -> submitting`
   *   step (a second press finds the row at `submitting` and is refused),
   *   and the write-once `ENABLE ALWAYS` trigger in migration
   *   1798700000000. Each is enough on its own; all three are here because
   *   a row past the submit boundary is unrecoverable by Nicole's own
   *   decision (`8d6db9b`) and three of hers are already stuck there.
   * - **NOTHING AFTER A RELEASE.** Like every other method here it throws
   *   `HeldSessionReleasedError` once the session is gone, so a press that
   *   arrives after the TTL cannot reach a page that is being torn down.
   * - **THE HOLD ENDS WITH IT**, and only once the employer has answered:
   *   this resolves the hold with cause `"submitted"` AFTER the action has
   *   settled, never before, because the page must stay open for the whole
   *   of the post-click observation.
   */
  submitOnUserRequest(): Promise<HeldPageSubmitOutcome>;
}

/**
 * What a user's press DID, as the dashboard has to render it and as the
 * worker's control surface answers over HTTP.
 *
 * THERE IS NO "NOT SUBMITTED" MEMBER past the click, and that is design
 * §5.4's two-verdict rule rather than vagueness: once the control has been
 * pressed, "the employer did not receive this" is not a thing this system
 * can ever know -- an edge can answer 502 over an origin that stored the
 * application perfectly. `refused` is reachable only BEFORE anything is
 * sent.
 */
export type HeldPageSubmitOutcome =
  /** §5.4's positive verdict: the employer's server answered and confirmed. */
  | { kind: "submitted" }
  /**
   * It was pressed and ApplyBot could not establish that it went through.
   * The job's own row carries §5.4's question; `reason` is the one-line
   * version for the panel she is looking at.
   */
  | { kind: "unresolved"; reason: string }
  /**
   * NOTHING WAS SENT. The press was refused on the safe side of the
   * boundary -- in practice the worker no longer owns the job's lease.
   */
  | { kind: "refused"; reason: string }
  /** Submit has already been pressed for this page. Nothing happened. */
  | { kind: "already-pressed" };

/**
 * WHAT A PRESS ACTUALLY DOES, supplied by whoever holds the session.
 *
 * NOT WRITTEN IN THIS MODULE, deliberately. Crossing the submit boundary is
 * the worker's ordering (`beginApplyJobSubmit` committed before anything
 * irreversible, `markApplyJobSubmitted` after), and establishing what the
 * employer answered is the submission module's §5.4 logic. This registry
 * knows neither and must not learn either -- it owns the page's LIFETIME.
 * So the capability this interface exposes is "call the one function the
 * holder gave me, at most once, when a human asks", which is a sentence a
 * reviewer can check in full.
 *
 * It must not throw. If it does, the press is reported as `unresolved` and
 * the hold is still released -- a page left held by a thrown action would
 * sit in her only queue slot until the TTL, which is the worst of both.
 */
export type HeldSessionSubmitAction = () => Promise<HeldPageSubmitOutcome>;

/** One screencast frame: the page as it looks right now, and nothing else. */
export interface HeldPageFrame {
  /** A JPEG, base64-encoded, exactly as CDP hands it over. */
  dataBase64: string;
  /** The captured image's size, so a viewer can reserve the right box. */
  width: number;
  height: number;
}

/**
 * Where frames go. Awaited before the frame is acknowledged (see
 * `screencast`), and a throw from it stops the screencast -- which is how
 * "the person watching went away" travels back to Chromium rather than being
 * swallowed.
 */
export type HeldPageFrameSink = (frame: HeldPageFrame) => void | Promise<void>;

/** A running screencast. `stop` is idempotent and never throws. */
export interface HeldPageScreencast {
  stop(): Promise<void>;
  /**
   * Has this screencast stopped? True once `stop()` has been called on it
   * -- BY ANYBODY, which is the case this property exists for.
   *
   * THE DISPLACED VIEWER (flagged by step 2's review, folded in by ticket
   * 35b79cd). A second dashboard tab REPLACES the first's screencast by
   * design -- see `screencast`'s own note on why replacing beats refusing a
   * reconnecting viewer. The first tab's HTTP response knew nothing about
   * that: the session is still held, so its poll saw nothing wrong, and it
   * sat open, counted in `activeScreencasts()`, showing a frozen picture of
   * a live page, with no `ended` event and no frames, until the hold
   * ended. Reading this is how ../applybot/worker-control.ts notices it has
   * been displaced and ends the response, which is what gets the first tab
   * to "the live view stopped -- close this and reopen it to try again",
   * the one sentence that is actually true there.
   */
  readonly stopped: boolean;
}

/**
 * Screencast settings. Not options, because nothing needs to vary them: the
 * capture matches `browser-job.ts`'s 1280x800 viewport, so frames arrive at
 * the page's own size with no scaling, and quality 60 is the usual
 * legible-text/size compromise for a JPEG of a form.
 */
const SCREENCAST_FORMAT = {
  format: "jpeg",
  quality: 60,
  maxWidth: 1280,
  maxHeight: 800,
  everyNthFrame: 1,
} as const;

/** Thrown by a `HeldPageReader` whose session has already been released. */
export class HeldSessionReleasedError extends Error {
  constructor(jobId: string, cause: HeldSessionReleaseCause) {
    super(
      `applybot job ${jobId}'s held browser session was already released (${cause}); its page is gone and nothing may be read from it`,
    );
    this.name = "HeldSessionReleasedError";
  }
}

/** One held session, as seen by anything that did not create it. */
export interface HeldSession {
  readonly jobId: string;
  readonly userId: string;
  readonly applicationId: string;
  /** `Date.now()` when the hold began. */
  readonly heldAt: number;
  /** When the TTL will release it, if nothing else does first. */
  readonly expiresAt: number;
  readonly read: HeldPageReader;
  /**
   * Ends the hold. Idempotent, and safe to call from a timer, a shutdown
   * path or a request handler: the first caller wins and every later one is
   * a no-op, which is what keeps the three release paths from racing each
   * other into two row writes.
   *
   * ONE EXCEPTION SINCE STEP 3, AND IT IS A DEFERRAL RATHER THAN A REFUSAL:
   * while a user's press is in flight, every cause but `"submitted"` is
   * ignored, because the page has to stay open until the employer's answer
   * has been observed. The press releases the session itself the moment it
   * settles. See the implementation's own comment for why nothing is lost.
   */
  release(cause: HeldSessionReleaseCause): void;
}

export interface HoldSessionInput {
  jobId: string;
  userId: string;
  applicationId: string;
  /** The job's own live page. Never exposed; only `read` is. */
  page: Page;
  /**
   * What `read.submitOnUserRequest()` performs when a human presses Submit
   * (ticket 35b79cd). REQUIRED, not optional: a held page with no press
   * behind it is the `prep_only` defect Nicole retired -- a form she can
   * watch, cannot finish, and which then "just sorta disappeared".
   *
   * Called at most once, never by this module's own accord, and never
   * before something outside this process asks. See
   * `HeldSessionSubmitAction`.
   */
  submitOnUserRequest: HeldSessionSubmitAction;
}

export interface HeldSessionRegistry {
  /**
   * Holds this job's page open and resolves WHEN IT IS RELEASED, never
   * before. The caller is expected to be inside the job's `onPageReady`, so
   * awaiting this is what keeps the context alive.
   *
   * Resolves immediately, with the cause the registry was closed with, if
   * the registry is closed -- which is what stops a job that finished
   * filling DURING a shutdown from parking forever on a hold nobody will
   * ever release, deadlocking `worker.stop()`.
   */
  hold(input: HoldSessionInput): Promise<HeldSessionRelease>;
  get(jobId: string): HeldSession | undefined;
  list(): HeldSession[];
  size(): number;
  /** The TTL in force, so a caller's log line and the user's sentence agree. */
  readonly ttlMs: number;
  /**
   * Releases every held session and refuses new holds until `open()`.
   * `worker.stop()` calls this BEFORE it waits for in-flight jobs, because a
   * held session is an in-flight job that is waiting to be told to stop.
   *
   * A session with a press in flight is the one that does NOT go
   * immediately -- see `HeldSession.release`. `stop()` then waits for it
   * like any other in-flight job, which is what stops a SIGTERM abandoning
   * a submission mid-observation.
   */
  close(cause: HeldSessionReleaseCause): void;
  /** Lets holds happen again. Called by `worker.start()`. */
  open(): void;
}

export interface HeldSessionRegistryOptions {
  /** Default `DEFAULT_HELD_SESSION_TTL_MS`. */
  ttlMs?: number;
  /** Injectable clock, for tests that assert `expiresAt`. Default `Date.now`. */
  now?: () => number;
}

export function createHeldSessionRegistry(
  options: HeldSessionRegistryOptions = {},
): HeldSessionRegistry {
  const ttlMs = options.ttlMs ?? DEFAULT_HELD_SESSION_TTL_MS;
  const now = options.now ?? Date.now;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error(
      `applybot held-session TTL must be a positive number of milliseconds; got ${String(ttlMs)}`,
    );
  }
  const sessions = new Map<string, HeldSession>();
  let closedWith: HeldSessionReleaseCause | null = null;

  function hold(input: HoldSessionInput): Promise<HeldSessionRelease> {
    const heldAt = now();
    if (closedWith !== null) {
      // Not an error: this is the shutdown race, and the job that lost it
      // still needs a release to record, not an exception to report.
      return Promise.resolve({
        cause: closedWith,
        reason: heldSessionEndReason(closedWith, ttlMs),
        heldForMs: 0,
      });
    }
    if (sessions.has(input.jobId)) {
      // One job, one page, one hold. Two would mean two owners for one
      // context and two row writes for one release.
      return Promise.reject(
        new Error(`applybot job ${input.jobId} is already holding a browser session`),
      );
    }
    return new Promise<HeldSessionRelease>((resolve) => {
      let releasedWith: HeldSessionReleaseCause | null = null;

      /**
       * The screencast currently running for this session, if any. One at a
       * time (see `HeldPageReader.screencast`), and `release()` stops it: a
       * held session that has been released is about to have its context
       * closed by the job's own `finally`, so a listener still acknowledging
       * frames would only be racing a teardown.
       */
      let activeScreencast: HeldPageScreencast | null = null;

      /**
       * The user's press, once there has been one. Non-null is what makes
       * `submitOnUserRequest` at-most-once, and it is set BEFORE the action
       * is awaited so two presses that arrive in the same tick cannot both
       * see `null` -- the check and the set are in one synchronous run, with
       * no `await` between them.
       */
      let press: Promise<HeldPageSubmitOutcome> | null = null;

      function assertLive(): void {
        if (releasedWith !== null) {
          throw new HeldSessionReleasedError(input.jobId, releasedWith);
        }
      }

      const read: HeldPageReader = {
        url() {
          assertLive();
          return input.page.url();
        },
        async title() {
          assertLive();
          return await input.page.title();
        },
        async textContent(selector) {
          assertLive();
          return await input.page.textContent(selector);
        },
        async inputValue(selector) {
          assertLive();
          return await input.page.inputValue(selector);
        },
        async screencast(onFrame) {
          assertLive();
          // A reconnecting viewer replaces the one this process still
          // believes in, rather than being refused -- see the interface.
          await activeScreencast?.stop();

          const cdp = await input.page.context().newCDPSession(input.page);
          let stopped = false;
          /**
           * Frames are handled ONE AT A TIME, in arrival order. Playwright's
           * event emitter does not await an async listener, so without this
           * chain two frames could be inside `onFrame` at once and be
           * acknowledged out of order -- which would also defeat the
           * back-pressure the ack exists to provide.
           */
          let queue: Promise<void> = Promise.resolve();

          const handle: HeldPageScreencast = {
            get stopped() {
              return stopped;
            },
            async stop() {
              if (stopped) {
                return;
              }
              stopped = true;
              if (activeScreencast === handle) {
                activeScreencast = null;
              }
              // Both of these throw once the page or context is gone, which
              // is the common case on release: the screencast is already
              // over by definition, so there is nothing to report.
              try {
                await cdp.send("Page.stopScreencast");
              } catch {
                /* the page is already gone */
              }
              try {
                await cdp.detach();
              } catch {
                /* the session is already detached */
              }
            },
          };

          cdp.on("Page.screencastFrame", (event) => {
            queue = queue.then(async () => {
              if (stopped) {
                return;
              }
              try {
                await onFrame({
                  dataBase64: event.data,
                  width: event.metadata.deviceWidth,
                  height: event.metadata.deviceHeight,
                });
              } catch {
                // The sink failed -- in practice the person watching closed
                // the view and its socket is gone. Stop the camera rather
                // than swallowing it: an unacknowledged frame would stall
                // this screencast silently and leave the CDP session
                // attached for the rest of the hold.
                await handle.stop();
                return;
              }
              try {
                await cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId });
              } catch {
                /* acking a screencast that has already stopped */
              }
            });
          });

          await cdp.send("Page.startScreencast", SCREENCAST_FORMAT);
          activeScreencast = handle;
          return handle;
        },
        async submitOnUserRequest() {
          // A PRESS AFTER THE HOLD IS OVER REACHES NOTHING. Same refusal as
          // every read here, and it matters more: the page is about to be
          // torn down by the job's own `finally`, so a click dispatched
          // here would be aimed at a closing context -- and the row has
          // already been written by whichever release got there first.
          assertLive();
          if (press !== null) {
            // AT MOST ONCE. The first of the three guards on
            // `submit_attempted_at` (see the interface). Answered rather
            // than thrown, because a double-press is a person pressing
            // twice, not an error -- and because the honest thing to tell
            // her is that it has already been pressed.
            return { kind: "already-pressed" };
          }
          // Set BEFORE the await, so a second press in the same tick sees
          // it. Everything between this line and the `await` below is
          // synchronous on purpose.
          press = Promise.resolve()
            .then(() => input.submitOnUserRequest())
            .catch((err) => ({
              // The action is documented not to throw; if it does, the
              // press is still over and the hold still has to end. Treated
              // as UNRESOLVED and never as "nothing was sent": a throw from
              // the submit path is exactly §5.4's "the click timed out" and
              // "the click worked and the answer never came back", which
              // are the same exception.
              kind: "unresolved" as const,
              reason: `ApplyBot could not tell what happened after Submit was pressed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            }));
          const outcome = await press;
          // RELEASED ONLY NOW. The whole post-click observation -- the
          // employer's answer, the confirmation page, §5.4's verdict -- runs
          // inside the await above, with the page still open because the
          // hold has not resolved. Releasing first would close the context
          // out from under it and turn a submission that happened into one
          // nobody can describe.
          release("submitted");
          return outcome;
        },
      };

      function release(cause: HeldSessionReleaseCause): void {
        if (releasedWith !== null) {
          return;
        }
        if (press !== null && cause !== "submitted") {
          // A PRESS IS IN FLIGHT AND THE PAGE MUST STAY OPEN. The TTL, a
          // `requested` release and `close("shutdown")` all land here while
          // the employer's answer is still being observed, and all three
          // must wait: the page is the only place §5.4's verdict can be
          // read from, and a release closes the job's context a moment
          // later. Nothing is lost by ignoring the cause -- the press
          // releases with `"submitted"` the instant it settles, which is
          // bounded by the submit step's own observation timeout, and a
          // hold that has ended in a submit has nothing left for a TTL to
          // say about it.
          //
          // `worker.stop()` closes the registry BEFORE waiting for in-flight
          // jobs, so a shutdown during a press waits out the press and then
          // sees the session go -- which is the behaviour wanted: SIGTERM
          // must not abandon a submission mid-flight.
          return;
        }
        releasedWith = cause;
        clearTimeout(timer);
        sessions.delete(input.jobId);
        // Synchronous by contract (three callers: a timer, a shutdown path
        // and a request handler), so the screencast's async teardown is
        // started and not awaited. `stop()` flips its own `stopped` flag
        // FIRST, so no further frame is handed to the viewer or acknowledged
        // even though the CDP commands themselves settle later.
        void activeScreencast?.stop();
        resolve({
          cause,
          reason: heldSessionEndReason(cause, ttlMs),
          heldForMs: now() - heldAt,
        });
      }

      // THE TTL. `unref` so a forgotten hold can never be the reason the
      // worker process stays alive -- the same posture as the worker's
      // upkeep timer.
      const timer = setTimeout(() => release("ttl"), ttlMs);
      timer.unref?.();

      sessions.set(input.jobId, {
        jobId: input.jobId,
        userId: input.userId,
        applicationId: input.applicationId,
        heldAt,
        expiresAt: heldAt + ttlMs,
        read,
        release,
      });
    });
  }

  return {
    hold,
    ttlMs,
    get(jobId) {
      return sessions.get(jobId);
    },
    list() {
      return [...sessions.values()];
    },
    size() {
      return sessions.size;
    },
    close(cause) {
      closedWith = cause;
      // A snapshot: `release` deletes from the map it is iterating.
      for (const session of [...sessions.values()]) {
        session.release(cause);
      }
    },
    open() {
      closedWith = null;
    },
  };
}
