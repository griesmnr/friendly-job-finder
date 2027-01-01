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

// ==========================================================================
// THE OTHER KIND OF BOT CHECK: THE ONE INVOKED WHEN SUBMIT IS PRESSED
// (ticket af267d5).
//
// Everything above this line reads the PAGE, at two fixed moments, looking
// for a widget a human can see. That is §6.3's rule and it is not wrong --
// it is just blind to a vendor that renders no widget at all and runs its
// check in response to the press. This section recognises that shape from
// the REQUEST RECORD instead, which is the only place it leaves a trace.
//
// WHAT WAS ACTUALLY OBSERVED, AND IT IS NARROW. On 2027-01-01 Nicole ran
// three real applications under `submit_on_behalf`, three different
// employers, all Lever postings. All three pressed Submit; all three
// produced the identical record: 11 non-GET requests, every one to
// `api.hcaptcha.com` or `www.linkedin.com`, the hCaptcha POST FIRST --
// before any of the ten tracking posts -- NONE matching Lever's own submit
// endpoint, and no confirmation email for any of the three. The job's
// stored plan recorded no challenge (`plan->challenge` absent), so §6.3's
// two reads saw nothing to see.
//
// THAT IS THREE RUNS, ON ONE VENDOR, ON ONE NIGHT, AND IT IS THE WHOLE OF
// THE EVIDENCE. Greenhouse, Ashby and the generic adapter have never been
// measured for this. So nothing below is a claim about Lever, or about any
// vendor: it is a claim about a REQUEST PATTERN, and the only thing it
// asserts is what it saw. A future reader who finds this wrong should
// expect to find it wrong because the pattern generalised badly, not
// because a vendor name was hard-coded -- there is none here.
//
// WHY THE SENTENCE MATTERS MORE THAN IT LOOKS. Until this ticket the user
// read "Submit was pressed on this application and ApplyBot could not
// establish that it went through: no request matched this application
// system's submit endpoint (11 non-GET request(s) were seen)". True, and
// it tells her nothing -- a dead network, an expired session, a moved
// endpoint and a submit-time bot check all produce exactly that. And the
// cost of the wrong sentence is not symmetric: `submit_attempted_at` is
// write-once and the row is unrecoverable past the submit boundary by her
// own decision (`8d6db9b`), so each of these is one application she cannot
// get back. A verdict she will believe had better be one she can.
//
// **WHICH IS ALSO WHY THE SIGNATURE IS DELIBERATELY NARROWER THAN "a bot
// check host appears somewhere in the record".** Naming a bot check on a
// run whose real cause was something else is WORSE than the vague sentence
// it replaces, because she will act on it. All three conditions below are
// load-bearing, and `test/applybot-submit.test.ts` pins the refusal of
// each one.
//
// WHAT THIS DOES *NOT* DO, and it is Nicole's call and not made yet:
// REFUSE TO PRESS on a vendor measured to gate submit. The ticket floats
// it; refusing is also refusing the thing she is most looking forward to
// ("it will be exciting to submit my first app through my app somehow some
// way any way frankly"). The hook would be `permissionFor`'s destination
// policy in ../ats/policy.ts, which is where a vendor-level judgement
// already lives -- a `declared` adapter could carry a "gates submit"
// fact and the policy could answer on it. Nothing here reads that, and
// nothing here should until she decides.
// ==========================================================================

/**
 * Hosts whose NON-GET traffic is a challenge vendor's API being called.
 *
 * DELIBERATELY NOT ../ats/dom-probe.ts's `CHALLENGE_FRAME_HOST_SUFFIXES`,
 * even though it is nearly the same list. That one answers "is this iframe
 * a challenge widget", where the evidence is the element; this one answers
 * "was a challenge vendor called", where the evidence is a request. The
 * `google.com` entry is why they cannot simply be shared: as a bare
 * request-host suffix it would match analytics, fonts and every other
 * Google property a page touches, so it carries the same `/recaptcha`
 * path guard dom-probe puts on it -- and the two files' guards are about
 * different things (a frame's src versus a request's URL) even where they
 * spell the same rule.
 *
 * MATCHED AS A WHOLE HOST OR A DOT-PREFIXED SUFFIX OF ONE -- the host must
 * equal an entry, or end with `.` plus an entry. Not "the registrable
 * name", which is what this comment used to say and is loose enough to be
 * wrong: `challenges.cloudflare.com` is a whole hostname, not a
 * registrable domain, and there is no public-suffix lookup anywhere here.
 * So `api.hcaptcha.com` and `newassets.hcaptcha.com` match,
 * `hcaptcha.com` itself matches, and `nothcaptcha.com` and
 * `hcaptcha.com.evil.test` do not -- each of those four is a test.
 */
