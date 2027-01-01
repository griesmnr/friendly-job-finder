import type { PostSubmitProbeResult } from "../ats/dom-probe.js";
import { buildPostSubmitProbeScript } from "../ats/dom-probe.js";
import type { SubmitEndpoint } from "../ats/types.js";
import {
  ApplySubmitBoundaryError,
  type ClaimedApplyJob,
  UNKNOWN_SUBMIT_REASON,
  employerServerAnsweredReason,
} from "../jobs.js";
import { detectSubmitTimeBotCheck, submitTimeBotCheckDetail } from "./bot-check.js";
import type { ObservedRequest } from "./observer.js";
import { observerFor } from "./observer.js";
import { resolveSubmitControl } from "./submit-control.js";
import type { PreparedApplication, SubmissionDependencies, SubmissionPage } from "./types.js";

/**
 * DESIGN §5.2 AND §5.4 (ticket 98c9697, child #8 of epic 7dfa30b). THE
 * IRREVERSIBLE STEP, and the only file in this repo that clicks a submit
 * button.
 *
 * §5.2, quoted in full, because it is the entire contract:
 *
 *   "Exactly one irreversible action and then observation. Nothing else:
 *
 *       click(the control resolved in plan step 5)
 *       await the observer's verdict, bounded by a timeout
 *
 *   Explicitly forbidden inside `submit`: locating a control, filling a
 *   field, a second click, a retry, a reload, any navigation we initiate,
 *   any 'if that didn't work, try...'. Every one of those is a second
 *   application risk. If `submit` needs any of them, the design is wrong
 *   and the work belongs in `plan` or `fill`."
 *
 * Read the body below against that list. There is one `click`. There is no
 * loop, no `catch` that tries anything, no `goto`, no `reload`, no second
 * locator query. `resolveSubmitControl` is called ONCE and before the
 * click -- it is handed the path `plan` produced and re-verifies the
 * element's identity; it does not search, which is the distinction §5.2
 * draws (see ./submit-control.ts's own note on it).
 *
 * ---------------------------------------------------------------------
 * THE VERDICT SPACE HAS EXACTLY TWO MEMBERS (§5.4)
 * ---------------------------------------------------------------------
 *
 *   definitely submitted   -> return normally; the worker then writes
 *                             phase 'submitted' and status 'succeeded'
 *   anything else          -> throw; the worker's catch records it, and
 *                             `recordApplyJobError` turns a post-boundary
 *                             error into `needs_human` IN SQL, from the
 *                             phase
 *
 * There is NO "definitely not submitted" and no `failed`. §5.4 spends a
 * page on why, and the short version is the Cloudflare case: the POST
 * reaches the origin, the application is stored, and the EDGE answers
 * 502/504/524. Reading that as "safely not submitted" leaves the job
 * `failed`, which `ACTIVE_STATUSES` excludes, which leaves "Apply with
 * ApplyBot" clickable, and the employer gets two applications from one
 * person. A genuinely rejected submit costs the user one question; the
 * other mistake costs them a duplicate application. The two-verdict rule
 * prices those correctly.
 *
 * And a false POSITIVE is not the cheap side either: it produces NO
 * question and a silently lost application -- the user believes they
 * applied and never finds out. Both wrong verdicts are expensive, in
 * opposite directions, which is why `unknown` is the default and both
 * verdicts are hard to reach.
 */

/**
 * How long to wait for the employer's server to answer, after the click.
 *
 * Bounded, per §5.2 ("await the observer's verdict, bounded by a
 * timeout"), and NOT the navigation timeout: runBrowserJob sets the page's
 * default to 30s, which is the budget for fetching a page, while this is
 * the budget for one already-open connection to answer a POST. A submit
 * that has not been answered in twenty seconds is an unknown, and waiting
 * longer only delays the question the user has to answer anyway.
 */
export const SUBMIT_OBSERVATION_TIMEOUT_MS = 20_000;

/**
 * How long to let a navigation the click caused finish, before reading the
 * post-submit DOM. Short on purpose: by this point the observer has either
 * seen the matched response or given up, so what remains is the browser
 * committing a document it already has.
 */
export const POST_CLICK_LOAD_TIMEOUT_MS = 2_000;

