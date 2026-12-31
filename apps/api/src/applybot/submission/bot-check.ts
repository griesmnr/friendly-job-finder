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
 *     is ../ats/policy.ts, which until 2026-12-30 answered `prepare_only`
 *     for every destination precisely because §2.2 measured an invisible
 *     check on all three vendors. Ticket `fbf4c11` retired that answer:
 *     Nicole priced the same evidence differently ("I know it's a little
 *     risky, but I still want them to apply and fill stuff out for me"),
 *     so an invisible check now answers `automate` and the risk is
 *     DISCLOSED to the user rather than decided for them. **This file's
 *     rule is untouched by that** -- §6.3's unconditional row is about a
 *     VISIBLE, rendered challenge, and it still always pauses.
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
 * WHAT THIS PROBE ACTUALLY REACHES, AND WHERE IT FAILS OPEN. Written down
 * by the `fable` review of 98c9697 rather than discovered again later: the
 * detection is a selector-and-host list read twice at two fixed moments,
 * and the honest description of its reach is "the shapes we have measured,
 * drawn at the moments we look".
 *
 * IT DOES NOT SEE:
 *
 *   - a vendor not on ../ats/dom-probe.ts's marker or host lists at all;
 *   - a known vendor served from a custom or proxied iframe host, which
 *     the registrable-suffix match is specifically built not to guess at;
 *   - a widget inside a shadow root (the probe uses `querySelectorAll`,
 *     which does not pierce one);
 *   - a widget drawn after the read -- the probe is a snapshot, so a
 *     challenge painted ~400ms into page load lands between `plan`'s read
 *     and nothing at all;
 *   - a widget drawn BETWEEN `fill`'s end-of-phase check and the click,
 *     which is caught by NEITHER read. Design §2.1's Lever
 *     `hcaptchaSubmitBtn`-on-submit pattern is exactly that shape.
 *
 * WHY NONE OF THAT CAN PRODUCE A FALSE SUCCESS, which is the property that
 * matters and the reason this is documentation and not a ticket: the click
 * lands under an unsolved challenge, so either the vendor's own script
 * refuses to let the form post, or the server rejects a submission with no
 * solved token. ../ats/dom-probe.ts's post-submit read then finds no
 * confirmation, ./submit.ts's internal verdict is `unknown` -- and what
 * the CALLER sees is a thrown `ApplySubmitBoundaryError`, not a returned
 * value, which is how the job stops past the submit boundary as
 * `needs_human` with its observation record already written.
 * THERE IS NEVER A SECOND ATTEMPT -- `submit_attempted_at` is write-once
 * (migration 1798700000000) and the crash-retry sweep refuses to re-run a
 * job past the boundary.
 *
 * SO THE REAL COST OF A MISS IS A STUCK JOB, not a bad submission: a job
 * sitting past the boundary for an application that almost certainly never
 * reached the employer, which the user has to finish by hand. That is the
 * failure shape to expect, and the one to look for first when a job ends
 * `needs_human` past the boundary with an observation record showing a
 * POST that got no confirmation.
 *
 * AN UNREADABLE PAGE IS THE OTHER DIRECTION, and it is the right one:
 * `readRenderedChallenge` awaits `page.evaluate`, so a page that cannot be
 * read at all THROWS, and the job fails on THIS side of the submit
 * boundary -- no click, no observation record. A probe that cannot answer
 * stops the job rather than waving it through.
 *
 * WHICH READ threw decides what is left behind on the employer's page, and
 * the two are not alike: out of `plan` nothing has been typed, while out
 * of `fill` the read sits AFTER step 7, so every `fill` entry in the plan
 * is already in the form. Pre-submit, both; "having filled nothing", only
 * the first.
 *
 * AND ONE FAILURE IN THE OTHER DIRECTION, recorded by the re-review of
 * 98c9697 rather than fixed: Google's documented BUTTON binding --
 * `<button class="g-recaptcha" data-sitekey="..." data-size="invisible">`
 * -- still reads `rendered`, because the marker sits on a real, visible
 * button rather than on a widget container, while ../ats/dom-probe.ts's
 * exception is about the badge's anchor FRAME. So an invisible check bound
 * that way is a FALSE PAUSE: a prep_only job on such a page comes back
 * `needs_human` where it should succeed `prepared-only`. It fails closed,
 * it predates this ticket, and NEITHER committed vendor capture uses that
 * binding -- Greenhouse and Ashby both ship the badge with no
 * `.g-recaptcha` element at all -- so the badge fix is complete for the
 * vendors actually measured and this is the next shape to look at if a
 * third vendor pauses for no visible reason.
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
function markersIn(decision: { challenges: readonly RenderedChallenge[] }): string {
  return [...new Set(decision.challenges.map((challenge) => challenge.marker))].join(", ");
}

/**
 * THE PRE-FILL SENTENCE, and it may only ever be used by ./plan.ts.
 *
 * "Stopped without typing anything into it" is a claim about this job's
 * history, not about the rule: it is true of a pause from `plan`, which
 * runs before step 7 writes anything, and FALSE of the identical rule
 * asked at the end of `fill`, where every write has already happened. The
 * two paths shared this one sentence until the `fable` review of 98c9697
 * measured the mid-fill pause returning it while the first-name box held
 * `Testy Fixture` -- a sentence that lands in the job's `error` column and
 * on the dashboard, telling the user something about their own application
 * that is not true. See `midFillChallengePauseSummary` below, and
 * test/applybot-submit.test.ts's "mid-fill pause does not claim nothing
 * was typed", which fails if the two paths are ever merged back together.
 */
export function challengePauseSummary(decision: {
  challenges: readonly RenderedChallenge[];
}): string {
  return `This application is showing a "prove you're human" check (${markersIn(decision)}), so ApplyBot stopped without typing anything into it.`;
}

/**
 * THE MID-FILL SENTENCE (./fill.ts's end-of-phase re-check only).
 *
 * The same §6.3 rule, a different true sentence. A vendor that draws its
 * challenge in response to the form being touched has already received
 * every value the plan contained by the time this check runs, so the one
 * thing the user needs to know is exactly the thing the pre-fill sentence
 * denies: their answers ARE in that page, and nothing was sent.
 *
 * `filledCount` IS A COUNT AND NOT A BOOLEAN because the zero case is
 * reachable -- a plan whose every entry is `skip` reaches this check
 * having written nothing -- and "it had already typed 0 answers" would be
 * the same class of false sentence, one revision later.
 *
 * HOW NARROWLY reachable, measured by the re-review so nobody has to
 * re-derive it: step 9's `assertNothingInvalid` runs BEFORE this read, so
 * an all-`skip` plan on a form carrying any required field throws there
 * first and never gets here. The zero case therefore needs a form whose
 * fields are all optional. The 0 and 1 wordings below were both read back
 * and are grammatical; they are reachable, not dead.
 */
export function midFillChallengePauseSummary(
  decision: { challenges: readonly RenderedChallenge[] },
  filledCount: number,
): string {
  const typed =
    filledCount === 0
      ? "and it had not typed anything into the page yet"
      : filledCount === 1
        ? "though it had already typed one answer into the page"
        : `though it had already typed ${filledCount} answers into the page`;
  return `This application showed a "prove you're human" check (${markersIn(decision)}) while the form was being filled in, so ApplyBot stopped without submitting it -- ${typed}.`;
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