const SUBMIT_TIME_BOT_CHECK_HOST_SUFFIXES: readonly string[] = [
  "hcaptcha.com",
  "recaptcha.net",
  "google.com",
  "challenges.cloudflare.com",
];

/** The host a URL belongs to, if it is a challenge vendor's. */
function botCheckHostOf(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  for (const suffix of SUBMIT_TIME_BOT_CHECK_HOST_SUFFIXES) {
    if (host !== suffix && !host.endsWith(`.${suffix}`)) continue;
    // See the list's own comment: `google.com` is only a challenge host on
    // reCAPTCHA's path. Without this, a page that merely POSTs to any
    // Google property during a failed submit reads as a bot check.
    if (suffix === "google.com" && !parsed.pathname.startsWith("/recaptcha")) continue;
    return host;
  }
  return null;
}

/** The signature, when the record carries it. */
export interface SubmitTimeBotCheck {
  /** The host the first post-press request went to. Never page content. */
  host: string;
  /** How many non-GET requests the press produced, in total. */
  requestCount: number;
}

/**
 * CONDITION: the FIRST non-GET request the press produced went to a
 * challenge vendor.
 *
 * `postPress` must be exactly the requests the press caused -- NOT every
 * request the observer ever saw. Those differ now, and the difference is
 * the whole reason this takes a slice rather than reading `observed[0]`:
 * since ticket 35b79cd the observer is installed at the end of `fill` and
 * the page is then HELD OPEN for up to the session TTL (five minutes) with
 * its scripts live, so a beacon, a heartbeat or a tracking post fired
 * while she was looking at the form lands in the record ahead of anything
 * the press did. Reading index 0 of the whole record would then mean a
 * hold-time hCaptcha heartbeat plus a press that failed for some
 * completely unrelated reason reads as "a bot check was invoked by the
 * press" -- a confident wrong sentence about a burned application, which
 * is the one outcome worse than the vague one. ./submit.ts takes the count
 * on the safe side of the boundary and passes it as `postClickFrom`.
 *
 * The ORDERING is part of the signature and not decoration: what was
 * measured is a challenge invoked INSTEAD OF a submit, and on all three
 * runs the challenge call came before every other request. A challenge
 * host appearing later in a record is something else -- a widget loading
 * after a page transition, say -- and is deliberately not claimed here.
 */
export function detectSubmitTimeBotCheck(
  postPress: readonly { url: string }[],
): SubmitTimeBotCheck | null {
  const first = postPress[0];
  if (first === undefined) return null;
  const host = botCheckHostOf(first.url);
  if (host === null) return null;
  return { host, requestCount: postPress.length };
}

/**
 * The verdict sentence. STRICTLY OBSERVATIONAL, for a reason design §5.4
 * is emphatic about: there is no "definitely not submitted" at or past the
 * boundary, so this may name what it saw and must not conclude from it.
 * "A bot check ran instead of the submit" would be that conclusion; "the
 * first request went to this host and none matched the submit endpoint" is
 * the evidence for it, and lets her draw it herself.
 *
 * Three facts, which are exactly the three conditions its caller tested:
 * which host, which position in the sequence, and that nothing matched the
 * application system's own submit endpoint.
 */
export function submitTimeBotCheckDetail(check: SubmitTimeBotCheck): string {
  return `a bot check was invoked when Submit was pressed -- the first of the ${check.requestCount} non-GET request(s) the press produced went to ${check.host} -- and none of them matched this application system's submit endpoint`;
}