/**
 * Why the click produced no positive verdict. Every member is
 * `needs_human`; they differ only in what the user is told.
 */
export type SubmitVerdict =
  /** All three of §5.4's conditions passed. */
  | { kind: "submitted"; request: ObservedRequest }
  /**
   * §5.4's third reason string: the employer's server answered, and we know
   * what it said. Still unknown -- a 4xx/5xx is not evidence of
   * non-submission -- but a more useful question than a shrug.
   */
  | { kind: "unknown"; detail: string; httpStatus: number }
  | { kind: "unknown"; detail: string; httpStatus?: undefined };

/**
 * §5.4'S THREE CONDITIONS, AS ONE PURE FUNCTION.
 *
 * Pure so that every row of §5.4's table is a unit test rather than a
 * browser run: the three conditions each reject a specific way an
 * application gets silently lost (condition 1 rejects telemetry, condition
 * 2 rejects a redirect to an error page, condition 3 rejects an error
 * screen that happens not to contain the form), and "all three, in order"
 * is the only thing standing between a 200 from an analytics beacon and a
 * `succeeded` row.
 */
export function decideSubmitVerdict(input: {
  endpoint: SubmitEndpoint;
  observed: readonly ObservedRequest[];
  page: PostSubmitProbeResult;
  /**
   * Index into `observed` at which the requests THE PRESS CAUSED begin --
   * i.e. how many the observer had already recorded when the control was
   * pressed (ticket af267d5). Defaults to 0, which is correct for every
   * caller that observes nothing before the press.
   *
   * IT IS NOT CORRECT IN PRODUCTION, and that is the point of the
   * parameter: since ticket 35b79cd the filled page is held open for up to
   * the session TTL with its own scripts running, so requests arrive
   * BEFORE the press. Only the slice from here on is evidence about what
   * the press did. Nothing else in this function reads it -- §5.4's three
   * conditions look at every request the observer saw, deliberately, since
   * a matching submit response is evidence whenever it arrived.
   */
  postClickFrom?: number;
  /**
   * Did `control.click()` return without throwing -- i.e. did Playwright's
   * actionability checks pass and the press actually get dispatched?
   *
   * **IT GATES THE SUBMIT-TIME BOT CHECK AND NOTHING ELSE, and it is here
   * because the sentence it gates can otherwise assert a press that never
   * happened** (the `fable` review of af267d5 measured exactly that). The
   * slice `postClickFrom` opens begins at the snapshot, which is taken
   * BEFORE `click` starts its actionability wait -- up to
   * `SUBMIT_OBSERVATION_TIMEOUT_MS`, twenty seconds in production. So on a
   * control that is covered, disabled or otherwise never actionable, every
   * request the held page's own scripts make during that wait lands in the
   * "post-press" slice with nothing having been pressed. The reviewer's
   * reproduction was a fixed overlay plus a challenge-vendor POST 700ms
   * later, and the sentence it produced named a bot check as the reason the
   * press failed, on a row that had already spent the application.
   *
   * **DEFAULTS TO UNDEFINED, WHICH IS TREATED AS "DID NOT COMPLETE" --
   * FAIL-CLOSED ON PURPOSE.** A caller that does not say gets the honest
   * shrug rather than a confident wrong cause; the cost of the default
   * being wrong is a vaguer sentence, and the cost of it being wrong the
   * other way is the defect above. Note what this means for a TEST: a
   * refusal case must still pass `clickCompleted: true`, or it passes
   * because of this default rather than because of the condition it names.
   *
   * IT DOES NOT CLOSE THE MILLISECOND RESIDUAL -- a request whose CDP event
   * arrives between the snapshot read and the click's dispatch is still
   * attributed to the press. Reasoned about by the same review and
   * ACCEPTED: closing it means timestamping requests against a clock the
   * observer does not keep, for a window orders of magnitude smaller than
   * the one this flag shuts.
   */
  clickCompleted?: boolean;
}): SubmitVerdict {
  const { endpoint, observed, page } = input;

  // ---- Condition 1. THE REQUEST MATCHES THE VENDOR'S DECLARED MATCHER.
  //
  // An UNCALIBRATED vendor can never reach the positive verdict, and that
  // is the correct default for a vendor we have not studied rather than a
  // gap: Greenhouse and Ashby submit from JavaScript and their matchers
  // are not derivable from a script-sanitised fixture, so the first real
  // application per vendor calibrates them from the observation record
  // this function's caller stores. §5.4's "self-correcting instead of
  // permanent".
  if (endpoint.kind === "uncalibrated") {
    return {
      kind: "unknown",
      detail: `ApplyBot has no measured submit endpoint for this application system, so it cannot tell which request was the submit (${endpoint.reason})`,
    };
  }
  const matched = observed.filter((request) => request.matchedSubmitEndpoint === true);
  if (matched.length === 0) {
    // ---- TICKET af267d5: THE SUBMIT-TIME BOT CHECK, NAMED RATHER THAN
    // SHRUGGED AT. Reached only from inside this branch, which is the
    // third of the signature's three conditions and the one that cannot
    // be expressed in ./bot-check.ts: *nothing matched this application
    // system's own submit endpoint*. The other two -- a challenge
    // vendor's host, and it being FIRST among the requests the press
    // caused -- are `detectSubmitTimeBotCheck`'s.
    //
    // AND ONLY FOR A `declared` ENDPOINT, which is not an oversight: the
    // `uncalibrated` return above already fired for a vendor whose submit
    // endpoint is unknown, and for such a vendor "none of them matched
    // the submit endpoint" is not a fact about the run at all -- there is
    // nothing to match against. Saying a bot check stopped a submission
    // we could not have recognised either way would be inventing the more
    // specific half of the sentence. Greenhouse and Ashby are
    // `uncalibrated` today, so they keep the honest shrug until one real
    // application calibrates them.
    //
    // AND ONLY IF THE PRESS ACTUALLY HAPPENED. `clickCompleted` is the
    // review fix for the one way this sentence could lie outright -- see
    // its own doc comment above. A click that threw leaves the slice full
    // of requests nothing pressed for, so the branch is skipped and the
    // generic sentence below -- plus the caller's trailing note about the
    // click's own failure -- is what the user reads.
    const botCheck =
      input.clickCompleted === true
        ? detectSubmitTimeBotCheck(observed.slice(input.postClickFrom ?? 0))
        : null;
    if (botCheck !== null) {
      return { kind: "unknown", detail: submitTimeBotCheckDetail(botCheck) };
    }
    return {
      kind: "unknown",
      detail: `no request matched this application system's submit endpoint (${observed.length} non-GET request(s) were seen)`,
    };
  }
  if (matched.length > 1) {
    // MORE THAN ONE IS AN UNKNOWN, NOT "the last one wins". Two matching
    // requests mean either the form was sent twice or the matcher is too
    // broad, and neither is something to resolve by picking.
    return {
      kind: "unknown",
      detail: `${matched.length} requests matched this application system's submit endpoint, so ApplyBot cannot tell which one was the submit`,
    };
  }
  const request = matched[0];
  if (request.status === null) {
    return {
      kind: "unknown",
      detail: "the submit request never completed, so the employer's server never answered it",
    };
  }

  // ---- Condition 2. 2xx, or a 3xx whose Location is the adapter's
  // declared confirmation URL. A bare "any 3xx" would accept a redirect to
  // an ERROR page just as happily, which is the silently-lost-application
  // bug this condition exists to prevent.
  const status = request.status;
  if (status >= 400) {
    return {
      kind: "unknown",
      detail: `the employer's server answered ${status}`,
      httpStatus: status,
    };
  }
  if (status >= 300) {
    const pattern = endpoint.matcher.confirmationUrlPattern;
    const location = request.location;
    if (pattern === undefined || location === null || !pattern.test(location)) {
      return {
        kind: "unknown",
        detail: `the submit request was redirected (${status}) somewhere ApplyBot does not recognise as this application system's confirmation page`,
      };
    }
  } else if (status < 200) {
    return {
      kind: "unknown",
      detail: `the employer's server answered ${status}`,
      httpStatus: status,
    };
  }

  // ---- Condition 3. The adapter's confirmation assertion -- or, where it
  // has none, the form is gone AND nothing on the page reads as an error.
  //
  // `confirmationFound === false` is a vendor whose own positive assertion
  // did NOT pass, which is an unknown even on a clean 2xx. `null` is a
  // vendor that declared none, and only then does the fallback apply.
  if (page.confirmationFound === false) {
    return {
      kind: "unknown",
      detail:
        "the employer's server accepted the request, but this application system's confirmation page never appeared",
    };
  }
  if (page.confirmationFound === null) {
    if (page.formPresent) {
      return {
        kind: "unknown",
        detail:
          "the employer's server accepted the request, but the application form is still on screen",
      };
    }
    if (page.errorPhrase !== null) {
      return {
        kind: "unknown",
        detail: `the employer's server accepted the request, but the page it returned reads as an error (it says ${JSON.stringify(page.errorPhrase)})`,
      };
    }
  }

  return { kind: "submitted", request };
}

