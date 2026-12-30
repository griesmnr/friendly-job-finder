import { type RenderedChallenge, buildChallengeProbeScript } from "../ats/dom-probe.js";
import { type ApplyJobQuestionDraft, STRUCTURAL_PAUSE_OPTIONS } from "../jobs.js";
import type { SubmissionPage } from "./types.js";

/**
 * DESIGN §6.3'S FIRST BULLET, AND THE ONE CLAUSE IN IT THAT IS
 * UNCONDITIONAL (ticket 98c9697, child #8):
 *
 *   "A **visible, rendered** challenge -> always pause. 'Prove you're
 *   human' is in the never list, unconditionally."
 *
 * The other two clauses of §6.3 were already built and are deliberately
 * NOT re-decided here:
 *
 *   - An INVISIBLE check present -> the destination policy decides. That
 *     is ../ats/policy.ts, which returns `prepare_only` for every
 *     destination precisely because §2.2 measured an invisible check on
 *     all three vendors.
 *   - The response CONTROL -> ../fields/plan.ts refuses to answer it
 *     (`never_bot_check`), whichever way it is mapped.
 *
 * WHY NEITHER OF THOSE COVERS THIS ONE, measured rather than argued: a
 * rendered hCaptcha's response field is still a zero-size hidden input,
 * and ../fields/plan.ts only turns an unanswerable control into a PAUSE
 * when the control is `required` or ships pre-ticked. A captcha response
 * field is neither -- the vendor's own script fills it -- so on a form
 * carrying a visible challenge the plan's bot-check refusal becomes a
 * `skip`, the form fills, and ApplyBot clicks submit underneath a
 * challenge nobody solved. That is the gap this module closes, and
 * test/applybot-submit.test.ts drives the committed `captcha-visible.html`
 * fixture through the real plan to pin it.
 *
 * A VISIBLE CHALLENGE IS A STRUCTURAL PAUSE, not a question (§6.8). There
 * is no answer the user can type into the dashboard that solves a captcha:
 * what stopped ApplyBot is the form's shape, and the way out is the apply
 * link the plan recorded (or, once `5774682` lands, abandoning the job).
 */

/**
 * Below this, a widget is not on screen. Zero would be the literal reading
 * of §6.3's "non-zero size", and it is the wrong threshold: every measured
 * vendor ships its challenge container collapsed to a 1x1 or 2x0 box
 * before the script that draws it runs, and a 1x1 container is an
 * invisible check -- which §6.3 hands to the destination policy, not to
 * this rule. Eight pixels is comfortably below the smallest real widget
 * (hCaptcha's is 304x78, reCAPTCHA's 304x78, Turnstile's 300x65) and
 * comfortably above every collapsed placeholder.
 */
export const RENDERED_CHALLENGE_MIN_PX = 8;

export type ChallengeDecision =
  | { kind: "none" }
  /** At least one challenge is drawn at a size a human could interact with. */
  | { kind: "rendered"; challenges: readonly RenderedChallenge[] };

/**
 * PURE. Everything about the page is in the probe result, so §6.3's
 * unconditional rule is testable without a browser -- the same split
 * ./submit-control.ts and ../ats/apply-form.ts use.
 *
 * BOTH dimensions must clear the threshold. A widget 300px wide and 0px
 * tall is a collapsed container, not a rendered challenge, and `||` here
 * would pause every Greenhouse application whose captcha has not drawn yet.
 */
export function decideRenderedChallenge(
  challenges: readonly RenderedChallenge[],
): ChallengeDecision {
  const rendered = challenges.filter(
    (challenge) =>
      challenge.width >= RENDERED_CHALLENGE_MIN_PX && challenge.height >= RENDERED_CHALLENGE_MIN_PX,
  );
  return rendered.length === 0 ? { kind: "none" } : { kind: "rendered", challenges: rendered };
}

/** The browser half: one read, then the pure decision above. */
export async function readRenderedChallenge(page: SubmissionPage): Promise<ChallengeDecision> {
  const found = (await page.evaluate(buildChallengeProbeScript())) as RenderedChallenge[];
  return decideRenderedChallenge(found);
}

/**
 * The pause a rendered challenge produces. One sentence for the job's
 * `error` summary, and one structural notice for the questions table.
 *
 * THE MARKERS ARE IN THE SUMMARY AND NOT IN THE NOTICE. The summary is
 * read by whoever is debugging ApplyBot and a class name is useful there;
 * the notice is read by the user, for whom ".h-captcha" is noise. Neither
 * carries any page CONTENT -- a marker is a selector this file wrote, not
 * text the page supplied.
 */
export function challengePauseSummary(decision: {
  challenges: readonly RenderedChallenge[];
}): string {
  const markers = [...new Set(decision.challenges.map((challenge) => challenge.marker))].join(", ");
  return `This application is showing a "prove you're human" check (${markers}), so ApplyBot stopped without typing anything into it.`;
}

export function challengePauseQuestion(): ApplyJobQuestionDraft {
  return {
    questionText:
      "This application asks you to prove you're human, which ApplyBot never answers. Open the application and finish it yourself.",
    controlKind: "choice",
    options: STRUCTURAL_PAUSE_OPTIONS,
    kind: "structural",
  };
}
