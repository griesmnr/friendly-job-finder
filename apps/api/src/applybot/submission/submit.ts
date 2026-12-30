import type { PostSubmitProbeResult } from "../ats/dom-probe.js";
import { buildPostSubmitProbeScript } from "../ats/dom-probe.js";
import type { SubmitEndpoint } from "../ats/types.js";
import {
  ApplySubmitBoundaryError,
  type ClaimedApplyJob,
  UNKNOWN_SUBMIT_REASON,
  employerServerAnsweredReason,
} from "../jobs.js";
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
 * Builds §5.5's third function. Absent in production until this ticket,
 * which is what made "ApplyBot cannot submit an application yet" a
 * structural claim rather than a policy one; from here the structural claim
 * is gone and `AUTOMATE_ALLOWLIST` being empty is what keeps ApplyBot from
 * sending anything to anyone (../ats/policy.ts). That is deliberate
 * sequencing, not a gap: the capability lands first, and enabling it is a
 * separate, deliberate decision of Nicole's.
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

    // ======================================================================
    // THE ONE IRREVERSIBLE ACTION. Nothing below it initiates a request.
    // ======================================================================
    await control.click({ timeout: observationTimeoutMs });

    await observer.settle(observationTimeoutMs);
    // ---- Let a navigation the CLICK caused finish before reading the DOM,
    // and bound the wait.
    //
    // NOT A NAVIGATION THIS CODE INITIATES -- §5.2 forbids that and this is
    // its opposite: Lever's form is `method="POST"` with no `action`, so
    // the click navigates, and without this the condition-3 read races the
    // commit and sees the OLD document, with the form still on it. That
    // reads as "the form is still on screen", i.e. an unknown, on a
    // submission that actually went through -- the expensive direction,
    // because a false unknown costs a question while the user's
    // application sits submitted.
    //
    // Swallowed on timeout rather than thrown: past the boundary a throw
    // says strictly less than a verdict does, and a page that never
    // finished loading is simply read as it stands, which fails toward
    // unknown.
    try {
      await page.waitForLoadState("load", { timeout: POST_CLICK_LOAD_TIMEOUT_MS });
    } catch {
      // Still mid-navigation, or the context went away. Read what is there.
    }
    const pageState = (await page.evaluate(
      buildPostSubmitProbeScript(
        prepared.adapter,
        prepared.adapter.submit.kind === "declared"
          ? prepared.adapter.submit.matcher.confirmationSelector
          : undefined,
      ),
    )) as PostSubmitProbeResult;
    const observed = observer.observed();
    const verdict = decideSubmitVerdict({
      endpoint: prepared.adapter.submit,
      observed,
      page: pageState,
    });

    if (verdict.kind === "submitted") {
      return;
    }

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
        verdict: verdict.detail,
      });
    } catch {
      // Deliberately silent. See above.
    }

    throw new ApplySubmitBoundaryError(
      `ApplyBot clicked submit and could not establish that the application went through: ${verdict.detail}.`,
      verdict.httpStatus === undefined
        ? UNKNOWN_SUBMIT_REASON
        : employerServerAnsweredReason(verdict.httpStatus),
    );
  };
}