export interface SubmitStepOptions {
  deps: SubmissionDependencies;
  /** Overridable for tests only; production uses the constant above. */
  observationTimeoutMs?: number;
}

/**
 * Builds §5.5's third function. Absent in production until ticket 98c9697,
 * which is what made "ApplyBot cannot submit an application yet" a
 * structural claim rather than a policy one. That claim is gone, and as of
 * ticket `fbf4c11` (2026-12-30) so is the policy one: the destination table
 * answers `automate` for every destination that is not `never`
 * (../ats/policy.ts), because Nicole reversed the prepare-only posture and
 * accepted the flagging risk in her own words. **AND AS OF 2026-12-31
 * (`ca53c77`) THE PRESENCE GATE IS OPEN FOR A ROW THE USER PRESSED FOR**:
 * `userPresence` was the constant `"absent"` in ./index.ts and is now read
 * per job from the row's own `origin` (ticket `a492791`), because Nicole
 * decided presence is the user's own press -- the queue or Resume gesture
 * that put the row here. This sentence read "is now `"present"`" full
 * stop, which was true of `ca53c77`'s constant and one row-class too
 * generous: a row from the operator CLI `scripts/applybot-enqueue.ts` has
 * no press behind it and never reaches this function at all.
 *
 * **AND AS OF 2027-01-01 (ticket 35b79cd) THE CALLER IS A PERSON.** The
 * worker no longer reaches this function off the back of a successful fill
 * -- ./fill.ts now ends in `{ kind: "hold" }`, the page is held open and
 * streamed to her dashboard, and this function runs when SHE presses Submit
 * on it (../held-sessions.ts's `submitOnUserRequest` ->
 * ../worker.ts's `crossBoundaryAndSubmit`). Nothing inside this file
 * changed for that and nothing needed to: it was always "one click and then
 * observation", and it is still exactly one click. What changed is that the
 * human who can satisfy a submit-time bot check is the one asking for it,
 * which is the whole of ticket af267d5's finding.
 *
 * SO NOTHING STANDS BETWEEN THIS FUNCTION AND A REAL EMPLOYER EXCEPT THE
 * THINGS MEANT TO. The user's own `submission_mode` (a `prep_only` user's
 * worker holds no `submit` to call at all), §6.3's visible-CAPTCHA pause,
 * §7.4's legal-attestation pause, `locateSubmitControl`'s refusal, and the
 * write-once `submit_attempted_at` trigger, which allows at most ONE
 * attempt per application and matters MORE now, not less. None of those
 * changed on that ticket; read this function as live rather than pending.
 */
export function createSubmitStep(
  options: SubmitStepOptions,
): (page: SubmissionPage, job: ClaimedApplyJob, prepared: PreparedApplication) => Promise<void> {
  const { deps } = options;
  const observationTimeoutMs = options.observationTimeoutMs ?? SUBMIT_OBSERVATION_TIMEOUT_MS;

  return async function submit(
    page: SubmissionPage,
    job: ClaimedApplyJob,
    prepared: PreparedApplication,
  ): Promise<void> {
    // ---- Pre-click, on the SAFE side of the boundary in every sense that
    // matters: nothing below this point may fail to produce a verdict, so
    // the two things that CAN be checked are checked while a refusal still
    // costs nothing but a `needs_human` the user can resume.
    const observer = observerFor(page);
    if (observer === undefined) {
      // §5.1 step 10 attaches it in `fill`. If it is not here, the response
      // to the click could not be observed, and a click whose answer
      // nobody is listening for is the one thing worse than not clicking.
      throw new Error(
        "applybot submit: no submission observer is attached to this page, so the employer's answer could not be observed; refusing to click",
      );
    }
    const control = await resolveSubmitControl(page, prepared.adapter, prepared.submitControl);

    /**
     * HOW MANY NON-GET REQUESTS THIS PAGE HAD ALREADY MADE BEFORE THE PRESS
     * (ticket af267d5). A read of an array's length and nothing else -- it
     * initiates nothing, which is why it is allowed to sit on this side of
     * the boundary.
     *
     * It exists because the observer is attached at the end of `fill` and
     * the page is then HELD OPEN for the user, live, for up to the session
     * TTL (../held-sessions.ts). Anything the page does while she reads it
     * -- a tracking beacon, a challenge vendor's heartbeat -- is in the
     * record before the press, and telling her a bot check answered HER
     * PRESS when what it answered was the page sitting there is a confident
     * wrong sentence about an application she cannot get back. Everything
     * from this index on is what the press caused; everything before it is
     * not evidence about the press at all.
     */
    const observedBeforePress = observer.observed().length;

    // ======================================================================
    // THE ONE IRREVERSIBLE ACTION. Nothing below it initiates a request.
    // ======================================================================
    //
    // `noWaitAfter`, because the wait this code needs is the OBSERVER's and
    // not Playwright's. Without it, `click` blocks until the navigation the
    // click triggered succeeds or fails -- which for a hung employer is the
    // whole click timeout, and then the observer's timeout on top of it,
    // for a submission already sent.
    //
    // AND A CATCH, which is the load-bearing half. MEASURED, not
    // anticipated: driven against a server that holds the POST open, the
    // bare `await control.click(...)` threw a Playwright `TimeoutError`
    // AFTER the request had already reached the server -- so letting it
    // propagate means the one case the observation record exists for is
    // the one case it is never written. A click that threw is NOT evidence
    // that nothing was sent (§5.4's two-verdict rule: there is no
    // "definitely not submitted" at or past the boundary), so the verdict
    // is still established from the wire and the page below. If the
    // employer answered and the page confirms, this submitted -- a
    // Playwright wait expiring does not un-send a POST. If it did not, the
    // failure becomes part of the unknown's detail, where it is useful.
    //
    // This is NOT one of §5.2's forbidden "if that didn't work, try..."
    // branches: nothing is retried, re-clicked, reloaded or navigated. The
    // catch changes no action at all -- only which sentence the user gets.
    let clickFailure: string | null = null;
    try {
      await control.click({ noWaitAfter: true, timeout: observationTimeoutMs });
    } catch (err) {
      clickFailure = err instanceof Error ? err.name : "Error";
    }

    await observer.settle(observationTimeoutMs);
    const pageState = await readPostSubmitState(page, prepared);
    const observed = observer.observed();
    const verdict = decideSubmitVerdict({
      endpoint: prepared.adapter.submit,
      observed,
      page: pageState,
      postClickFrom: observedBeforePress,
      // THE PRESS ACTUALLY LANDED. Read off the same `clickFailure` the
      // detail sentence below already reports -- see `clickCompleted`'s own
      // comment for why naming a bot check without it can assert a press
      // that never happened.
      clickCompleted: clickFailure === null,
    });
    if (verdict.kind === "submitted") {
      return;
    }
    const detail =
      clickFailure === null
        ? verdict.detail
        : `${verdict.detail} (the click itself also reported ${clickFailure}, which does not establish that nothing was sent)`;

    // ---- §5.4's OBSERVATION RECORD, written on every outcome other than a
    // clean positive. "The user sees 'ApplyBot does not know whether this
    // went through'; the operator sees exactly which request was the
    // submit, and writes it into the adapter." It is what turns the
    // un-studied-vendor default from permanent into self-correcting, and it
    // is the only way Greenhouse's and Ashby's matchers can ever be known.
    //
    // Written BEFORE the throw, and its own failure is swallowed: a
    // calibration record is not worth replacing the verdict with a
    // different error, and the verdict below is what the user is waiting
    // on. The write failing is logged by the worker as part of the job's
    // own error only in the sense that it cannot be -- which is the correct
    // priority ordering, not an oversight.
    try {
      await deps.recordSubmitObservation(job, {
        version: 1,
        vendor: prepared.vendor,
        applyFormUrl: prepared.applyFormUrl,
        endpoint:
          prepared.adapter.submit.kind === "declared"
            ? { kind: "declared", derivedFrom: prepared.adapter.submit.derivedFrom }
            : { kind: "uncalibrated", reason: prepared.adapter.submit.reason },
        requests: observed.map((entry) => ({
          method: entry.method,
          url: entry.url,
          status: entry.status,
          matchedSubmitEndpoint: entry.matchedSubmitEndpoint,
        })),
        formStillPresent: pageState.formPresent,
        verdict: detail,
      });
    } catch {
      // Deliberately silent. See above.
    }

    throw new ApplySubmitBoundaryError(
      // "Submit was pressed" rather than "ApplyBot clicked submit", as of
      // ticket 35b79cd: in production this function is reached because
      // NICOLE pressed Submit on a held page, and this message is written
      // verbatim to `applybot_jobs.error`, which she reads. Saying ApplyBot
      // clicked it would be CLAUDE.md's copy rule broken by a sentence that
      // was true until the caller changed -- the same shape as the
      // preferences page once stating as fact that ApplyBot "does not type
      // anything into the page". The wording is true of either caller.
      `Submit was pressed on this application and ApplyBot could not establish that it went through: ${detail}.`,
      verdict.httpStatus === undefined
        ? UNKNOWN_SUBMIT_REASON
        : employerServerAnsweredReason(verdict.httpStatus),
    );
  };
}

/**
 * §5.4 CONDITION 3'S READING, MADE SURVIVABLE.
 *
 * A read and nothing else -- no navigation, no reload, no second click.
 * The retry is for ONE measured failure mode and not for "if that didn't
 * work, try something": a `method="POST"` form (Lever's shape, and every
 * fixture here) navigates on click, and `page.evaluate` against a document
 * that is being replaced throws `Execution context was destroyed`. That is
 * a failure to READ the page, not a fact about the page, and treating it
 * as one would misreport a submission that went through perfectly.
 *
 * If the page still cannot be read inside the bound, the state returned
 * forces an UNKNOWN -- §5.4: "nothing may be inferred from the absence of
 * evidence in either direction", and unknown is the default. A page nobody
 * could read is exactly an absence of evidence.
 */
async function readPostSubmitState(
  page: SubmissionPage,
  prepared: PreparedApplication,
): Promise<PostSubmitProbeResult> {
  const script = buildPostSubmitProbeScript(
    prepared.adapter,
    prepared.adapter.submit.kind === "declared"
      ? prepared.adapter.submit.matcher.confirmationSelector
      : undefined,
  );
  const deadline = Date.now() + POST_CLICK_LOAD_TIMEOUT_MS;
  /** Read as an absence of evidence, which §5.4 says is an unknown. */
  const unreadable: PostSubmitProbeResult = {
    formPresent: true,
    errorPhrase: null,
    confirmationFound: null,
  };

  // Waits for a pending navigation to commit. Bounded, and its own failure
  // is not fatal: a page that never finishes loading is read as it stands.
  await page
    .waitForLoadState("load", { timeout: POST_CLICK_LOAD_TIMEOUT_MS })
    .catch(() => undefined);

  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return unreadable;
    // RACED, AND THAT IS NOT BELT-AND-BRACES. Measured: against a server
    // holding the POST open for sixty seconds, `page.evaluate` does not
    // return until the navigation the click started resolves -- it has no
    // timeout option of its own, so the only bound available is this one.
    // Without it the whole observation timeout is a fiction: `submit` sat
    // for the server's full sixty seconds on a job it had already decided
    // it could not wait for.
    const state = await Promise.race([
      page.evaluate(script).then(
        (value) => value as PostSubmitProbeResult,
        () => "unreadable" as const,
      ),
      new Promise<"unreadable">((resolve) => setTimeout(() => resolve("unreadable"), remainingMs)),
    ]);
    if (state !== "unreadable") return state;
    if (Date.now() >= deadline) return unreadable;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
