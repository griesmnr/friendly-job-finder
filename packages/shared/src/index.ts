/**
 * Status of a single job application, as tracked by the dashboard.
 *
 * Ordered as a funnel -- "backlog" through "not_interested" -- rather than
 * alphabetically or by when each value was added, since the
 * dashboard/future UI may want to render stages in sequence. Preserve this
 * order if the set ever changes again.
 *
 * - "backlog": found, not started yet (also absorbs "shortlisted").
 * - "needs_action": in progress, blocked on the applicant's input/permission.
 * - "applied": submitted, no response yet.
 * - "heard_back": got a response, not yet characterized further.
 * - "interviewing": at least one interview stage is in progress.
 * - "offer": an offer has been extended.
 * - "rejected": explicitly rejected after applying -- by the EMPLOYER, not
 *   the applicant.
 * - "closed": the posting itself closed/expired before the applicant could
 *   apply.
 * - "not_interested" (ticket f1c6cc0): the APPLICANT declined a "backlog"
 *   or "needs_action" item before ever applying -- distinct from both
 *   "rejected" (employer-initiated, post-application) and "closed"
 *   (posting-initiated); this one is user-initiated and pre-application.
 *   Like "rejected"/"closed", a dead end, not activity -- excluded from
 *   StatusSummary's grid for the same reason, until ticket a005e8a
 *   deleted that component (Nicole: "i dont like it at all. lets axe
 *   it"), and from StatusFunnel's own FUNNEL_STATUSES for the same
 *   reason again, until ticket 10e2693 deleted THAT component too
 *   (Nicole: "I think I'm ready to let go of the funnel"). Neither
 *   component exists any more; StatusFilterPills is the only status
 *   signal left on the dashboard, and it shows every status, this one
 *   included.
 *   Withdrawing an application you've ALREADY applied to is a distinct,
 *   harder question this status does not cover -- deferred, not solved
 *   here.
 */
export type ApplicationStatus =
  | "backlog"
  | "needs_action"
  | "applied"
  | "heard_back"
  | "interviewing"
  | "offer"
  | "rejected"
  | "closed"
  | "not_interested";

export const APPLICATION_STATUSES: readonly ApplicationStatus[] = [
  "backlog",
  "needs_action",
  "applied",
  "heard_back",
  "interviewing",
  "offer",
  "rejected",
  "closed",
  "not_interested",
];

export function isApplicationStatus(value: string): value is ApplicationStatus {
  return (APPLICATION_STATUSES as readonly string[]).includes(value);
}

/**
 * How a candidate's seniority sits against the level a posting is written
 * for, one of the fields a per-(user, job) Claude scoring call returns
 * (epic 9e55f38; see apps/api/src/matching/scoring.ts). Lives here, not
 * local to apps/api, for the same reason StatusEventSource below does:
 * applications.level_fit (see the add-match-scoring-columns-to-applications
 * migration) will surface on GET /applications once a later ticket in the
 * epic adds it to ApplicationResponse, and apps/web needs a type to
 * consume that without duplicating the enum.
 *
 * Ported from the reference app's own LevelFit
 * (.reference/llm-job-search-orchestrator, ticket b182bde there) --
 * judged by the scoring call SEPARATELY from matchScore: "well_matched"
 * is not "a high score", it is "the posting's stated level and this
 * candidate's level agree".
 */
export type LevelFit = "underqualified" | "well_matched" | "overqualified";

export const LEVEL_FITS: readonly LevelFit[] = ["underqualified", "well_matched", "overqualified"];

export function isLevelFit(value: string): value is LevelFit {
  return (LEVEL_FITS as readonly string[]).includes(value);
}

/**
 * Provenance of a status event: did a person log it by hand ("manual"), did
 * it come from parsing an email ("email"), did the app's own live job
 * search find the posting and record it ("search" -- ticket 615f83c; always
 * a "backlog" event, the first one on an application that search created),
 * or did ApplyBot itself write it ("applybot" -- ticket 483bb56, a pause
 * moving the application to "needs_action" and a resume moving it back off
 * that; see src/applybot/jobs.ts's pauseApplyJobForQuestions and
 * resumeApplyJob). Lives here rather than local to apps/api because it is
 * part of GET /applications's public response shape (see
 * ApplicationStatusEventResponse below) -- apps/web depends only on this
 * package, not on apps/api, so a type the web app needs to consume the
 * API's response has to live where apps/web can actually import it.
 *
 * Mirrors the status_events.source CHECK constraint (see apps/api's
 * add-search-to-status-events-source and
 * add-applybot-to-status-events-source migrations). Adding a value here
 * does NOT widen that constraint -- it needs its own migration, as
 * "search" and "applybot" both did.
 */
export type StatusEventSource = "manual" | "email" | "search" | "applybot";

/**
 * The wire contract for GET /applications (apps/api/src/applications/routes.ts).
 *
 * Defined here, not in apps/api, specifically so apps/web can type its fetch
 * calls against the exact shape the API returns instead of guessing at or
 * duplicating it -- the whole reason the dashboard API and the dashboard
 * page are separate tickets.
 */
export interface ApplicationStatusEventResponse {
  id: string;
  status: ApplicationStatus;
  /** ISO 8601 timestamp string (JSON has no Date type). */
  detectedAt: string;
  source: StatusEventSource;
  rawNote: string | null;
}

/**
 * THE FOUR DIMENSIONS A MATCH SCORE IS MADE OF (ticket 5d0c45f).
 *
 * -----------------------------------------------------------------------
 * WHY THIS EXISTS AT ALL
 * -----------------------------------------------------------------------
 *
 * Nicole ran the tailoring feature twice on 2026-12-18 and got 80% -> 80%
 * and 72% -> 72%. Two flat results across an 8-point spread is evidence
 * about the INSTRUMENT, not about the suggestions: the scorer was built to
 * RANK JOBS (ticket dc340aa), which needs years, titles and stack, and a
 * model asked for one bare 0-100 integer answers on multiples of five, so
 * a real 3-point gain has nowhere to land.
 *
 * Asking for four components and DERIVING the total fixes both halves of
 * that. The total gets finer than multiples of five (see
 * deriveMatchScore's arithmetic), and -- the actual point -- a flat total
 * can now be told apart from a flat scorer: keywordCoverage 55 -> 80 under
 * a total that stayed 80 is tailoring working and the headline being too
 * blunt to show it, whereas four flat components under a flat total is the
 * scorer not responding to wording at all. Nothing downstream of this
 * ticket (the length cap, story-level prompting, the truthfulness
 * question) can be decided without that distinction.
 *
 * -----------------------------------------------------------------------
 * WHY THESE FOUR, AND NOT SOME OTHER DECOMPOSITION
 * -----------------------------------------------------------------------
 *
 * The constraint that rules most candidate decompositions out is that
 * `levelFit` ALREADY judges seniority separately, and SCORING_PREAMBLE
 * (apps/api/src/matching/scoring.ts) explicitly forbids lowering the match
 * score for having MORE experience than a posting asks for. So "seniority"
 * cannot be a component here without contradicting a field that already
 * exists -- `experienceDepth` is deliberately about whether the relevant
 * experience is DEEP ENOUGH, one-directional, never a penalty for being
 * above the line.
 *
 * The other three split the question a screener actually asks into the
 * parts that respond to DIFFERENT remedies:
 *
 *  - `skillsMatch` responds to having the skill, or not. Tailoring cannot
 *    move it honestly.
 *  - `domainFit` responds to having worked in the space. Tailoring cannot
 *    move it honestly either.
 *  - `keywordCoverage` responds to WORDING -- the posting's own
 *    terminology appearing in the resume -- and is the ONLY one of the
 *    four that tailoring is supposed to move. That is why it is here: it
 *    is the dimension the tailoring measurement is actually about.
 *
 * So a flat total with a moved keywordCoverage says "wording-shaped gap,
 * closed", and a flat total with a flat keywordCoverage and low
 * skillsMatch says "credentials-shaped gap, tailoring is the wrong tool" --
 * which is the diagnosis this whole ticket exists to produce.
 */
export interface MatchScoreComponents {
  /** 0-100. How much of what the posting asks for the candidate can actually do. */
  skillsMatch: number;
  /** 0-100. Whether the relevant experience is deep enough. Never a penalty for exceeding. */
  experienceDepth: number;
  /** 0-100. Familiarity with the industry/problem space the posting sits in. */
  domainFit: number;
  /** 0-100. How much of the posting's OWN language the resume uses. The wording-shaped one. */
  keywordCoverage: number;
}

/**
 * The components in display order -- skills first, wording last, which is
 * both the weight order and the "how hard is this to change" order. Every
 * UI that lists components iterates THIS, so adding a fifth dimension
 * reaches every reader at once instead of needing each one found by hand.
 */
export const MATCH_SCORE_COMPONENT_KEYS: readonly (keyof MatchScoreComponents)[] = [
  "skillsMatch",
  "experienceDepth",
  "domainFit",
  "keywordCoverage",
];

/**
 * WEIGHTS OUT OF 100, NOT FRACTIONS OF 1, and they must sum to exactly
 * 100 -- see deriveMatchScore for why integers matter here.
 *
 * skillsMatch dominates because it is what a screener rejects on. The
 * other three are real but secondary, and keywordCoverage in particular is
 * weighted to MATTER (20) without being able to carry a resume on its own:
 * a resume that merely parrots the posting's vocabulary can reach 20 of
 * 100 from this dimension and no more, which is the honest ceiling for
 * what wording alone is worth. Setting it much higher would let tailoring
 * manufacture a score it has not earned -- exactly the "the number moved
 * but nothing is true" failure Nicole has ruled out twice elsewhere.
 */
export const MATCH_SCORE_COMPONENT_WEIGHTS: Readonly<Record<keyof MatchScoreComponents, number>> = {
  skillsMatch: 40,
  experienceDepth: 25,
  domainFit: 15,
  keywordCoverage: 20,
};

/** Short, plain-language names for the four. Used by apps/web wherever a
 * component is shown to a person -- the field names themselves are not
 * copy. */
export const MATCH_SCORE_COMPONENT_LABELS: Readonly<Record<keyof MatchScoreComponents, string>> = {
  skillsMatch: "Skills",
  experienceDepth: "Experience depth",
  domainFit: "Domain fit",
  keywordCoverage: "Keyword coverage",
};

/**
 * THE TOTAL IS DERIVED, NEVER ASSERTED. The scoring call does not return a
 * `matchScore` at all any more (see SCORING_SCHEMA in
 * apps/api/src/matching/scoring.ts): it returns the four components and
 * this computes the headline from them. Asking a model for both would let
 * them disagree, and then there are two numbers and no way to tell which
 * one is the score.
 *
 * INTEGER ARITHMETIC BEFORE THE DIVIDE, deliberately: the weights are
 * whole numbers summing to 100, so the numerator is an exact integer and
 * the only rounding is the single Math.round at the end. Summing 0.4 +
 * 0.25 + 0.15 + 0.2 in floating point does not give exactly 1, and a total
 * that is 79.99999999999999 before rounding is a bug waiting for the one
 * input where it crosses a .5 boundary the wrong way.
 *
 * WHY THIS IS FINER THAN A BARE INTEGER WAS. A model asked for one 0-100
 * number answers on multiples of five. Asked for four, it still answers
 * each on multiples of five -- but 5 points of domainFit is 0.75 of a
 * total point and 5 points of keywordCoverage is 1, so the total lands
 * anywhere, and the 3-point gain Nicole could not see before now has
 * somewhere to be. The granularity comes from the WEIGHTS, not from
 * hoping the model gets more precise.
 *
 * Math.round, not floor or ceil: the stored column is an integer with a
 * 0-100 CHECK (see the create-application-resume-scores migration), and
 * each component is itself 0-100, so a weighted mean of them cannot leave
 * that range -- there is no clamp here because there is nothing to clamp.
 */
export function deriveMatchScore(components: MatchScoreComponents): number {
  const weighted = MATCH_SCORE_COMPONENT_KEYS.reduce(
    (total, key) => total + components[key] * MATCH_SCORE_COMPONENT_WEIGHTS[key],
    0,
  );
  return Math.round(weighted / 100);
}

/**
 * Runtime shape check for a value that claims to be MatchScoreComponents --
 * used on BOTH untrusted boundaries this type crosses: the model's reply
 * (parseScoringResponse) and a jsonb column read back out of Postgres
 * (mapJoinedScoreRow). The column is jsonb, so unlike the integer
 * `match_score` beside it there is no CHECK constraint standing behind it;
 * this function is the whole of the enforcement.
 *
 * Every component must be an integer 0-100. A non-integer would make the
 * derived total depend on precision nothing else in the pipeline carries,
 * and an out-of-range one would be a total outside 0-100, which the
 * match_score CHECK would then reject as a raw Postgres error instead of a
 * named one.
 */
export function isMatchScoreComponents(value: unknown): value is MatchScoreComponents {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return MATCH_SCORE_COMPONENT_KEYS.every((key) => {
    const component = record[key];
    return (
      typeof component === "number" &&
      Number.isInteger(component) &&
      component >= 0 &&
      component <= 100
    );
  });
}

/**
 * ==========================================================================
 * THE SCORER'S MEASURED NOISE FLOOR (ticket ff3402d, measured by 35868e6)
 * ==========================================================================
 *
 * THE SCORER IS NOT A RULER. Two scoring calls over the SAME document
 * return different numbers, and this records how different, because the
 * product renders a before/after pair and had been attributing 100% of
 * that pair's difference to the user's edits.
 *
 * WHERE THE NUMBERS COME FROM. Ticket 35868e6 made FIFTEEN scoring calls
 * over byte-identical resume bytes against one byte-identical posting --
 * recorded, and recomputable, in apps/api/scripts/artifacts/
 * 35868e6-attribution.json and 35868e6-attribution-run2.json (`variant:
 * "baseline"` samples; 5 in the first, 10 in the second). Measured against
 * main at d1af340, SCORING_MODEL `claude-sonnet-5-5` at effort "medium".
 * DO NOT RE-MEASURE TO CHECK THESE: every sample is a billed API call.
 *
 * Derived totals ran 56.1 to 61.2 (sd 2.25). Per-component observed
 * ranges, which are the four numbers below:
 *
 *     skillsMatch       68 - 72    span 4   (two values, nothing between)
 *     experienceDepth   72 - 78    span 6   (two values)
 *     domainFit         22 - 30    span 8   (three values)
 *     keywordCoverage   38 - 42    span 4   (three values)
 *
 * THE DISTRIBUTION IS BIMODAL, NOT GAUSSIAN, which is why these are
 * OBSERVED RANGES and not multiples of a standard deviation. Seven of the
 * fifteen calls returned the identical vector (72, 78, 30, 42) = 61.2 and
 * the other eight sit in a low cluster at 56.1-58.1; skillsMatch and
 * experienceDepth take two values each and move together at r = 1.00. A
 * five-point swing here is not a two-sigma event, it is a mode flip: EIGHT
 * of the fifteen draws landed low, so 53% per draw, and a +/- 2 sd band
 * computed from sd 2.25 would understate it. (An earlier version of this
 * comment said 47%, which is the share that landed HIGH -- 7 of 15.)
 *
 * WHAT THAT DOES TO A BEFORE/AFTER PAIR. Treating those fifteen samples as
 * before/after pairs on a document that DID NOT CHANGE -- 210 ordered
 * pairings, counted ON THE ROUNDED INTEGER TOTALS, because integers are
 * what deriveMatchScore returns and what compareMatchScores therefore
 * compares (the derived decimals give a slightly different table -- 31.9%,
 * 28.1%, 26.7%, 16.7%, 10.0%, 0.0% -- and quoting those beside an integer
 * comparison is how the earlier version of this comment misdescribed its
 * own band):
 *
 *     |delta| >= 1 point    75/210   35.7%  each way
 *     |delta| >= 2 points   60/210   28.6%
 *     |delta| >= 3 points   56/210   26.7%
 *     |delta| >= 4 points   49/210   23.3%
 *     |delta| >= 5 points   28/210   13.3%
 *     |delta| >= 6 points    0/210    0.0%
 *
 * The integer null deltas run EXACTLY -5 to +5, inclusive at both ends.
 *
 * and 28 of the 210 (13.3%) have ALL FOUR components strictly down at
 * once, which is the exact shape Nicole reported from a real run on
 * 2026-12-24 ("71% to 65% ... Skills 80 to 74, Experience depth 85 to 78,
 * Domain fit 30 to 22, Keyword coverage 68 to 62"). Her ticket read "not
 * one axis -- all of them" as evidence AGAINST noise. It is the opposite:
 * all four down together is this scorer's noise signature.
 *
 * ==========================================================================
 * THESE ARE A DESCRIPTION, NOT A BOUND. SAY SO WHENEVER YOU QUOTE THEM.
 * ==========================================================================
 *
 * The 210 pairings are drawn from fifteen samples, so their uncertainty is
 * that of n = 15 and the tail has resolution about 1/15. "0 of 210 pairings
 * reached 6" is NOT "a 6-point move cannot be noise" -- fifteen draws
 * cannot bound the tail of a bimodal distribution. It is also ONE document
 * against ONE posting; a different pairing may be noisier or quieter. So
 * the right sentence about a 6-point move is "it exceeds the largest move
 * seen in fifteen draws", never "it is outside the null band".
 *
 * WHY THE BAND IS 5 AND NOT 4, WHICH IS THE WHOLE DECISION. The two costs
 * pull opposite ways, and both are measured on these artifacts. Pairing
 * each of the 15 unchanged-document samples against each of the 15 samples
 * of the SAME document with every tailoring suggestion applied (225
 * pairings, real mean effect +6 on integers) gives the second column.
 * A band of N reports a direction when |delta| > N:
 *
 *                  false DIRECTION on an        real improvement
 *      band        unchanged document           called "no change"
 *      ----        ------------------------     ------------------
 *        3         23.3% each way, 46.7%              0.0%
 *        4         13.3% each way, 26.7%             15.6%
 *        5          0.0%                             28.0%
 *        6          0.0%                             46.7%
 *
 * FIVE IS THE SMALLEST BAND WITH ZERO FALSE DIRECTIONS IN THE DATA. That
 * is the argument, and it is stronger than "5.1 was the observed range":
 * at band 4 the product would tell a user which way their unchanged resume
 * moved on 26.7% of pairs -- 13.3% of them being told it got WORSE, which
 * is precisely Nicole's complaint reproduced by the fix meant to answer it.
 * And 6 buys nothing on the left column while costing 19 more points on
 * the right, so there is no case for going wider.
 *
 * SO THE BAND HIDES 28% OF THE REAL IMPROVEMENTS THIS SCORER CAN PRODUCE.
 * THAT IS THE HONEST OUTCOME, not a defect of the band: the real effect
 * (+6 mean) and the null spread (-5 to +5) are the same size, so ONE
 * SAMPLE EACH SIDE CANNOT RESOLVE IT, and saying "no measurable change" is
 * what an instrument at its resolution limit should say. Buying that
 * resolution back means reducing the scorer's variance (more samples,
 * lower temperature, a tighter rubric), which is a separate and harder
 * ticket -- 35868e6's own scope says so. Widening or narrowing this band
 * cannot buy it.
 */
export const SCORE_NOISE_FLOOR: {
  readonly total: number;
  readonly components: Readonly<Record<keyof MatchScoreComponents, number>>;
} = {
  /**
   * The largest INTEGER total move observed between two scorings of an
   * UNCHANGED document. The integer null deltas run exactly -5 to +5, so a
   * reportable move is one STRICTLY GREATER than 5 -- 6 points, the first
   * magnitude no pairing of the fifteen null samples reached.
   *
   * NOT 4, and not 6. Four would report a direction on 26.7% of unchanged
   * pairs; six would suppress 6-point moves, buying no further protection
   * (the left column is already zero at 5) while hiding 19 more points of
   * real improvement. The table above has both numbers. An earlier version
   * of this comment said a band of 6 would suppress "7-point moves", which
   * is off by one: `delta > 6` suppresses 6 and reports 7.
   */
  total: 5,
  /**
   * Each component's own observed null range, from the table above. These
   * are NOT derived from `total` and must not be: domainFit's span (8) is
   * twice skillsMatch's (4), so one shared figure would either let
   * domainFit noise through or hide real skills movement.
   *
   * A component is reported as having moved when it moves MORE than its
   * entry here. Nicole's reported drops were -6 skills, -7 depth, -8
   * domain, -6 keyword: under this rule the first, second and fourth are
   * still reported and the domain one is not, which is exactly what
   * 35868e6 concluded about that figure ("the -8 on domain fit is exactly
   * the null spread").
   */
  components: {
    skillsMatch: 4,
    experienceDepth: 6,
    domainFit: 8,
    keywordCoverage: 4,
  },
};

/**
 * What a before/after pair of match scores is allowed to CLAIM.
 *
 * `within_noise` is a first-class answer, not a failure: it says the two
 * numbers differ by no more than two scorings of the same unchanged
 * document differ, so this measurement cannot tell which way the document
 * moved. A UI rendering it must not pick a direction -- see
 * SCORE_NOISE_FLOOR's header for why 28% of all genuine improvements land
 * here, and why that is the instrument's resolution rather than a bug.
 */
export type MatchScoreComparison = "improved" | "worsened" | "within_noise";

/**
 * Classifies a before/after pair against the measured noise floor.
 *
 * BOTH NUMBERS MUST COME FROM COMPARABLE MEASUREMENTS. This function
 * cannot check that and does not try: a stored score from an older prompt,
 * an older rubric or an older model is not comparable to a fresh one at
 * any delta, and the fix for that is to recompute both in the same request
 * (apps/api's score-projection route, ticket ff3402d), not to widen a
 * band. The band answers only the remaining question, which is sampling
 * noise.
 *
 * STRICTLY GREATER THAN the floor, not >=: the floor IS an observed null
 * move, so a move exactly that size has been seen on a document that did
 * not change.
 */
export function compareMatchScores(before: number, after: number): MatchScoreComparison {
  const delta = after - before;
  if (delta > SCORE_NOISE_FLOOR.total) return "improved";
  if (-delta > SCORE_NOISE_FLOOR.total) return "worsened";
  return "within_noise";
}

/**
 * The components that MEASURABLY moved between two scorings of the same
 * (job, resume) pair, each with its before and after -- the tailoring
 * dialog's before/after table, and nothing else.
 *
 * WAS `changedMatchScoreComponents` UNTIL TICKET ff3402d, which renamed it
 * because its rule changed: it used to list every component whose two
 * numbers differed at all, and `!==` over a scorer with the null spans in
 * SCORE_NOISE_FLOOR lists noise as movement. The rename is deliberate
 * rather than an in-place behaviour change; there is one caller.
 *
 * WHAT A RENAME ACTUALLY BUYS, stated precisely because it is easy to
 * overclaim: it makes a REVERT fail to COMPILE rather than fail quietly.
 * It does not make the behaviour change detectable at runtime -- the tests
 * below do that, by asserting on specific sub-floor deltas. A rename is a
 * compile-time tripwire and nothing more.
 *
 * MORE THAN ITS OWN FLOOR, per component, not more than one shared figure
 * -- see SCORE_NOISE_FLOOR.components for why the four differ.
 *
 * ONLY THE ONES THAT MOVED, and that is a hard UI constraint Nicole set
 * directly when she raised clutter: "a table of eight rows where six read
 * 'no change'" is the clutter she is objecting to. So this returns an
 * array that is EMPTY when nothing moved measurably, and a caller that
 * gets an empty array renders no table at all rather than four rows of
 * zeroes.
 *
 * Returns entries in MATCH_SCORE_COMPONENT_KEYS order, not in order of how
 * much each moved: the dialog shows this directly under a before/after
 * total, and a stable row order is easier to read across two runs than one
 * that reshuffles.
 *
 * A COMPONENT CAN MOVE MEASURABLY UNDER A TOTAL THAT DID NOT, and that is
 * coherent rather than a contradiction: skillsMatch is weighted 40, so a
 * clear +10 there is +4 on the total, inside the total's own floor of 5.
 * That case is the whole point of ticket 5d0c45f ("a flat total with a
 * moved keywordCoverage says 'wording-shaped gap, closed'"), and it
 * survives this change intact.
 */
export function measurablyMovedMatchScoreComponents(
  before: MatchScoreComponents,
  after: MatchScoreComponents,
): { key: keyof MatchScoreComponents; label: string; before: number; after: number }[] {
  return MATCH_SCORE_COMPONENT_KEYS.filter(
    (key) => Math.abs(after[key] - before[key]) > SCORE_NOISE_FLOOR.components[key],
  ).map((key) => ({
    key,
    label: MATCH_SCORE_COMPONENT_LABELS[key],
    before: before[key],
    after: after[key],
  }));
}

/**
 * One checked resume's score for one application, on the wire (epic
 * 2876bb5). Moved here from apps/api/src/applications/routes.ts by ticket
 * 5326e01 (child F, the Bars dashboard card) -- see that ticket's comment
 * on ApplicationResponse's `resumeScores` field below for why this had to
 * live where apps/web can import it, and the epic's "REQUIREMENT FOR
 * CHILDREN B AND E" note (recorded against ResumeSummaryResponse/
 * ListResumesResponse) for the same rule applied earlier to the resume
 * types.
 *
 * ONE ENTRY PER RESUME THE USER HAS CHECKED FOR SCORING, scored or not --
 * see ApplicationResponse.resumeScores for the contract.
 */
export interface ApplicationResumeScoreResponse {
  resumeId: string;
  /** The user's own label for the resume (resumes.name). May need truncating to fit a bar -- epic decision 11. */
  resumeName: string;
  /**
   * 0-100, or null when this resume has not scored this job yet. NEVER read as falsy: 0 is a real score.
   *
   * DERIVED FROM `components` (ticket 5d0c45f) -- deriveMatchScore above is
   * the one definition, applied once when the score is parsed and stored,
   * never recomputed on the wire. A client that wants to know WHY this
   * number is what it is reads `components`; a client that just wants the
   * headline reads this and ignores the rest.
   */
  matchScore: number | null;
  /**
   * The four sub-scores this total was derived from, or null when this pair
   * is not scored yet (null together with every other score field here).
   *
   * WHERE THIS IS ALLOWED TO SHOW, and it is a hard constraint Nicole set:
   * the dashboard card's total stays the ONLY number on the card. These go
   * behind the existing "Why these scores" expander (collapsed by default)
   * and into the tailoring dialog's before/after. Adding a visible element
   * to the card itself fails ticket 5d0c45f.
   */
  components: MatchScoreComponents | null;
  rationale: string | null;
  levelFit: LevelFit | null;
  levelFitNote: string | null;
  strengths: string[] | null;
  gaps: string[] | null;
  /** ISO 8601, or null when this pair is not scored yet. */
  scoredAt: string | null;
}

/**
 * The ApplyBot job statuses that BLOCK re-enqueueing an application, and so
 * exactly the predicate of the `applybot_jobs_one_active_per_application`
 * partial unique index (migration 1797300000000):
 * `WHERE status IN ('queued', 'running', 'needs_human')`.
 *
 * It is deliberately NOT every `applybot_jobs.status` value. `succeeded`,
 * `failed` and `cancelled` are all outside that index on purpose -- a
 * failed attempt is freely retriable and a cancelled one is a user's own
 * decision to stop (migration 1799200000000's header argues that omission
 * at length) -- so an application whose only job is terminal is genuinely
 * re-enqueueable, and nothing here should report it as blocked.
 *
 * Mirrors ACTIVE_STATUSES in apps/api/src/applybot/jobs.ts, which is the
 * one place the predicate is written for the server.
 */
export type ApplicationApplyBotJobStatus = "queued" | "running" | "needs_human";

/**
 * The ApplyBot job currently occupying an application, when there is one
 * (ticket 3aa8f47). Carried on every ApplicationResponse so a row can tell
 * that pressing "Apply with ApplyBot" can only answer 409 -- which it could
 * not do before this field existed, because the list response said nothing
 * at all about jobs and the queue endpoint only knows about `queued`/
 * `running` (see ApplyBotQueueStatusResponse's own comment).
 *
 * At most ONE of these can exist per application: that is the
 * `applybot_jobs_one_active_per_application` unique index, not a convention
 * this response invents.
 */
export interface ApplicationApplyBotJobResponse {
  status: ApplicationApplyBotJobStatus;
  /**
   * Whether this job stopped AT OR PAST the irreversible submit boundary --
   * `phase` in ('submitting', 'submitted'), i.e. isPastSubmitBoundary() in
   * apps/api/src/applybot/jobs.ts.
   *
   * MEANINGFUL ONLY FOR `needs_human`. READ IT WITH THE STATUS, NEVER ON ITS
   * OWN -- corrected after this ticket's third review measured the claim this
   * comment used to make ("always false for `queued` and `running`, because
   * the `applybot_jobs_queued_is_pre_submit` CHECK and claimNextApplyJob's
   * predicate enforce it") and found it FALSE for `running`:
   *
   *  - `queued`: always false, and that part was right. The CHECK is
   *    `status <> 'queued' OR phase = 'queued'`, which constrains exactly
   *    this status and no other.
   *  - `running`: CAN BE TRUE. A worker that has called beginApplyJobSubmit
   *    is still `running` with `phase = 'submitting'`, and
   *    isPastSubmitBoundary('submitting') is true. Measured through the real
   *    transitions, the wire value is
   *    `{"status":"running","pastSubmitBoundary":true}` -- pinned by
   *    apps/api/test/applications.test.ts so this comment cannot rot back.
   *    It means "this attempt is mid-submission", not "it stopped there".
   *
   * The flag is NOT zeroed for the other statuses, which was the considered
   * alternative: a true value for a running job is real information about a
   * real state, and hiding it would make the field lie to keep a comment
   * simple. Ticket 8d6db9b, which needs this flag, must therefore branch on
   * `status === "needs_human"` FIRST -- it is only there that the flag
   * distinguishes the two different real situations that collapse into one
   * status:
   *
   *  - false: a PAUSE. ApplyBot stopped to ask the user something, the job
   *    is in "Needs your input", and answering or abandoning it there is
   *    the resolution.
   *  - true: a previous attempt stopped at submission and nobody knows
   *    whether it went through. It is in no list anywhere, and there is no
   *    resolution path yet (ticket 8d6db9b owns what this state should look
   *    like and what the user may do about it).
   *
   * Collapsing those two into one value is the exact bug b3235ef's review
   * caught at the HTTP layer (one `error` code for both, so apps/web
   * substituted a "see Needs your input" sentence for a job that provably
   * never appears there). This field exists so the row cannot repeat it.
   */
  pastSubmitBoundary: boolean;
}

/**
 * WHICH "ApplyBot finished and sent nothing" SHAPE a row's last run was --
 * ticket 843d8d9. Mirrors LastApplyBotOutcomeSummary["kind"] in
 * apps/api/src/applybot/jobs.ts, which is where the two are derived.
 *
 *  - `failed`: the worker stopped before the submit boundary. `error`
 *    carries the job's own sentence explaining what happened.
 *  - `succeeded-without-submitting`: the job ran to completion and never
 *    reached the submit step at all (`submit_attempted_at IS NULL`) -- the
 *    `prep_only` shape, a `prepared-only` destination decline, or an
 *    operator-originated row. There is no error, because nothing went
 *    wrong; the news is that nothing was sent.
 *
 * NEITHER IS AN ACTIVE STATUS, which is exactly why this is a separate
 * field from `activeApplyBotJob` and not another value on it: both of these
 * are terminal, both sit OUTSIDE
 * `applybot_jobs_one_active_per_application`, and the application really is
 * re-enqueueable in both cases. Folding them into `activeApplyBotJob` would
 * make a re-enqueueable row report itself as blocked.
 */
export type ApplicationApplyBotOutcomeKind = "failed" | "succeeded-without-submitting";

/**
 * WHAT APPLYBOT'S LAST RUN ON THIS APPLICATION DID, when that run finished
 * without sending anything to the employer -- ticket 843d8d9, and null
 * whenever there is nothing to say.
 *
 * THIS FIELD EXISTS BECAUSE THE SENTENCE HAD NOWHERE TO GO. Every `failed`
 * ApplyBot job carries an `error` explaining itself -- the database
 * requires one (`applybot_jobs_error_explains_status`) -- and until this
 * ticket nothing rendered it anywhere: `/applybot/jobs/needs-input` filters
 * to paused pre-submit jobs, `/applybot/jobs/queue` counts only
 * `queued`/`running`, and `activeApplyBotJob` is scoped to
 * ACTIVE_STATUSES. `failed` is in none of those three populations, so the
 * explanation landed on a row no screen showed. Nicole lost two evenings to
 * it: "it just sorta disappeared."
 *
 * IT IS INFORMATION, NOT AN ACTION, and that distinction is load-bearing
 * rather than stylistic. Ticket 8d6db9b is Nicole's decision to leave a
 * post-submit-boundary row offering nothing at all, because "nobody may
 * decide on the user's behalf whether a job that may have submitted becomes
 * requeueable". Showing what happened is not the same as offering a retry,
 * and this field carries no action, no job id and no resolution affordance
 * -- it is a sentence. (It also never DESCRIBES that state: a job stopped
 * at or past the boundary is `needs_human`, which this field excludes.)
 *
 * NULL IS THE COMMON CASE and means "ApplyBot's last run on this
 * application has nothing to report": no job at all, a job still queued or
 * running, a paused job (which has its own card in "Needs your input"), a
 * job stopped at the submit boundary (8d6db9b's state, which the row's own
 * disabled button already names), a cancelled job, or a job that really did
 * submit. The dashboard renders nothing whatsoever for null, so a user who
 * has never used ApplyBot sees exactly the row they see today.
 *
 * SELF-CLEARING: it reports the LATEST job only, so re-queuing the
 * application replaces it with `null` as soon as the new job exists. That
 * is what stops a failure from accumulating on a row indefinitely, and it
 * is why no dismiss control was added -- a dismissal would need to be
 * stored, and the state it would hide already disappears on the next
 * attempt.
 */
export interface ApplicationApplyBotOutcomeResponse {
  kind: ApplicationApplyBotOutcomeKind;
  /**
   * The job's own sentence, verbatim -- never rewritten, summarised or
   * truncated here. NON-NULL for `failed`; NULL for
   * `succeeded-without-submitting`, where the job recorded no error.
   */
  error: string | null;
  /** ISO 8601, or null in the (unreachable-by-CHECK) case of a finished job with no finished_at. */
  finishedAt: string | null;
}

export interface ApplicationResponse {
  id: string;
  company: string;
  /**
   * The job title, or null when it is UNKNOWN -- ticket a4a782c.
   *
   * Reachable only from the email import, where the classifier can be certain
   * an application was made and certain of the employer while the email never
   * names a title (42 of the 53 unresolved messages on Nicole's real import).
   * It is null and not a placeholder so the UI can say "unknown" honestly
   * instead of rendering a blank, a dash, or a string indistinguishable from
   * a title someone typed. See apps/api/src/db/types.ts's Application.role.
   */
  role: string | null;
  notes: string | null;
  /**
   * The posting's original URL, or null when there isn't one (e.g. a
   * manually-entered row with no source posting -- see
   * apps/api/src/db/types.ts's Application.jobUrl, which this mirrors).
   * Ticket f33049c: the dashboard's "Apply manually" button opens this in
   * a new tab, and only renders at all when this is non-null.
   */
  jobUrl: string | null;
  /** ISO 8601 timestamp string. */
  createdAt: string;
  /** The most recently detected status, or null if no status events have been logged yet. */
  currentStatus: ApplicationStatus | null;
  /**
   * The application's most recent status events, oldest first. Truncated to
   * a short tail (see STATUS_HISTORY_LIMIT in apps/api/src/applications/routes.ts)
   * rather than the full history -- there is currently no way to tell from
   * this array alone whether it is the complete history or a truncated one.
   */
  statusHistory: ApplicationStatusEventResponse[];
  /**
   * EXACTLY the resumes the user currently has checked for scoring
   * (resumes.selected_for_scoring, at most 3 -- epic decision 1), newest
   * upload first, each with this job's score against it or nulls if that
   * pair has not been scored yet.
   *
   * No second round trip is needed to render the Bars card (ticket
   * 5326e01): the checked set, each resume's display name, and each score
   * all arrive here. An empty array means the user has nothing checked.
   *
   * A score for a resume the user has since UNCHECKED is not included
   * (and not deleted -- re-checking brings it back). See
   * listResumeScoresForApplications in apps/api/src/db/queries.ts.
   *
   * THE SIX FLAT MATCH-SCORING FIELDS THIS TYPE USED TO CARRY (matchScore,
   * rationale, levelFit, levelFitNote, strengths, gaps -- epic 9e55f38,
   * ticket 12f2508) ARE GONE as of ticket 5326e01. Ticket 2b94cb8 kept them
   * as a derived compatibility shim (the winning checked resume's values)
   * specifically so apps/web's existing reader kept working until this
   * ticket, which owns apps/web, could update every reader to
   * `resumeScores`/`bestMatchScore` instead and retire the shim. There is
   * no remaining consumer of the flat six.
   */
  resumeScores: ApplicationResumeScoreResponse[];
  /**
   * The highest matchScore among `resumeScores`, or null if none of them
   * is scored -- epic decision 3's sort key (`GET /applications?sort=
   * best_match`), and the value the Bars card (ticket 5326e01) uses to
   * decide which bar brightens to gold (epic decision 12). NEVER a falsy
   * check: 0 is a real, winning score. This used to be byte-identical to
   * the flat `matchScore` field removed above; now that that field is
   * gone, this is the one place that value lives.
   */
  bestMatchScore: number | null;
  /**
   * CAPABILITY, never provenance (ticket 6b20ce5, which this ticket
   * reaffirms per ed55128). True iff this application has a saved
   * `application_postings` snapshot -- the only thing that actually
   * determines whether it can be scored or tailored, because
   * findUnscoredScorePairsForUser's sweep and the tailoring read path
   * both INNER/LEFT JOIN that table and nothing else.
   *
   * NOT derived from `origin` below, and the two can disagree in BOTH
   * directions: a hand-typed application (`origin: "app"`) also has no
   * posting, so this is false for it too; an imported application
   * (`origin: "email"`) that a later live search upgrades in place
   * (ed55128) gets a posting and this flips true, while `origin` stays
   * "email" forever. Reading `origin` to answer "can this be scored?" is
   * wrong either way you'd try it.
   *
   * The dashboard reads this to stop drawing a per-resume "Scoring..."
   * bar that would otherwise never resolve (ResumeScoreBars) and to not
   * offer "Tailor resume" on a row that endpoint can only ever 409 on.
   */
  hasPosting: boolean;
  /**
   * PROVENANCE, never capability -- see `hasPosting` above. Where this
   * application came from: "app" is the app or its user (live search,
   * POST /applications, the tracker import); "email" is the inbox
   * importer (epic c7015f7). Mirrors ApplicationOrigin in
   * apps/api/src/db/types.ts.
   *
   * Ticket 6b20ce5, per Nicole's 2026-12-21 direction: the dashboard uses
   * this ONLY to render a short "Added from email" label, never to
   * explain why a row can't be scored or tailored -- that explanation is
   * exactly what she asked NOT to show.
   */
  origin: "app" | "email";
  /**
   * The ApplyBot job currently occupying this application, or null when
   * there is none -- ticket 3aa8f47.
   *
   * WHY IT IS ON THE LIST RESPONSE AT ALL. Without it a row literally
   * cannot know that ApplyBot already has this application: `showApplyForMe`
   * was gated on the application's own status and nothing else, so three
   * rows Nicole had queued still offered an enabled "Apply with ApplyBot"
   * that could only ever answer 409 -- the clickable-but-does-nothing shape
   * ticket c5a5100 removed elsewhere.
   *
   * WHY NOT DERIVED CLIENT-SIDE from what the dashboard already fetches.
   * The two existing sources each cover part of the index's predicate and
   * neither covers it all: GET /applybot/jobs/queue reports `queued`/
   * `running` only (deliberately -- "busy" answers "is the bot moving",
   * and 78a59aa/b3235ef both refused to widen it), and GET
   * /applybot/jobs/needs-input filters to PRE_SUBMIT_PHASES, so a job
   * stopped at the submit boundary appears in NEITHER. Composing the two
   * would still leave one of the four blocking states offering a 409
   * button, and would make a row's own state depend on a sibling section's
   * fetch.
   *
   * ZERO EXTRA ROUND TRIPS, and that is a hard requirement rather than a
   * nicety: this list is fetched with `?limit=1000` (see apps/web's
   * listApplications), so anything per-row would be up to 1,000 requests.
   * The server answers it with ONE batched query for the whole page, the
   * same posture as `hasPosting` above -- see
   * findActiveApplyBotJobsForApplications in
   * apps/api/src/applybot/jobs.ts. Ticket de88709 (fold the per-row
   * tailored-resume fetch into this response) is the same shape of problem
   * and should follow this precedent.
   *
   * NULL MEANS "nothing is blocking an enqueue", which includes an
   * application whose only jobs are `succeeded`, `failed` or `cancelled`.
   * Those are outside the one-active-per-application index, so the
   * application really is re-enqueueable and the button must stay enabled
   * -- see ApplicationApplyBotJobStatus above.
   */
  activeApplyBotJob: ApplicationApplyBotJobResponse | null;
  /**
   * Ticket 843d8d9: what ApplyBot's LAST run on this application did, when
   * that run finished without sending anything -- and null when there is
   * nothing to say, which is most rows. See
   * ApplicationApplyBotOutcomeResponse above for the whole argument,
   * including why this is a second field rather than another value on
   * `activeApplyBotJob` (these are terminal states; that field is scoped to
   * the states that BLOCK an enqueue, and these do not).
   *
   * Answered by the same one-query-per-page posture as the three batched
   * fields above it -- findLastApplyBotOutcomesForApplications in
   * apps/api/src/applybot/jobs.ts -- for the same `?limit=1000` reason.
   */
  lastApplyBotOutcome: ApplicationApplyBotOutcomeResponse | null;
}

export interface ApplicationsPagination {
  limit: number;
  offset: number;
  /** Total applications the user has, independent of this page's limit/offset. */
  total: number;
}

export interface ListApplicationsResponse {
  applications: ApplicationResponse[];
  pagination: ApplicationsPagination;
}

/**
 * The job-source adapters a user's search preferences (ticket 6fd665c) can
 * select from. Names/ids only -- no adapter code lives in this app yet;
 * these ids match the reference repo's apps/api/src/sources/registry.ts
 * exactly (llm-job-search-orchestrator), so whichever future ticket ports
 * an adapter can key straight off this list instead of inventing an id.
 *
 * Ordered to match that registry's own listing order, not alphabetically --
 * no behavior depends on the order, but keeping it recognizable against the
 * source of truth makes a future diff against that repo easier to read.
 *
 * `himalayas` (ticket 865a655) is appended at the end rather than
 * interleaved into that borrowed order -- it has no counterpart in the
 * reference repo's registry.ts at all, so there is no "where that repo put
 * it" to match.
 */
export type DataSourceId =
  | "usajobs"
  | "greenhouse"
  | "lever"
  | "ashby"
  | "smartrecruiters"
  | "workable"
  | "recruitee"
  | "rippling"
  | "himalayas";

export const DATA_SOURCE_IDS: readonly DataSourceId[] = [
  "usajobs",
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "workable",
  "recruitee",
  "rippling",
  "himalayas",
];

export function isDataSourceId(value: string): value is DataSourceId {
  return (DATA_SOURCE_IDS as readonly string[]).includes(value);
}

/**
 * The wire contract for GET /preferences and PUT /preferences
 * (apps/api/src/preferences/routes.ts) -- a user's current search
 * preferences. Pure preference capture (ticket 6fd665c): no search
 * execution, no min_salary (removed from this ticket's scope in a
 * follow-up comment on git-bug 6fd665c -- deferred to its own later
 * ticket, not implemented here).
 */
export interface SearchPreferencesResponse {
  /**
   * True iff the user has a previously-saved search_preferences ROW, even
   * one whose titleInclude is currently empty (ticket f1e686b). This is a
   * DIFFERENT consumer of the same name and the same underlying "saved row
   * exists" signal as ApplicationPreferencesResponse.configured below --
   * ticket 910924a's original naming convention, reused rather than
   * reinvented. It is NOT a revival of ticket 910924a's own
   * search-preferences `configured` flag, which ticket 95b350a removed
   * (that one drove a save-redirect special case; every successful save
   * still redirects regardless of this flag). apps/web's PreferencesPage
   * reads this once, at load, to distinguish "never saved anything" from
   * "saved an intentionally empty titleInclude" -- only the latter must
   * never see title suggestions pre-filled or even fetched again (design
   * ticket 56050f5): an intentionally-empty saved list means the user
   * already made their own call on titles.
   */
  configured: boolean;
  /**
   * Title phrases that qualify; a posting needs ANY one of them (whole-word,
   * case-insensitive; apps/api/src/search/filter.ts). EMPTY MEANS LIVE
   * SEARCH MATCHES NOTHING: no job source is even queried. It does NOT mean
   * "no restriction" (unlike nearLocations below), because every match
   * becomes a real backlog application, and "any title" would fill the
   * tracker with every posting on every selected board. Live search is the
   * only consumer of this field; preferences storage and the preferences
   * page just save and show the list as given.
   */
  titleInclude: string[];
  /** Place names that qualify. Empty means no restriction. */
  nearLocations: string[];
  /** Accept confirmed-remote roles anywhere. */
  remoteOk: boolean;
  /**
   * Opt-in "include nearby cities" (ticket 9cdd004, epic d62da24). FALSE IS
   * THE DEFAULT AND MEANS STRICT: when false, nearLocations matches only
   * the literal place names given (unchanged from before this field
   * existed -- see apps/api/src/search/filter.ts's JobMatchCriteria
   * comment for the explicit byte-identical-when-off guarantee). When
   * true, nearLocations is additionally expanded to postings within
   * apps/api/src/search/nearbyCities.ts's NEARBY_CITY_RADIUS_MILES
   * (currently 60 miles, straight-line) of a listed place, even one that
   * never names that place literally (e.g. nearLocations ["Seattle"]
   * matching a "Bellevue, WA" posting). Has no effect at all when
   * nearLocations is empty, same as remoteOk's own "no restriction"
   * fallback above.
   */
  expandNearbyCities: boolean;
  /**
   * Reasons "include nearby cities" could not expand one or more
   * nearLocations entries, for the preferences UI to show next to the
   * checkbox (epic d62da24's "NEVER SILENT" requirement -- a user typing
   * an unrecognized or ambiguous city must see why the checkbox did
   * nothing for it, not get a silent no-op). Sourced from
   * apps/api/src/search/nearbyCities.ts's nearbyCityExpansionWarnings, one
   * call per nearLocations entry, concatenated in nearLocations' own
   * order. ALWAYS EMPTY when expandNearbyCities is false -- nothing was
   * attempted, so there is nothing to warn about, same as nearLocations
   * itself having no effect when the checkbox is unchecked. A later ticket
   * (eb99ac9) decides how this is actually DISPLAYED; this field's job is
   * only to not lose the warnings between the matching engine and the
   * wire.
   */
  nearbyCityWarnings: string[];
  /** Which of DATA_SOURCE_IDS are enabled. Empty is allowed -- it means none yet. */
  dataSources: DataSourceId[];
  /**
   * Minimum-salary threshold, whole US dollars per year, or `null` for "no
   * minimum set" (ticket a452d00, epic 550f649's child 1 -- storage + API;
   * UI wired up by child 3, ticket addb227). `null` is the normal state for
   * most users, not an error state -- same "absence means no restriction"
   * posture as nearLocations being empty.
   *
   * REQUIRED, like every other field on this response. It was briefly
   * optional (`?`) so apps/web could keep type-checking before this ticket
   * existed; now that PreferencesPage actually reads and writes it, every
   * caller must carry it through -- most importantly, PUT /preferences
   * REPLACES THE WHOLE ROW (no partial update), so a save that omits this
   * field silently clears a user's saved minimum to null. See
   * PreferencesPage.tsx's handleSave for how every save includes it, even
   * ones triggered by unrelated field edits.
   */
  minAnnualSalaryUsd: number | null;
}

/**
 * The wire contract for GET /preferences/suggested-titles
 * (apps/api/src/preferences/routes.ts, ticket c025609): job titles
 * inferred from the union of the signed-in user's analyzed resumes
 * (ticket fcd575c), for the preferences page to pre-fill as title chips.
 *
 * `suggestedTitles` holds titles the user does NOT already have and has
 * never dismissed (tickets 43b1ee8 and edda5df) -- titles she has
 * dismissed, and titles already saved in her own title_include, are both
 * subtracted before the cap is applied, so a user who already holds a
 * full set of kept titles can still be offered a genuinely new one from a
 * later resume. It is always an array, never null: "no resume", "not
 * analyzed yet", "analysis failed" and "nothing [new] to suggest" all
 * answer `[]`.
 */
export interface SuggestedTitlesResponse {
  suggestedTitles: string[];
  /**
   * True while the latest resume's analysis is still running, i.e.
   * suggestions may still arrive -- the preferences page re-asks (for a
   * bounded time) while this is true. False means `suggestedTitles` is
   * final.
   */
  pending: boolean;
}

// --------------------------------------------------------------------------
// Live search execution (ticket 395fabc, epic c8d2314): POST /search/run
// (a fire-and-forget trigger) and GET /search/status (is a search running
// right now, plus the most recent COMPLETED run's summary) --
// apps/api/src/search/routes.ts. These mirror the shapes
// apps/api/src/db/types.ts already defines for the execution engine itself
// (ticket 615f83c): SearchRun, SearchRunSourceResult, SearchRunPostingError.
// --------------------------------------------------------------------------

/** One posting a search run could not save -- mirrors
 * apps/api/src/db/types.ts's SearchRunPostingError. */
export interface SearchRunPostingErrorResponse {
  jobUrl: string;
  error: string;
}

/** One data source's outcome within a run's summary -- mirrors
 * apps/api/src/db/types.ts's SearchRunSourceResult. A failed source can
 * still have non-zero counts: postings fetched before the failure are
 * kept. */
export interface SearchRunSourceResultResponse {
  foundCount: number;
  matchedCount: number;
  newCount: number;
  failedCount: number;
  postingErrors: SearchRunPostingErrorResponse[];
  /** null when this source's fetch succeeded. */
  error: string | null;
}

/** What started a search run. 'manual' is the only value POST /search/run
 * itself can produce today; 'scheduled' is a schema placeholder for a
 * later automatic-runs preference (epic c8d2314) -- see
 * apps/api/src/db/types.ts's SearchRunTrigger. */
export type SearchRunTriggerResponse = "manual" | "scheduled";

/** One completed search run's summary, as GET /search/status's `lastRun` reports it. */
export interface SearchRunSummaryResponse {
  id: string;
  triggeredBy: SearchRunTriggerResponse;
  /** ISO 8601 timestamp string. */
  startedAt: string;
  /** ISO 8601 timestamp string -- always set, since this run is COMPLETED. */
  completedAt: string;
  newApplicationCount: number;
  /** Keyed by data source id. */
  sources: Record<string, SearchRunSourceResultResponse>;
  /**
   * A run-level failure (e.g. the database went away mid-run); per-source
   * failures live inside `sources` instead, and do not set this. null for
   * a run that completed without a run-level failure.
   */
  error: string | null;
}

/**
 * The wire contract for GET /search/status (apps/api/src/search/routes.ts,
 * ticket 395fabc): whether a search is running right now for the
 * signed-in user, plus their most recent COMPLETED run's summary.
 *
 * `running` comes from an in-process tracker
 * (apps/api/src/search/scheduler.ts), not the database -- same choice,
 * same reasoning, as SuggestedTitlesResponse.pending above: after a
 * process restart, a run that was genuinely abandoned reports `false`
 * rather than "running" forever.
 */
export interface SearchStatusResponse {
  running: boolean;
  /** null if this user has never completed a search run. */
  lastRun: SearchRunSummaryResponse | null;
}

/**
 * The wire contract for POST /search/run's 202 response: the search has
 * started in the background and has NOT finished by the time this is
 * sent. Poll GET /search/status to learn when it finishes and what it
 * found. A 409 (search already running for this user) is returned instead
 * when one already is; its body is `{ error: "search_already_running",
 * message: string }`, the same `{ error, message }` shape every other 4xx
 * in this app uses (see apps/api/src/preferences/routes.ts's badRequest).
 */
export interface SearchTriggerResponse {
  started: true;
}

// --------------------------------------------------------------------------
// Application preferences (ticket 048f161, epic c02e645): the answers a
// future apply assistant would put on a job application. STORED ONLY:
// nothing in this app reads these to apply, submit or fill anything yet.
// --------------------------------------------------------------------------

/**
 * "Prep the application but let me submit it myself" vs. "submit it on my
 * behalf". Stored as a dormant preference: nothing acts on either value
 * yet (epic c02e645).
 *
 * **`"submit_on_behalf"` NO LONGER DESCRIBES WHAT IT DOES, AS OF 2027-01-01
 * (ticket 35b79cd, step 3 of epic 389767f), AND RENAMING IT IS STEP 4'S
 * OBLIGATION. Read this before trusting the value on the wire or in the
 * database.**
 *
 * What it does now: ApplyBot opens the posting, fills the form, attaches the
 * resume and then HOLDS the live page open on the user's dashboard -- and
 * submits only when the user presses Submit on it themselves
 * (apps/api/src/applybot/submission/fill.ts's last line carries her decision
 * and the measurement behind it). ApplyBot presses Submit for nobody.
 *
 * So the LABEL on the preferences page was changed to say that ("Fill the
 * application in for me, and hold it open so I can press Submit") and the
 * old one is in `RETIRED_CLAIMS`, but this VALUE was not: renaming it is a
 * migration, and whether the mode should exist at all under any name is
 * explicitly Nicole's open question (`389767f`: "Whether `submit_on_behalf`
 * survives at all ... is NOT decided"), which step 4 settles alongside
 * retiring `prep_only`. Flagged here, rather than only next to the UI,
 * because this type is what a reader of `ApplicationPreferencesResponse`
 * or of `application_preferences.submission_mode` meets first -- and a
 * value whose name states an intention its behaviour does not have is this
 * project's signature failure, in Nicole's own words: "The one that you
 * thought was the third path, and I thought was the second path."
 *
 * Also still misnamed for the same reason and settled by the same step:
 * `FillAndSubmitCapability` in apps/api/src/applybot/submission/types.ts.
 */
export type SubmissionMode = "prep_only" | "submit_on_behalf";

export const SUBMISSION_MODES: readonly SubmissionMode[] = ["prep_only", "submit_on_behalf"];

export function isSubmissionMode(value: unknown): value is SubmissionMode {
  return typeof value === "string" && (SUBMISSION_MODES as readonly string[]).includes(value);
}

/**
 * What ApplyBot should ask for when a posting shows a salary RANGE
 * (ticket a2830b9, replacing the old yes/no "ask for the midpoint?"):
 * the bottom of the range, its midpoint, the top of the range, or a
 * fixed amount the user names separately (see
 * ApplicationPreferences.fixedSalaryAskUsd). This is a different
 * question from `minAnnualSalaryUsd` ("Never under"): that one is a
 * walk-away FLOOR, this one is what the bot actively asks for -- see
 * that field's own doc comment.
 */
export type SalaryAsk = "range_bottom" | "range_midpoint" | "range_top" | "fixed_amount";

export const SALARY_ASKS: readonly SalaryAsk[] = [
  "range_bottom",
  "range_midpoint",
  "range_top",
  "fixed_amount",
];

export function isSalaryAsk(value: unknown): value is SalaryAsk {
  return typeof value === "string" && (SALARY_ASKS as readonly string[]).includes(value);
}

/**
 * Generous upper bound on an annual salary figure, in whole US dollars per
 * year. It only exists to reject garbage: it also keeps a huge value (e.g.
 * `Number.MAX_SAFE_INTEGER`) from ever reaching the database, where the
 * relevant columns are 4-byte Postgres `integer`s (max ~2.1 billion) --
 * without this cap, a value JS can represent but Postgres cannot would fail
 * the INSERT/UPDATE and leak a raw "integer out of range" error as a 500.
 *
 * Consolidated here by ticket 5284798. Until then there were three
 * independent copies that happened to agree on 10_000_000 but had nothing
 * keeping them that way: `apps/api/src/preferences/routes.ts`
 * (`minAnnualSalaryUsd` on /preferences), `apps/api/src/application-
 * preferences/routes.ts` (`fixedSalaryAskUsd` and `minAnnualSalaryUsd` on
 * /application-preferences), and `apps/web/src/pages/PreferencesPage.tsx`
 * (a client-side pre-flight check only -- the two apps/api copies are the
 * real enforcement; a drift in the web copy alone would surface as a stale
 * client-side threshold, never a wrong stored value). ApplyBot's fill plan
 * (`apps/api/src/applybot/fields/plan.ts`) also takes this value, passed
 * in by `apps/api/src/applybot/submission/index.ts` rather than importing
 * it a fourth time.
 */
export const MAX_ANNUAL_SALARY_USD = 10_000_000;

/**
 * Plausible upper bound on years of professional experience. Unlike
 * `MAX_ANNUAL_SALARY_USD`, this is not protecting a Postgres column from
 * overflow (even `Number.MAX_SAFE_INTEGER` years would fit a 4-byte
 * `integer`) -- it exists only to reject garbage input the same way the
 * salary cap does.
 *
 * Consolidated here by ticket 115414f, following 5284798's precedent for
 * the identical shape of duplication: `apps/api/src/application-
 * preferences/routes.ts` (`yearsOfExperience` on /application-preferences,
 * the real enforcement) and `apps/web/src/lib/applicationPreferencesForm.ts`
 * (`INTEGER_FIELDS.yearsOfExperience.max`, a client-side pre-flight courtesy
 * only -- a drift there would surface as a stale client threshold, never a
 * wrong stored value).
 */
export const MAX_YEARS_OF_EXPERIENCE = 80;

/**
 * Upper bound on `maxTravelPercent`, a 0-100 percentage field. Unlike the
 * two constants above, this number is not an independent business
 * decision -- it is the mathematical maximum of "percent" itself, so there
 * is no realistic scenario where the two copies could drift to different
 * but still-defensible values the way a salary or experience cap might.
 * Consolidated anyway by ticket 115414f for one reason that survives
 * scrutiny: so `INTEGER_FIELDS` below is either all shared-imported bounds
 * or none, not a mix that reads arbitrary.
 *
 * CORRECTED by that ticket's opus review, 2026-12-30: this comment also
 * claimed consolidation gave "a future decision to cap travel below 100 ...
 * one place to make it". That is FALSE, and the review named the other two.
 * Capping travel at 60 would need (a) this constant, (b) a NEW migration
 * re-adding `max_travel_percent BETWEEN 0 AND N` -- otherwise the route
 * rejects 70 with a 400 while the database happily holds it -- and (c) a
 * deliberate decision NOT to touch `singlePercentageIn`
 * (`apps/api/src/applybot/fields/vocabulary.ts`), which bounds a percentage
 * parsed out of a third party's job posting and must not follow this cap.
 * Three places, one of which must deliberately not change.
 *
 * On (b): do NOT make the migration import this constant. A migration is a
 * frozen historical record; templating a live value into its CHECK means a
 * database built from scratch gets the new bound while an existing one keeps
 * the old, with identical migration history. A new migration written at the
 * moment of the decision, with that moment's literal, is the only safe shape.
 *
 * Previously two independent copies that happened to agree on 100:
 * `apps/api/src/application-preferences/routes.ts` (the real enforcement)
 * and `apps/web/src/lib/applicationPreferencesForm.ts`
 * (`INTEGER_FIELDS.maxTravelPercent.max`, a pre-flight courtesy only).
 */
export const MAX_TRAVEL_PERCENT = 100;

/** Skill ratings are whole numbers in this inclusive range (e.g. Python 7/10). */
export const SKILL_RATING_MIN = 0;
export const SKILL_RATING_MAX = 10;

/**
 * The wire contract for PUT /application-preferences
 * (apps/api/src/application-preferences/routes.ts), and the body of what
 * GET answers.
 *
 * PUT is a full replace: EVERY key below must be present (same rule as PUT
 * /preferences, and for the same reason: a missing key must never be read
 * as "clear this"). Nullable fields use `null` to mean "not answered", which
 * is deliberately different from `false`: an unanswered "Are you authorized
 * to work in the US?" must never be read by a future apply assistant as
 * "No". Strings are trimmed, and a string that is empty after trimming is
 * stored as `null`.
 *
 * Booleans are phrased positively ("requiresSponsorship", not
 * "noSponsorship") so `true` always means "yes" to the question as written.
 *
 * Voluntary disclosures (race, gender, veteran, disability, pronouns) are
 * NOT here: they live in their own table and their own endpoints (see
 * VoluntaryDisclosures below).
 */
export interface ApplicationPreferences {
  // Basics
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  linkedinUrl: string | null;
  githubUrl: string | null;

  // Eligibility
  authorizedToWorkInUs: boolean | null;
  requiresSponsorship: boolean | null;
  usCitizen: boolean | null;
  canStartImmediately: boolean | null;

  // Location
  currentLocation: string | null;
  willingToRelocate: boolean | null;
  officeDaysOk: boolean | null;
  /** Most travel the user accepts, as a whole percentage 0-100 (e.g. 40). */
  maxTravelPercent: number | null;

  // Pay
  /**
   * What to ask for when a salary RANGE is posted. Null means "not yet
   * chosen" -- there is no default, and the UI must show no selection
   * rather than guessing. Not backfilled from the old
   * `acceptsPostedSalaryMidpoint` boolean this field replaced: `false`
   * there meant "don't ask for the midpoint", which does not say which of
   * the other three answers the user would actually want.
   */
  salaryAsk: SalaryAsk | null;
  /**
   * The amount to ask for when `salaryAsk` is "fixed_amount". Null
   * whenever salaryAsk is anything else (including null). Deliberately a
   * SEPARATE field from `minAnnualSalaryUsd` below -- conflating them
   * would silently change the meaning of both: "Never under" is a
   * walk-away FLOOR, while this is what the bot actively ASKS FOR. A user
   * can sensibly have a floor of 100k and ask for 140k.
   */
  fixedSalaryAskUsd: number | null;
  /**
   * "Never under $X": annual, whole US dollars. This is NOT the same
   * field as search_preferences.min_annual_salary_usd (ticket a452d00):
   * that one filters which postings the user ever SEES; this one tells
   * ApplyBot the floor it must never accept. Same number in both places
   * is a plausible coincidence, not a given -- they are stored, labeled
   * and validated completely independently.
   */
  minAnnualSalaryUsd: number | null;

  // Opt-ins: always a real boolean, false unless the user turns it on.
  optInNewsletters: boolean;
  optInJobAlerts: boolean;
  optInSms: boolean;
  optInWhatsapp: boolean;

  // Background
  hasOutsideBusiness: boolean | null;
  hasNonCompete: boolean | null;
  hasGovernmentTiesOrConflicts: boolean | null;
  /** Consent: false unless the user explicitly gives it. */
  backgroundCheckConsent: boolean;

  // Experience
  /** Whole years. */
  yearsOfExperience: number | null;
  /**
   * Skill name -> whole-number rating SKILL_RATING_MIN..SKILL_RATING_MAX,
   * e.g. `{ "Python": 7 }`. A map rather than one field per skill so new
   * skills need no schema change. Key order is not preserved.
   */
  skillRatings: Record<string, number>;
  aiToolsUsed: string[];

  // Misc
  howDidYouHearAboutUs: string | null;
  /**
   * "I consent to you uploading my resume for me." A BLANKET grant: it
   * covers resumes already uploaded as well as later ones, not one resume
   * at a time (Nicole, git-bug 048f161 comment, 2026-12-07). False unless
   * the user explicitly gives it.
   */
  resumeUploadConsent: boolean;
  /**
   * "ApplyBot may pick WHICH resume to send, instead of asking me every
   * time" (ticket 17cb833, Nicole's own design, 2026-12-31): "we should
   * explain ApplyBot's default behavior is to upload the highest scoring
   * resume, including tailored ones that are often the highest score. If
   * you don't like that default behavior, don't consent to us uploading a
   * resume for you and choose which one you want each time."
   *
   * A DIFFERENT GATE FROM `resumeUploadConsent` ABOVE, and the pair is easy
   * to confuse, so: that one decides WHETHER a resume is attached at all
   * (fields/plan.ts §4.1's row), this one decides WHO PICKS which file.
   * Neither implies the other. A user who grants this one but not the
   * upload consent gets a plan that attaches nothing, exactly as before --
   * and is no longer asked WHICH file. They may still be stopped ABOUT the
   * resume: a form whose file control is required becomes an `ask` on
   * `resume_consent_withheld` (fields/plan.ts's `resumeFill`), so the job
   * pauses with nothing attached. This consent removes one question, never
   * every pause.
   *
   * BINARY, AND DELIBERATELY NOT A RANKING. Nicole named the trap in the
   * same breath as the design -- "they could consent or not, and then after
   * they could consent or not, they could choose a lot of ordering" -- so
   * there is no ordering, no per-application preference and no priority
   * list here, only this boolean and a stated default. A future request for
   * ordering is a new decision, not an extension of this one.
   *
   * False unless the user explicitly gives it, which is also exactly
   * today's behaviour: ApplyBot asks.
   */
  resumeChoiceConsent: boolean;

  // Submission
  submissionMode: SubmissionMode;
}

/**
 * GET /application-preferences and PUT /application-preferences answer
 * this. `configured` is true once the user has saved application
 * preferences at least once (a row exists). Unsaved users get the defaults
 * with `configured: false`. This is the application-preferences signal for
 * the dashboard nudge and the "Apply for me" button (epic c02e645); it has
 * nothing to do with search preferences.
 */
export interface ApplicationPreferencesResponse extends ApplicationPreferences {
  configured: boolean;
}

/**
 * GET /application-preferences/nudge-dismissed, and what POST
 * /application-preferences/dismiss-nudge answers after setting it: whether
 * the signed-in user has permanently dismissed the dashboard's
 * ApplicationPreferencesNudge via its "No thanks" button (ticket df4a5db).
 * Deliberately a separate resource from ApplicationPreferencesResponse
 * above, not a field tacked onto it: this is independent of `configured` --
 * a user can dismiss the nudge without ever saving application
 * preferences, and the dismissal is never undone by saving them later (the
 * two conditions are OR'd, not coupled, by the dashboard's render check).
 * A user who has never dismissed it gets `{ dismissed: false }`, never a
 * 404.
 */
export interface ApplicationPreferencesNudgeDismissedResponse {
  dismissed: boolean;
}

// Voluntary disclosures. Each field is single-choice from a fixed list, and
// "decline_to_answer" is one real choice among the others, never a forced
// default. `null` means the user has not answered at all, which is not the
// same as declining. The lists follow the categories US employers' EEO,
// VEVRAA and Section 503 self-identification forms use.

export const RACE_OPTIONS = [
  "american_indian_or_alaska_native",
  "asian",
  "black_or_african_american",
  "hispanic_or_latino",
  "native_hawaiian_or_other_pacific_islander",
  "white",
  "two_or_more_races",
  "decline_to_answer",
] as const;
export type RaceOption = (typeof RACE_OPTIONS)[number];

export const GENDER_OPTIONS = ["female", "male", "non_binary", "decline_to_answer"] as const;
export type GenderOption = (typeof GENDER_OPTIONS)[number];

export const VETERAN_STATUS_OPTIONS = [
  "protected_veteran",
  "not_a_protected_veteran",
  "decline_to_answer",
] as const;
export type VeteranStatusOption = (typeof VETERAN_STATUS_OPTIONS)[number];

export const DISABILITY_STATUS_OPTIONS = [
  "has_disability",
  "no_disability",
  "decline_to_answer",
] as const;
export type DisabilityStatusOption = (typeof DISABILITY_STATUS_OPTIONS)[number];

export const PRONOUN_OPTIONS = ["she_her", "he_him", "they_them", "decline_to_answer"] as const;
export type PronounOption = (typeof PRONOUN_OPTIONS)[number];

/**
 * The wire contract for GET/PUT /application-preferences/voluntary-disclosures,
 * and what GET answers. Stored in its own table, separately from
 * ApplicationPreferences, and deletable on its own with DELETE on the same
 * path (Nicole, git-bug 048f161 comment, 2026-12-07). PUT is a full replace:
 * all five keys required, each one of its options or null.
 */
export interface VoluntaryDisclosures {
  race: RaceOption | null;
  gender: GenderOption | null;
  veteranStatus: VeteranStatusOption | null;
  disabilityStatus: DisabilityStatusOption | null;
  pronouns: PronounOption | null;
}

// --------------------------------------------------------------------------
// Resumes (epic 2876bb5). These three moved here from
// apps/api/src/resumes/routes.ts by ticket 7dff538 (epic child E) -- see
// that ticket and the epic's "REQUIREMENT FOR CHILDREN B AND E" comment.
// Child A (63b9edb) deliberately defined them LOCALLY in routes.ts instead
// of here, because that ticket had no web caller and no permission to
// touch apps/web; the epic flagged that whichever of child B (splash
// upload) or child E (preferences picker) landed first would need a real
// web caller for these shapes and MUST move them here rather than
// re-declare them, to avoid the exact drift every other *Response type in
// apps/web/src/lib/api.ts already avoids by importing from this package.
// Child E landed the move.
// --------------------------------------------------------------------------

/**
 * The wire shape for a resume everywhere it's returned to a signed-in
 * client -- GET /resumes, PATCH /resumes/:id (the single resume acted on),
 * and PUT /resumes/selected-for-scoring (the whole updated list -- see
 * ListResumesResponse). Deliberately never includes file bytes (see
 * Resume's own doc comment in apps/api/src/db/types.ts).
 */
export interface ResumeSummaryResponse {
  id: string;
  name: string;
  fileName: string;
  contentType: string;
  fileSize: number;
  selectedForScoring: boolean;
  createdAt: string;
  /**
   * Ticket b16765a: true when `contentType` is a format the resume-ANALYSIS
   * step (suggested titles/summary) understands (PDF or .docx today) -- see
   * apps/api/src/resumes/analysis.ts's isSupportedResumeContentType, which
   * this is computed from directly, and which analysis.ts's own analyze()
   * dispatches on the same way, so for ANALYSIS this is a reliable
   * predictor: false means suggested titles will never arrive for this
   * resume, no matter how long the caller waits or re-polls -- that was
   * previously silent (a resume of an unrecognized format just sat with no
   * titles, indistinguishable from "analysis hasn't finished yet").
   *
   * NOT a reliable predictor for MATCH SCORING (review fix on b16765a,
   * 2026-12-15): src/matching/scoring.ts's createClaudeScoreJob does NOT
   * consult isSupportedResumeContentType -- it dispatches on the resume's
   * actual BYTES (looksLikePdf / looksLikeDocxZip), ignoring the declared
   * contentType entirely. So a resume whose declared contentType makes this
   * false (e.g. a .docm, or any mislabelled upload) can still score if its
   * bytes happen to be a readable PDF or a valid .docx zip -- formatSupported
   * false here does NOT mean "no match score", only "no suggested titles".
   * Narrowing this field to one pipeline rather than unifying the two
   * dispatch paths was a deliberate choice: scoring's byte-sniffing exists
   * to score a resume correctly labelled OR mislabelled, which is a
   * genuinely different question from "what did the upload declare", and
   * collapsing them would change scoring's own behavior, which is out of
   * this ticket's scope.
   *
   * apps/web does not yet render this field anywhere; see that ticket's PM
   * report for why (an unrelated change was active in the one page that
   * would show it) -- it is here so a web change can read it without any
   * further apps/api work.
   */
  formatSupported: boolean;
}

/** The wire contract for GET /resumes and the 200 body of PUT /resumes/selected-for-scoring. */
export interface ListResumesResponse {
  resumes: ResumeSummaryResponse[];
}

/**
 * The 200 body of POST /onboarding/resume, the pre-auth upload step
 * (ticket 95e99a7). Folded into this move per the 7dff538 ticket's
 * decision-2-revision comment (carried over from the 7d905d5 review): left
 * alone, it would have become a third response contract living only in
 * apps/api while every sibling type here is shared with apps/web.
 */
export interface OnboardingResumeResponse {
  status: "received";
}

/**
 * The 200 body of PATCH /onboarding/resume/name (ticket 5069124, epic
 * 2876bb5 decision 2's second revision). Pre-auth, authenticated purely by
 * the `fjf_resume_token` cookie POST /onboarding/resume set -- see that
 * route and apps/api/src/resumes/routes.ts's doc comment on this one for
 * the mechanism. Deliberately narrower than ResumeSummaryResponse: the
 * caller already holds, in its own cookie, the only credential this row
 * has ever needed, and already knows the file it just uploaded, so there
 * is nothing to echo back here beyond the name that was actually saved.
 */
export interface OnboardingResumeNameResponse {
  name: string;
}

/**
 * Epic 2876bb5 decision 1: storage is unlimited, but at most this many of
 * a user's resumes may be SELECTED for scoring at once -- a real cost
 * control (scoring is one Anthropic call per job x resume), not a UI
 * nicety. Moved here from apps/api/src/resumes/config.ts (ticket 7dff538's
 * review fix, F2): that file re-exports it so its existing importers
 * (src/resumes/routes.ts, src/db/queries.ts) are unaffected, and
 * apps/web/src/pages/PreferencesPage.tsx imports it too, so the server's
 * enforced cap and the UI's disabled-checkbox cap can never drift apart --
 * the exact drift this epic's REQUIREMENT FOR CHILDREN B AND E comment
 * warned about for the *Response types above, just as true for this
 * number (worse, even: a drift here means either a real cost overrun or
 * a UI that blocks a selection the server would have allowed).
 */
export const MAX_SELECTED_RESUMES_FOR_SCORING = 3;

/**
 * WHY only .docx is accepted, in the one short line Nicole authorised
 * (ticket ccec216, decided 2026-12-16; implemented by 87295d9). It names
 * the BENEFIT, not the restriction, on purpose -- "the copy is most of the
 * difference between this reading as fair and reading as arbitrary" -- and
 * it is deliberately a clause, not a paragraph: brevity was the condition
 * she attached to saying why at all ("if you want to say why very, very
 * briefly, you can").
 *
 * Lives here, in shared, for the same reason
 * MAX_SELECTED_RESUMES_FOR_SCORING above does: it is used by BOTH apps.
 * apps/web shows it at both upload surfaces (SplashPage's dropzone and
 * PreferencesPage's "Add a resume"), and apps/api puts it in the 400 a
 * refused upload answers with -- which, on the pre-auth splash path, is the
 * ONLY thing a brand-new visitor who dragged in a PDF will ever read. Three
 * copies of one sentence in three files would drift; one clause, composed
 * into each message below, cannot.
 */
export const RESUME_FORMAT_REASON =
  "so we can tailor your resume to a job without you reformatting it";

/** The agreed one-liner itself, rendered verbatim at both upload surfaces. */
export const RESUME_FORMAT_HINT = `Word (.docx) — ${RESUME_FORMAT_REASON}.`;

/**
 * What the server says when it refuses a non-.docx upload -- the same
 * reason clause, phrased for someone who has already been told no. A PDF is
 * REFUSED, not accepted-with-a-warning (ccec216: she weighed blocked
 * against warned and chose blocked), so this message has to carry the whole
 * explanation on its own.
 */
export const UNSUPPORTED_RESUME_FORMAT_MESSAGE = `Only Word (.docx) resumes are accepted — ${RESUME_FORMAT_REASON}.`;

// --------------------------------------------------------------------------
// ApplyBot fill plan (ticket 1a7b0e8, child 2 of the form-filling design in
// docs/applybot-form-filling.md). The plan is what ApplyBot decided to do
// with every control a form rendered: fill it, ask the user, or leave it
// blank. It is produced by pure functions in
// apps/api/src/applybot/fields/, shown to the user (design §6.8), and
// stored by child #3's applybot_job_questions / plan tables.
//
// These types live here rather than in apps/api because child #6 renders
// the questions and the plan in apps/web. packages/shared/src/index.ts is a
// known shared file for children #2, #6 and #7 (design §11.1): #2 defines,
// the others add.
//
// THE SAFETY PROPERTY THESE TYPES EXIST TO MAKE CHECKABLE (design §3): the
// identification layers choose a preference KEY, never a value. Every
// filled value in a plan is derived by code from the user's stored
// preferences, the posting's parsed pay range, or the control's own option
// list -- there is no field anywhere below that an LLM's output can reach.
// `ApplyBotFillValue` has no "free text from the model" variant, and
// `ApplyBotDerivation` is a closed set of code-chosen labels.
// --------------------------------------------------------------------------

/**
 * The preference keys ApplyBot may name as the source of an answer. Every
 * entry is either a real column on `ApplicationPreferences` /
 * `VoluntaryDisclosures` (asserted below by `satisfies`) or a declared
 * composite (`APPLYBOT_COMPOSITE_PREFERENCE_KEYS`).
 *
 * This list is also exactly what the layer-4 mapper is told about, and a
 * mapping naming anything outside it is rejected before it reaches the
 * plan -- which is what makes design §6.2 true ("answering requires naming
 * a stored key, and there isn't one").
 */
export const APPLYBOT_STORED_PREFERENCE_KEYS = [
  "firstName",
  "middleName",
  "lastName",
  "email",
  "phone",
  "city",
  "currentLocation",
  "linkedinUrl",
  "githubUrl",
  "authorizedToWorkInUs",
  "requiresSponsorship",
  "usCitizen",
  "canStartImmediately",
  "willingToRelocate",
  "officeDaysOk",
  "maxTravelPercent",
  "salaryAsk",
  "minAnnualSalaryUsd",
  "optInNewsletters",
  "optInJobAlerts",
  "optInSms",
  "optInWhatsapp",
  "hasOutsideBusiness",
  "hasNonCompete",
  "hasGovernmentTiesOrConflicts",
  "backgroundCheckConsent",
  "yearsOfExperience",
  "skillRatings",
  "aiToolsUsed",
  "howDidYouHearAboutUs",
  "race",
  "gender",
  "veteranStatus",
  "disabilityStatus",
  "pronouns",
] as const satisfies readonly (keyof ApplicationPreferences | keyof VoluntaryDisclosures)[];

/**
 * Keys that are not columns.
 *
 * - `fullName`: Lever renders ONE `name` control (design §2.1). The answer
 *   is composed from `firstName`/`middleName`/`lastName`; §4.1 calls that
 *   "safe and reversible". It is its own key so the plan can say honestly
 *   that three stored fields were combined, rather than attributing the
 *   value to one of them.
 * - `resumeFile`: the file input. There is no stored "answer" -- the
 *   attachment is gated by `resumeUploadConsent` and the bytes come from
 *   the user's selected resume, never from this plan.
 */
export const APPLYBOT_COMPOSITE_PREFERENCE_KEYS = ["fullName", "resumeFile"] as const;

/**
 * Preference columns that are deliberately NOT answerable keys, with the
 * reason. Exists as a drift guard: a test asserts that every key of
 * `ApplicationPreferences` is either answerable or listed here, so adding
 * a preference column forces a decision about it instead of silently
 * leaving it unmapped.
 */
export const APPLYBOT_UNFILLABLE_PREFERENCE_KEYS = {
  fixedSalaryAskUsd: "part of the salaryAsk answer, never a key of its own",
  resumeUploadConsent: "a gate on attaching the resume, not an answer to any question",
  resumeChoiceConsent: "a gate on who picks the resume, not an answer to any question",
  submissionMode: "an ApplyBot setting, not an answer to any question",
} as const satisfies Partial<Record<keyof ApplicationPreferences, string>>;

export type ApplyBotStoredPreferenceKey = (typeof APPLYBOT_STORED_PREFERENCE_KEYS)[number];
export type ApplyBotCompositePreferenceKey = (typeof APPLYBOT_COMPOSITE_PREFERENCE_KEYS)[number];
export type ApplyBotPreferenceKey = ApplyBotStoredPreferenceKey | ApplyBotCompositePreferenceKey;

export const APPLYBOT_PREFERENCE_KEYS: readonly ApplyBotPreferenceKey[] = [
  ...APPLYBOT_STORED_PREFERENCE_KEYS,
  ...APPLYBOT_COMPOSITE_PREFERENCE_KEYS,
];

export function isApplyBotPreferenceKey(value: unknown): value is ApplyBotPreferenceKey {
  return (
    typeof value === "string" && (APPLYBOT_PREFERENCE_KEYS as readonly string[]).includes(value)
  );
}

/**
 * A boolean question has a polarity, and the polarity is the one place an
 * identification layer chooses between values rather than naming a key
 * (design §3, "the one exception"). `negated` means the control asks the
 * opposite of how the preference is stored -- "do you have the right to
 * work without sponsorship?" is `requiresSponsorship` negated.
 *
 * Every negation is recorded in the plan whether it was filled or asked
 * (Nicole, 2026-12-10), so the user can see that an inversion happened.
 */
export type ApplyBotPolarity = "direct" | "negated";

/** The shape a question's answer takes, for the pause UI (design §6.8). */
export type ApplyBotQuestionShape =
  | "text"
  | "boolean"
  | "choice"
  | "multi_choice"
  | "number"
  | "date"
  | "file";

/** One option as the form offers it. `value` is what the control carries. */
export interface ApplyBotQuestionOption {
  value: string;
  label: string;
}

/**
 * THE DASHBOARD'S OWN YES/NO VOCABULARY, and the one case where the answer
 * the user sends back is a word THIS PRODUCT chose rather than one the
 * employer's form offered.
 *
 * A boolean control (a bare checkbox, or a yes/no whose form options the
 * inventory did not capture) stores as `controlKind: "choice"` with
 * `options: null`, and the needs-input card renders exactly two buttons for
 * it -- there are no form options to render. Those two buttons send these
 * two strings. Ticket 551ddf0 is the first thing that READS an answer back,
 * so it is the first thing that needs them to be a fact rather than a
 * coincidence between a literal in apps/web and a literal in apps/api:
 * matching "Yes" against a button that said "yes" would silently stop
 * consuming every boolean answer, and silently re-asking is precisely the
 * defect 551ddf0 exists to end.
 *
 * NOT a general yes/no classifier. `fields/vocabulary.ts`'s
 * `classifyYesNoOption` reads what an EMPLOYER's options mean, which is a
 * different question with a different tolerance: this pair is exact, and
 * matched exactly.
 */
export const APPLYBOT_BOOLEAN_ANSWER_YES = "Yes";
export const APPLYBOT_BOOLEAN_ANSWER_NO = "No";

/**
 * Why ApplyBot is asking. A closed set of codes, never prose: child #6
 * renders the copy, and design §4.4 item 3 is the reason
 * `salary_ask_not_chosen` and `salary_no_posting_range` are two codes
 * rather than one -- they are fixed in different places (settings vs. this
 * one application) and a single message would send the user to the wrong
 * one half the time.
 */
export type ApplyBotAskReason =
  // --- Design §1's never-answer list ---
  /** 1. Anything in the user's own words: cover letters, essays, "why us". */
  | "never_own_words"
  /** 2. Privacy notices, terms, accuracy attestations. Absolute. */
  | "never_attestation"
  /** 2. backgroundCheckConsent, but the box bundles something else in. */
  | "bundled_consent"
  /** 7. Date of birth, SSN/government ID, licence, street address, salary history, references. */
  | "never_untold_personal_data"
  /** 11. A "prove you're human" check. */
  | "never_bot_check"
  /** 12. A password / employer account. */
  | "never_credentials"
  /** 13. Payment details. */
  | "never_payment"
  /** 6. The walk-away floor is never typed into a form. */
  | "never_disclose_floor"
  // --- Design §3.1: the two readings did not agree ---
  /** Layers 3 and 4 named different keys, or disagreed on polarity. */
  | "layer_disagreement"
  /** Only the structural layer claimed it -- no second reading. */
  | "structural_only"
  /** The visible label and the accessible name materially diverge. */
  | "label_divergence"
  /** No layer-4 reading exists at all (mapper disabled or failed). */
  | "semantic_mapping_unavailable"
  /** Layer 4 named a key the rule table forbids for this control. */
  | "semantic_mapping_rejected"
  /** Layer 4 itself asked for the question to be surfaced. */
  | "semantic_requests_ask"
  /**
   * Only the model's reading claimed it, and the key is one ApplyBot will
   * not answer on a single reading (the eligibility set, pay, consent, the
   * voluntary disclosures, skill ratings).
   */
  | "semantic_only_sensitive"
  /** Design §3.1 rule 2: negated phrasing on the eligibility set. */
  | "negated_eligibility"
  // --- Design §4.1 / §4.2: there is no answer to give ---
  /** Required, and nothing claimed it: a question the preferences do not cover. */
  | "no_stored_answer"
  /** The stored answer exists but the control's shape cannot carry it. */
  | "shape_mismatch"
  /** An enum whose options may not contain the user's free-text answer. */
  | "enum_may_not_match"
  /** An enum of authorisation TYPES, which a boolean cannot answer. */
  | "authorization_enum"
  /** Work authorisation asked without naming the US. */
  | "authorization_country_unclear"
  /** A yes/no that also demands a written explanation. */
  | "explanation_required"
  /** backgroundCheckConsent is false or unset and the form asks for it. */
  | "consent_not_given"
  /** A required voluntary-disclosure question with nothing stored, or no matching option. */
  | "voluntary_disclosure_required"
  // --- Design §4.4: pay ---
  /** The user has not chosen what to ask for. Fixed once, in preferences. */
  | "salary_ask_not_chosen"
  /** Range-relative ask, but no range was parsed from this posting. */
  | "salary_no_posting_range"
  /** The computed ask is below the user's own floor. */
  | "salary_below_floor"
  /** The computed ask is outside the bound the app accepts. */
  | "salary_out_of_bounds"
  // --- Design §6.6/§8: the resume ---
  /** A resume is required and resumeUploadConsent is false (§6.6's own
   * detection bullet). */
  | "resume_consent_withheld"
  /** A resume is required and there is none to attach -- §8's chooseResume
   * seam having nothing to choose, not a §6.6 detection rule. */
  | "resume_missing"
  /** The control's `accept` excludes the stored resume's type (§6.6). */
  | "resume_type_not_accepted";

/**
 * Why a control was left blank. Only ever on an OPTIONAL control: design
 * §6.1 turns "required and not filled" into an ask, so a required skip is
 * impossible by construction (asserted by a test).
 */
export type ApplyBotSkipReason =
  /** Nothing claimed it, and it is optional (design §6.2's allowlist complement). */
  | "unclaimed_optional"
  /** A preference exists for it but holds no answer. */
  | "no_stored_answer"
  /** Nothing stored, and blank is the user's own answer to leave (never-answer item 4). */
  | "voluntary_disclosure_blank"
  /** The form offers no option that means what the user stored. */
  | "no_matching_option"
  /** Optional pay box: saying nothing is a legitimate position (design §4.4). */
  | "salary_optional"
  /** An optional control we may never answer (attestation, essay, untold data...). */
  | "never_answered"
  /** resumeUploadConsent is false, or there is nothing to attach. */
  | "resume_not_attached";

/**
 * One question, exactly as the user would read it on the form. `text` is
 * the control's VISIBLE label (design §3.1 rule 1) -- never the accessible
 * name, never a paraphrase, and never anything a model wrote.
 */
export interface ApplyBotQuestion {
  controlId: string;
  text: string;
  shape: ApplyBotQuestionShape;
  /** The control's own options, or [] when it has none. */
  options: ApplyBotQuestionOption[];
  required: boolean;
  reason: ApplyBotAskReason;
  /** The preference this would have answered, when one was identified. */
  preferenceKey: ApplyBotPreferenceKey | null;
  /**
   * The employer's own `maxlength`, structural (read off the control),
   * never derived from the label (ticket 5911aec). `null` for anything but
   * a `text` question, and for a `text` question with no attribute.
   */
  maxLength: number | null;
  /**
   * True exactly when the employer's control is a real `<textarea>` --
   * ONE structural limb, never the label and, since the ticket 5911aec
   * review fix, never `maxLength` either: a single-line `<input>` cannot
   * hold a paragraph break no matter how large its `maxlength` is, so a
   * large `maxlength` is no longer enough to set this. Always false for a
   * non-`text`-shaped question.
   */
  multiline: boolean;
}

/**
 * How a filled value was arrived at. A closed set of code-chosen labels --
 * this is never-answer item 3's "it writes down what it decided and shows
 * you", and it is also the audit trail for every interpretation step the
 * rule table is allowed to make.
 */
export type ApplyBotDerivation =
  /** The stored value, as stored. */
  | "stored"
  /** The stored boolean, inverted because the question is phrased in the negative. */
  | "negated"
  /** firstName + middleName + lastName composed into one name field. */
  | "composed_name"
  /** The form's threshold compared against the stored maximum. */
  | "travel_threshold"
  /** The enum bucket that unambiguously contains the stored value. */
  | "experience_bucket"
  /** The option that exactly matches the stored value. */
  | "exact_option_match"
  /** The intersection of the stored list with the form's options. */
  | "option_intersection"
  /** fixedSalaryAskUsd, which the DB's biconditional CHECK guarantees is present. */
  | "salary_fixed_amount"
  /** Computed from the pay range parsed from THIS posting. */
  | "salary_range_bottom"
  | "salary_range_midpoint"
  | "salary_range_top"
  /** A pre-ticked opt-in whose stored value is false, actively unticked. */
  | "opt_in_untick"
  /** The user's selected resume, attached because resumeUploadConsent is true. */
  | "resume_attachment"
  /**
   * THE USER'S OWN TYPED ANSWER to this very question, on this very job
   * (ticket 551ddf0). Every other derivation above is a code-chosen
   * interpretation of something the user stored in SETTINGS; this one is
   * the user answering the employer's question directly, in the pause card,
   * and ApplyBot repeating it back to the form verbatim.
   *
   * It is one of the two derivations whose entry may carry a NULL
   * `preferenceKey` -- `saved_answer` below is the other -- because an
   * employer-authored field need not correspond to any preference, and most
   * of the ones that pause do not. See `ApplyBotFillEntry`.
   */
  | "user_answer"
  /**
   * THE USER'S OWN TYPED ANSWER TO THE SAME QUESTION ON AN EARLIER
   * APPLICATION, which they asked to be saved for future ones (ticket
   * 6aff263, Nicole's decision `d27018f`: "save this answer for future
   * applications ... and then every future application should answer with
   * that").
   *
   * A SEPARATE LABEL FROM `user_answer`, AND THE DISTINCTION IS THE WHOLE
   * OF TICKET 6aff263. `user_answer` is this person answering THIS
   * employer's form, on this job, minutes ago -- no consent is needed to
   * repeat it back to the form they typed it into. This one crosses from
   * one employer to another, which happens ONLY because the user ticked a
   * box saying it may. So the record the plan CARRIES has to say which of
   * the two happened: "you typed this here" and "this came from an answer
   * you saved" are different sentences, and a single label would make the
   * second unsayable.
   *
   * CARRIED FOR THAT PURPOSE, NOT CURRENTLY SHOWN -- precision from the
   * `fable` review of 6aff263, which checked: plan entries do reach the
   * web, but nothing in `apps/web/src` renders `derivation` outside tests
   * today. What reads it in production is `fill`, which counts a saved
   * answer's usage from exactly this label (`recordSavedAnswerUses`). So
   * the audit trail is recorded and available; saying it is "shown to the
   * user" would be a claim about a rendering that does not exist.
   */
  | "saved_answer";

/**
 * What `fill` will put in the control. There is deliberately no variant
 * that carries model-authored text: `text` comes from a stored string,
 * `option`/`options` must be values the control itself offered, `boolean`
 * is one of two, `number` is computed from stored numbers, and `file`
 * names the resume rather than carrying it.
 *
 * `option`/`optionLabel` and `options`/`optionLabels` are two views of the
 * SAME choice: `option(s)` is what the control's DOM actually carries --
 * including HTML's own `"on"` default for a value-less checkbox/radio --
 * and is what `fill` submits, unchanged (ticket 0c6494c is explicit that
 * changing what reaches the employer is out of scope). `optionLabel(s)` is
 * the visible text the human reads for that same choice, carried
 * alongside rather than instead, so a vendor that omits `value=` (Ashby,
 * measured: 0 of 28 radio/checkbox inputs) no longer forces the plan the
 * user reviews to show the submission detail ("on") in place of the
 * answer ("Yes"). `optionLabels` is parallel to `options`, same order,
 * same length.
 */
export type ApplyBotFillValue =
  | { kind: "text"; text: string }
  | { kind: "number"; number: number }
  | { kind: "boolean"; checked: boolean }
  | { kind: "option"; option: string; optionLabel: string }
  | { kind: "options"; options: string[]; optionLabels: string[] }
  | { kind: "file"; source: "selected_resume" };

export interface ApplyBotFillEntry {
  action: "fill";
  controlId: string;
  /**
   * The preference this answer came from, or NULL when it came from the
   * user's own typed answer -- to this job's own question (ticket 551ddf0,
   * `derivation: "user_answer"`) or to the same question on an earlier
   * application, saved for reuse (ticket 6aff263, `derivation:
   * "saved_answer"`).
   *
   * NULLABLE SINCE 551ddf0, and the ask/skip entries were already nullable
   * for the same reason: an employer-authored field is not required to
   * correspond to anything in the preference model, and the question rows
   * that pause the most -- "Why do you want to work here", a company's own
   * dropdown -- correspond to nothing at all. A fill derived from a
   * preference still names it, so the audit trail is unchanged for every
   * pre-551ddf0 derivation.
   */
  preferenceKey: ApplyBotPreferenceKey | null;
  value: ApplyBotFillValue;
  derivation: ApplyBotDerivation;
  /** Recorded on every control that has a polarity, filled or not. */
  polarity: ApplyBotPolarity;
  /** The visible label, so the plan the user reviews is readable on its own. */
  label: string;
}

export interface ApplyBotAskEntry {
  action: "ask";
  controlId: string;
  preferenceKey: ApplyBotPreferenceKey | null;
  reason: ApplyBotAskReason;
  question: ApplyBotQuestion;
  polarity: ApplyBotPolarity | null;
  label: string;
  /**
   * Both numbers, in plain whole dollars, when the reason is
   * `salary_below_floor` -- design §4.4 requires the pause to state them
   * rather than clamp. Never set for any other reason.
   */
  salaryConflict?: { computedAskUsd: number; floorUsd: number };
}

export interface ApplyBotSkipEntry {
  action: "skip";
  controlId: string;
  preferenceKey: ApplyBotPreferenceKey | null;
  reason: ApplyBotSkipReason;
  /**
   * The question text, kept so the plan is honest about what was left
   * blank (design §4.2). Null only when the control has no label at all.
   */
  question: ApplyBotQuestion | null;
  label: string;
}

export type ApplyBotPlanEntry = ApplyBotFillEntry | ApplyBotAskEntry | ApplyBotSkipEntry;

/**
 * A layer-4 mapping that was thrown away before it could reach the plan.
 * Recorded rather than silently dropped: design §6.7's prompt-injection
 * row wants an attempted injection to be a visible event.
 */
export interface ApplyBotRejectedMapping {
  controlId: string;
  /** Why it was thrown away. */
  reason: // unknown_control: the mapper named a control we did not send.
  // unknown_preference_key: it named a key we did not offer.
  // forbidden_for_control: it named a key the rule table forbids here.
  // duplicate_control: it returned two mappings for one control.
  // missing_polarity: a boolean key with no polarity, so nothing says
  //   which way to answer.
    | "unknown_control"
    | "unknown_preference_key"
    | "forbidden_for_control"
    | "duplicate_control"
    | "missing_polarity";
}

/**
 * The whole plan. One entry per control in the inventory, in inventory
 * order -- the walk is over the form's controls, never over the preference
 * model (design §4.2), so a preference no form asked about appears nowhere
 * and can never cause a pause.
 *
 * `questions` is the asks in the same order, which is the list a pause
 * surfaces (design §6.8). It carries no pause/no-pause decision of its
 * own: `prep_only` renders these as "left for you" and
 * `submit_on_behalf` turns them into a pause (design §4.4 item 2) -- one
 * rule, two renderings, and the rendering belongs to the worker.
 */
export interface ApplyBotFillPlan {
  entries: ApplyBotPlanEntry[];
  questions: ApplyBotQuestion[];
  rejectedMappings: ApplyBotRejectedMapping[];
}

// --------------------------------------------------------------------------
// WHAT GETS STORED (ticket af70329, child #5, design §5.1 "plan's output is
// durable and is the whole deliverable of prep_only", §6.8's last bullet).
//
// `applybot_job_plans.plan` holds one of these, not a bare
// `ApplyBotFillPlan`: the plan a user reviews is only readable next to the
// form it was read from and the reason ApplyBot did or did not go on to
// fill it. The envelope carries those; the plan itself is unchanged and
// nested inside it.
//
// These live here rather than in apps/api because child #6 renders them.
// --------------------------------------------------------------------------

/**
 * Mirrors apps/api/src/applybot/ats/policy.ts's `DestinationPolicy`. A
 * deliberate copy rather than an import: `packages/shared` is consumed by
 * apps/web, and the policy table is ApplyBot-worker knowledge. A test pins
 * the two lists equal.
 */
export type ApplyBotDestinationPolicy = "automate" | "prepare_only" | "never";

/**
 * Why `fill` did or did not run -- design §6.3's "the record states which
 * `prepare_only` applied", so "ApplyBot didn't submit this" is never
 * ambiguous between "that's your setting" and "that site is on the careful
 * list".
 *
 * `submission_mode` is the STRUCTURAL case (§5.5): the worker was handed a
 * capability with no `fill` on it at all. `destination_policy` is the
 * DECLINED case: the worker held `fill` and `plan` refused it, because the
 * policy is only knowable once the browser has opened the posting.
 */
export type ApplyBotFillPermission =
  | { permitted: true }
  | {
      permitted: false;
      /**
       * WHICH `prepare_only` applied (design §6.3's table).
       *
       * `user_not_present` was added by ticket 98c9697 for Nicole's
       * 2026-12-29 decision -- "ApplyBot types ONLY when the user is
       * there" -- and is deliberately its own value rather than folded
       * into `submission_mode`: the user's mode is a setting they chose
       * and can change, while this one says "come back and watch", which
       * is a different sentence and a different action.
       */
      source: "submission_mode" | "destination_policy" | "user_not_present";
      /** A sentence the dashboard can show verbatim. */
      reason: string;
    };

/** What ApplyBot chose to attach. Never the bytes, and never a path. */
export interface ApplyBotPlannedResumeChoice {
  resumeId: string;
  fileName: string;
  contentType: string;
}

export interface ApplyBotPlanRecord {
  /**
   * The envelope's own version. One stored shape per number, so a reader
   * never has to guess which fields a row predates.
   */
  version: 1;
  /** The URL the form was actually read from, after any apply-link hop. */
  applyFormUrl: string;
  /** The ATS, when one fingerprinted. Data only. */
  vendor: string | null;
  destination: { policy: ApplyBotDestinationPolicy; reason: string };
  fillPermission: ApplyBotFillPermission;
  resume: ApplyBotPlannedResumeChoice | null;
  /**
   * The label of the control `submit` would click, recorded so the plan
   * says what the single click was aimed at. Null when no submit control
   * resolved -- which is itself a pause (design §5.1 step 5).
   */
  submitControlLabel: string | null;
  plan: ApplyBotFillPlan;
}

/**
 * DESIGN §5.4'S OBSERVATION RECORD (ticket 98c9697, child #8).
 *
 * What the submission observer saw, stored on the job whenever `submit`
 * did NOT reach a clean positive verdict. Its whole purpose is
 * calibration: a submit endpoint cannot be learned without a real
 * submission, Greenhouse's and Ashby's submits go out from JavaScript, and
 * the committed fixtures are sanitised of scripts -- so for those two
 * vendors there is no honest way to know the matcher in advance. Without
 * this record the un-studied-vendor default is permanent and every real
 * application ends `needs_human` forever; with it, one real application
 * per vendor turns "can never reach the positive verdict" into a matcher.
 *
 * METHOD, URL AND STATUS ONLY -- NEVER BODIES, which may contain the
 * user's answers and must not be stored a second time (§5.4, and this
 * project's own history of putting a value back into the object database
 * by quoting it in a write-up). `matchedSubmitEndpoint` is the boolean a
 * body predicate was reduced to at observation time, which is how a
 * matcher can have a `bodyPattern` without a body ever being retained.
 */
export interface ApplyBotObservedRequest {
  method: string;
  url: string;
  /** Null when the request never completed -- §5.4's "never completed" unknown. */
  status: number | null;
  /** Null when the vendor's adapter declared no matcher to compare against. */
  matchedSubmitEndpoint: boolean | null;
}

export interface ApplyBotSubmitObservation {
  /** The envelope's own version. One stored shape per number. */
  version: 1;
  vendor: "greenhouse" | "lever" | "ashby" | null;
  applyFormUrl: string;
  /**
   * What the adapter DECLARED about its submit endpoint, in its own words.
   * Recorded alongside what was seen because the two together are the
   * calibration: "this is what we expected, this is what happened".
   */
  endpoint: { kind: "declared"; derivedFrom: string } | { kind: "uncalibrated"; reason: string };
  requests: ApplyBotObservedRequest[];
  /** Was the application form still on screen after the click? (§5.4 condition 3.) */
  formStillPresent: boolean;
  /** The verdict sentence, as `submit` phrased it. Never a page value. */
  verdict: string;
}

// --------------------------------------------------------------------------
// PAUSE-AND-RESUME, SURFACED (ticket b1f1a40, child #6 of epic 7dfa30b,
// design §4.3 / §6.8 / §7.2). The wire contract for a job that stopped to
// ask the user something: its questions (stored as faithful tuples --
// question text, control shape, the user's own answer -- never normalised,
// bucketed or matched against anything, per §4.3), the fill plan it built
// before it got stuck (ApplyBotPlanRecord above), and the two actions the
// dashboard offers: answer, and resume.
//
// Mirrors apps/api/src/applybot/jobs.ts and routes.ts; apps/api does not
// import these back (same posture as the email-import block below), since
// apps/api's own ApplyJobQuestion/ApplyJob already carry the server-side
// truth and these exist only so apps/web has something typed to decode a
// fetch response into.
// --------------------------------------------------------------------------

/**
 * Mirrors apps/api/src/applybot/jobs.ts's APPLY_JOB_QUESTION_CONTROL_KINDS
 * -- what the user is being asked to DO, not the DOM-level vocabulary
 * fields/types.ts uses. A deliberate copy, like ApplyBotDestinationPolicy
 * above: apps/web depends only on this package, not on apps/api.
 */
export const APPLYBOT_QUESTION_CONTROL_KINDS = [
  "text",
  "choice",
  "multi_choice",
  "file",
  "date",
] as const;

export type ApplyBotQuestionControlKind = (typeof APPLYBOT_QUESTION_CONTROL_KINDS)[number];

/** One outstanding (or already-answered) question on a paused job. */
export interface ApplyBotPausedQuestionResponse {
  id: string;
  /** Display order within the job -- the order the form asked them in. */
  ordinal: number;
  /**
   * EXACTLY as the employer's form reads it (design §6.8) -- UNLESS
   * `structural` is true, in which case there is no form field this came
   * from at all; see `structural`'s own comment below.
   */
  questionText: string;
  controlKind: ApplyBotQuestionControlKind;
  /**
   * The option list, where there is one, verbatim from the form. `null`
   * means a plain yes/no -- the dashboard renders Yes/No itself, since
   * the form gave no option LABELS to show. A structural pause's
   * `options` is conventionally an empty array (nothing to render a
   * choice from), but -- ticket fa0a422 -- that is presentation only now:
   * see `structural` for the actual discriminant.
   */
  options: readonly ApplyBotQuestionOption[] | null;
  /**
   * True when this "question" is not about one of the form's fields at
   * all -- ApplyBot stopped on the form's SHAPE (a multi-page flow, or no
   * submit control it could resolve uniquely; design §6.5), not on
   * something it could not answer. af70329 flagged that §6.8's "question
   * text exactly as the user would read it on the form" cannot apply to
   * this case; `structural` is what lets the dashboard render it as a
   * notice about the application rather than as a malformed form field.
   *
   * Computed server-side from `applybot_job_questions.kind ===
   * 'structural'` (ticket fa0a422; previously `controlKind === "choice"
   * && options !== null && options.length === 0`, a convention that could
   * not tell a mistakenly-empty field question apart from a real
   * structural one). apps/api's isStructuralPauseQuestion is the one
   * place the rule lives; this field exists so apps/web never has to
   * re-derive it or know the column.
   */
  structural: boolean;
  /**
   * True when this question came off one of the form's OWN controls -- it
   * has a real visible label, like any other field question -- but
   * ApplyBot refuses it unconditionally on every plan: an accuracy
   * attestation, a privacy-notice acknowledgement, a pre-approval (design
   * §1 item 2). Ticket 439cdbb.
   *
   * MUTUALLY EXCLUSIVE WITH `structural`, and the difference is what the
   * dashboard tells the user. A structural notice is about the form's
   * SHAPE and there is no question to answer anywhere. An attestation IS a
   * question, and the user can answer it -- on the employer's form, not
   * here. What both share is that an answer typed into this dashboard is
   * never read: re-planning re-reads the same label and refuses again, so
   * Resume buys a duplicate question and another field-mapping call rather
   * than progress.
   *
   * Computed server-side from `applybot_job_questions.kind ===
   * 'attestation'` (apps/api's `isAttestationPauseQuestion` is the one
   * place the rule lives), for the same reason `structural` is: the label
   * is matched ONCE, by the planner, and apps/web never re-derives it.
   */
  attestation: boolean;
  /**
   * Should the dashboard offer a "save this answer for future applications"
   * checkbox beside this question? (Ticket `0974a0b`, child of Nicole's
   * saved-answers decision `d27018f`.)
   *
   * `false` for an `attestation`, a `structural` question, or a `file`
   * question ALWAYS, before anything else is even considered -- she scoped
   * saving to general questions and excluded attestations explicitly, a
   * structural pause has no question text of the form's own to classify,
   * and a `file` question has no typed-or-chosen answer on this card at
   * all for a save to attach to (apps/web's `QuestionField` renders it as
   * a plain notice, with no draft state). Otherwise this is
   * `classifyQuestionReuse`'s (apps/api's fields/reuse.ts, ticket
   * `f4caf89`) own `reusableAcrossEmployers` field, never a comparison this
   * type performs itself: that function returns three verdicts --
   * `reusable`, `company_specific` and `undecided` -- and only the first
   * offers the checkbox. `undecided` is a REAL third answer, not folded
   * into either neighbour, precisely so a caller cannot accidentally offer
   * the checkbox on it by writing `verdict !== "company_specific"`.
   *
   * NOT OFFERED BEATS OFFERED-UNCHECKED, in her own words: *"on company
   * specific ones, we simply should not offer that save check mark."* An
   * unchecked box still implies the answer could be saved and invites a
   * careless click; absence says "this one is always yours." So `false`
   * here means the dashboard renders NO checkbox at all beside this
   * question, not a disabled or unchecked one.
   *
   * Computed server-side (apps/api's routes.ts,
   * `offerSaveForFutureApplications`) in the one response mapper both read
   * paths share -- the paused-jobs list and the answers route's echo --
   * from the question's own text/control shape plus the employer name on
   * the application this question came from, never re-derived by apps/web.
   */
  offerSaveForFutureApplications: boolean;
  /**
   * The employer's own `maxlength` on this control, where one exists.
   * `null` for anything but a `text` question, and for a `text` question
   * with no attribute (ticket 5911aec). Shown to the user -- 0550509's
   * refusal for an answer that would not fit is silent from her side
   * without it, and since the ticket 5911aec review fix this counter is
   * also the ONLY signal: the card's box no longer carries a native
   * `maxLength`, because that silently truncates a pasted essay instead of
   * refusing it.
   */
  maxLength: number | null;
  /**
   * True exactly when the answer box on the employer's page is a real
   * `<textarea>` -- ONE structural limb. Since the ticket 5911aec review
   * fix this is no longer also true for a text input whose `maxLength` is
   * large: a single-line `<input>` cannot hold a paragraph break, however
   * large its `maxlength` is, so drawing a textarea over one would be a
   * box that accepts what it cannot actually submit. Computed server-side
   * from the control the question was asked against, never from
   * `questionText` -- apps/web renders a multi-line box exactly when this
   * is true and a single-line one otherwise, and must not re-derive it
   * from the label.
   */
  multiline: boolean;
  /**
   * What the user answered, exactly as given -- never normalised. `null`
   * while the question is outstanding. A single string for `text`,
   * `date` and `choice`; a list of strings for `multi_choice`.
   */
  answer: string | string[] | null;
  /** ISO 8601, or null while the question is outstanding. */
  answeredAt: string | null;
}

/** A paused job, with everything the dashboard needs to render it. */
export interface ApplyBotPausedJobResponse {
  jobId: string;
  applicationId: string;
  /**
   * The one-line human summary (`applybot_jobs.error`). A STATUS, not an
   * alarm -- Nicole rejected a prototype "5 more just landed" banner as
   * "pretty unsettling" (ticket 633c31a); this dashboard renders the
   * same way, as information the user can act on in their own time.
   */
  summary: string;
  /** ISO 8601 -- when the job stopped and surfaced to the user. */
  pausedAt: string;
  /**
   * THE JOB'S ENTIRE QUESTION HISTORY, oldest first -- not scoped to this
   * pause. `listApplyJobQuestions` has no `asked_at`/pause filter, and a
   * job that pauses more than once (answer, resume, get stuck again)
   * accumulates every round's questions here, continuing ordinals rather
   * than restarting them -- see jobs.ts's pauseApplyJobForQuestions.
   * Corrected 2026-12-26 (ticket b1f1a40 review): an earlier version of
   * this comment said "this pause's questions", which was wrong -- there
   * is no per-pause scoping anywhere in the read path.
   */
  questions: ApplyBotPausedQuestionResponse[];
  /**
   * What ApplyBot decided for every OTHER control, so the user sees what
   * it did decide and not only what it got stuck on (design §6.8's last
   * bullet). `null` only for a job that paused before a plan was ever
   * recorded, which should not happen in practice -- the plan is written
   * before any pause branch returns (design §5.1) -- but the type stays
   * honest about that rather than asserting it.
   */
  plan: ApplyBotPlanRecord | null;
}

export interface ListApplyBotPausedJobsResponse {
  jobs: ApplyBotPausedJobResponse[];
}

/** One answer, exactly as the user gave it -- a string, or a list for multi_choice. */
export interface ApplyBotAnswerInput {
  questionId: string;
  answer: string | string[];
  /**
   * Was the "save this answer for future applications" checkbox checked
   * when this answer was submitted? (Ticket `0974a0b`.) Carried on the SAME
   * write as `answer` -- Nicole's scope for this ticket is "submitted with
   * the answer, so the flag and the text are one write" -- never a second
   * round trip.
   *
   * `false` for a question whose `offerSaveForFutureApplications` was
   * `false` (no checkbox was ever on screen to check), and otherwise the
   * checkbox's own state at submit time -- `true` on the untouched default
   * path, since the control renders checked.
   *
   * CARRIED TO THE SERVER AND NO FURTHER BY THIS TICKET. Persisting it and
   * reusing it on a later application is `6aff263`'s scope, its sibling
   * under `d27018f`; this field exists so that work has something to read
   * once it lands, without a second API change.
   */
  saveForFutureApplications: boolean;
}

export interface ApplyBotAnswerQuestionsRequest {
  answers: ApplyBotAnswerInput[];
}

export interface ApplyBotAnswerQuestionsResponse {
  questions: ApplyBotPausedQuestionResponse[];
}

export interface ApplyBotResumeResponse {
  status: "resumed";
}

/**
 * Ends a structural pause (ticket 5774682) -- POST
 * /applybot/jobs/:jobId/abandon. Mirrors ApplyBotResumeResponse's shape;
 * see apps/api/src/applybot/jobs.ts's abandonApplyJob for what moving to
 * `cancelled` means and why it exists alongside resume rather than instead
 * of it.
 */
export interface ApplyBotAbandonResponse {
  status: "abandoned";
}

// --------------------------------------------------------------------------
// ENQUEUEING A JOB, AND THE QUEUE DISPLAY (ticket b3235ef, child #7 of
// epic 7dfa30b). This is the route and the button that reach
// apps/api/src/applybot/jobs.ts's enqueueApplyJob -- the queue mechanism
// already existed with zero non-test callers before this ticket. Mirrors
// POST /applications/:id/applybot-jobs and GET /applybot/jobs/queue in
// apps/api/src/applications/routes.ts and apps/api/src/applybot/routes.ts
// respectively.
// --------------------------------------------------------------------------

/**
 * What enqueueApplyJob's EnqueueOutcome collapses to on the wire, minus
 * "not-found" -- that one is a 404 with no body shape of its own (same
 * posture as every other per-user lookup in this codebase), not a 200.
 *
 *   "enqueued"       a new job was created for this application.
 *   "already-queued" this application already has a queued or running
 *                     job; pressing the button again is a no-op, not a
 *                     second job -- the ON CONFLICT the route relies on
 *                     rather than disabling the button client-side.
 *   "needs-human"     a previous job for this application is paused,
 *                     waiting on the user's answer (see jobs.ts's
 *                     ACTIVE_STATUSES comment for why that blocks
 *                     re-enqueueing that application rather than being
 *                     silently superseded). "Needs your input" (child #6)
 *                     is where the user resolves this, not here.
 */
export type EnqueueApplyBotJobStatus = "enqueued" | "already-queued" | "needs-human";

export interface EnqueueApplyBotJobResponse {
  status: EnqueueApplyBotJobStatus;
  jobId: string;
}

/**
 * The signed-in user's OWN queue -- per-user, not a single global one
 * (epic 7dfa30b's multi-user decision). `needs_human` jobs are
 * deliberately not counted here: a job parked there is not something the
 * bot is working through, it is stalled waiting on the user, and "Needs
 * your input" (child #6) already surfaces it on its own terms. Counting
 * it as "queue depth" would tell the user the bot is busy when it is
 * actually idle.
 *
 * `applicationIds` (ticket c7b29e1): every application with a `queued`
 * or `running` job right now, so a dashboard row can tell whether IT is
 * the one already queued -- `queuedCount`/`runningCount` are global
 * totals with no application attached, so they cannot answer that on
 * their own. See getApplyBotQueueStatusForUser's own doc comment in
 * apps/api's jobs.ts for the exact scope (same `queued`/`running`-only
 * rule as the counts above).
 */
export interface ApplyBotQueueStatusResponse {
  queuedCount: number;
  runningCount: number;
  applicationIds: string[];
}

// --------------------------------------------------------------------------
// WATCHING A HELD SESSION (ticket f2c6c46, step 2 of the four Nicole approved
// on 2027-01-01, epic 389767f). ApplyBot fills the form, holds the live page
// open, and streams it to her dashboard; she presses submit herself.
//
// Mirrors GET /applybot/held-session in apps/api/src/applybot/routes.ts. The
// FRAMES themselves are not typed here and never will be: they arrive over
// GET /applybot/held-session/stream as Server-Sent Events, not as a JSON
// response body, so there is nothing for a `fetch` caller to decode into.
// --------------------------------------------------------------------------

/**
 * The page ApplyBot is holding open for the signed-in user right now, if any.
 *
 * AT MOST ONE, and that is a property of the queue rather than a simplifying
 * assumption: `claimNextApplyJob` refuses a second `running` job for a user,
 * so one person cannot have two sessions held at once.
 */
export interface ApplyBotHeldSessionSummaryResponse {
  jobId: string;
  applicationId: string;
  /** ISO-8601, like every other timestamp on this wire. */
  heldAt: string;
  /** When the hold's TTL closes the page if nothing else does first. */
  expiresAt: string;
  /** The employer's page, as the held browser has it open. */
  url: string;
  title: string;
}

/**
 * `held: null` with `workerReachable: true` is the ordinary, quiet case:
 * ApplyBot is running and is not holding anything. The dashboard renders
 * NOTHING for it, on purpose -- Nicole's stated dislike of clutter ("whenever
 * a plybot queue is empty, let's hide the whole red panel") applies exactly
 * here, and "ApplyBot is not holding a page open" is not news.
 *
 * `workerReachable: false` means the worker is not running, not configured for
 * this, or did not answer in time -- deliberately collapsed into one flag,
 * because the three are one sentence to the person reading the dashboard.
 * It is NOT rendered as an error on its own either: a worker that is down
 * while nothing is held is the normal state of a machine with no jobs on it.
 */
export interface ApplyBotHeldSessionResponse {
  held: ApplyBotHeldSessionSummaryResponse | null;
  workerReachable: boolean;
}

/**
 * WHAT HER PRESS OF SUBMIT DID (ticket 35b79cd, step 3 of epic 389767f) --
 * the answer to `POST /applybot/held-session/submit`.
 *
 * FIVE OUTCOMES, AND THE DIVISION BETWEEN THEM IS "WAS ANYTHING SENT":
 *
 *   `submitted`       design §5.4's positive verdict. The employer's server
 *                     answered and the confirmation was found. The job's own
 *                     row is `succeeded`.
 *   `unresolved`      it was pressed and ApplyBot could not establish that
 *                     it went through. NOT "it failed" -- §5.4 spends a page
 *                     on why there is no "definitely not submitted" past the
 *                     click, and the row is `needs_human`, never `failed`.
 *   `already_pressed` Submit has already been pressed for this page. Nothing
 *                     happened this time. `submit_attempted_at` is
 *                     write-once and at most one attempt per application is
 *                     ever made.
 *   `refused`         NOTHING WAS SENT. The only outcome here allowed to say
 *                     that, because it is decided strictly before the click.
 *   `gone`            ApplyBot is not holding a page for this user any more
 *                     -- almost always the TTL expiring while she was
 *                     reaching for the button. Also nothing sent.
 *
 * `reason` is a whole sentence for the person who just pressed the button,
 * present on exactly the outcomes that need one. The durable answer is
 * always the job's own row; this is what the panel says while she is
 * looking at it.
 */
export type ApplyBotHeldSessionSubmitOutcome =
  | "submitted"
  | "unresolved"
  | "already_pressed"
  | "refused"
  | "gone";

export interface ApplyBotHeldSessionSubmitResponse {
  outcome: ApplyBotHeldSessionSubmitOutcome;
  /** Null on `submitted` and `already_pressed`, which speak for themselves. */
  reason: string | null;
}

// --------------------------------------------------------------------------
// Email import (epic c7015f7; endpoints built on ticket d558d48, which
// deliberately left the wire contract for ticket 0022243 -- apps/web's
// first real consumer -- to pick. These mirror
// apps/api/src/email/import/scan.ts's EmailImportScanResponse /
// EmailImportCandidate / EmailImportSenderDomainCount and
// apps/api/src/email/import/routes.ts's approve-route success bodies,
// field-for-field, as of 0022243.
//
// Unlike most other response types in this file, apps/api does NOT import
// these back -- its own local types in scan.ts/routes.ts stay the source of
// truth there. 0022243 was explicitly told not to touch apps/api, so these
// exist purely so apps/web has something typed to decode a fetch response
// into. Keep the two in sync by hand; nothing enforces it structurally.
// --------------------------------------------------------------------------

/** Mirrors apps/api/src/email/classifier.ts's EMAIL_CATEGORIES, in the same
 * fixed order that module documents (not alphabetical, not arbitrary). */
export type EmailImportCategory =
  | "application_confirmation"
  | "application_rejection"
  | "agency_submission"
  | "recruiter_outreach"
  | "job_board_digest"
  | "forwarded_posting"
  | "other";

/** One approvable row -- mirrors EmailImportCandidate in scan.ts. No
 * subject, no body, no model-authored evidence sentence ever crosses this
 * boundary. */
export interface EmailImportCandidateResponse {
  id: string;
  company: string;
  /** Null when the email named no job title -- still approvable (a4a782c). */
  role: string | null;
  sender: string;
  senderDomain: string | null;
  /** ISO 8601. */
  receivedAt: string;
  category: EmailImportCategory;
  applicationConfidence: number;
  suggestedStatus: ApplicationStatus;
}

/**
 * One application the SCAN ITSELF created (ticket 762db9a, epic 4ac17ee) --
 * mirrors EmailImportCreatedApplication in scan.ts.
 *
 * Named rather than counted for the reason EmailStatusUpdateResponse is: the
 * applications ARE the output of an inverted import, and a client told only
 * "4 created" cannot show which four or refresh the list it now has to
 * display. No subject, no body, no model-authored evidence sentence.
 */
export interface EmailImportCreatedApplicationResponse {
  /** The email_import_messages row it was created from -- the thread group's
   * representative when a conversation was collapsed. */
  messageId: string;
  applicationId: string;
  /** The APPLICATION's own company and role, as inserted. */
  company: string;
  role: string | null;
  /** The status it was created at. */
  status: ApplicationStatus;
}

/**
 * One email the classifier could not resolve confidently -- the population an
 * inverted scan deliberately does NOT create (ticket 762db9a). Mirrors
 * EmailImportUncertainCandidate in scan.ts.
 *
 * `company` is nullable here and not on EmailImportCandidateResponse, because
 * a failed EXTRACTION (`no_company`) is one of the two ways a reading lands in
 * this bucket; `reason` says which.
 */
export interface EmailImportUncertainCandidateResponse {
  id: string;
  company: string | null;
  role: string | null;
  sender: string;
  senderDomain: string | null;
  /** ISO 8601. */
  receivedAt: string;
  category: EmailImportCategory;
  applicationConfidence: number;
  /**
   * `low_confidence` (the reading was split) or `no_company` (the reading was
   * confident and the extraction failed) -- the two want different fixes. Null
   * only for a row written before the column existed.
   *
   * `no_role` mirrors apps/api's UncertainReason, which keeps it in the union
   * on purpose: it is no longer produced (a4a782c), but the column's CHECK
   * still admits it and that migration's `down` writes it back, so a database
   * one rollback old can hand it over.
   */
  reason: "low_confidence" | "no_company" | "no_role" | null;
}

/** Mirrors EmailImportSenderDomainCount in scan.ts. apps/web renders
 * nothing from this yet (0022243's explicit scope) -- it exists so the
 * response type matches the wire shape in full. */
export interface EmailImportSenderDomainCountResponse {
  domain: string | null;
  candidates: number;
  uncertain: number;
  notApplication: number;
  total: number;
}

/**
 * GET /email-import/pending-count's body (ticket 8cbe57b) -- how many of
 * this user's examined emails are still something she has to decide about,
 * across every scan she has ever run, not only one in memory right now.
 *
 * Mirrors apps/api's local `EmailImportPendingCountBody` in routes.ts; see
 * countPendingEmailImportDecisions in apps/api/src/email/import/scan.ts for
 * the full definition of "pending": an approvable row, an unpicked status
 * choice, OR a row she has set aside. A skip counts because skipping is
 * deferral, not a decision -- which was true by accident until ticket
 * c62e5f7 made a skip durable (`dismissed_at`), and is a stated decision
 * now that the count could just as easily have dropped it.
 */
export interface EmailImportPendingCountResponse {
  pendingCount: number;
}

/**
 * POST and DELETE /email-import/candidates/:id/dismiss's body (ticket
 * c62e5f7): the row's resulting STATE, not a report of what changed.
 *
 * `true` from the POST and `false` from the DELETE, in both the "it changed"
 * and the "it was already like that" cases -- both directions are idempotent,
 * so a repeated click reports the state it asked for rather than a conflict.
 *
 * Mirrors apps/api's local `EmailImportDismissBody` in routes.ts.
 */
export interface EmailImportDismissResponse {
  dismissed: boolean;
}

/** Mirrors EmailImportScanResponse in scan.ts -- the body every one of
 * POST /email-import/scan, /scan/resume, and a confirmed
 * /scan/look-further-back returns. */
export interface EmailImportScanResponse {
  scanId: string;
  /** ISO 8601. */
  windowStart: string;
  windowEnd: string;
  lookbackDays: number;
  /**
   * Confident candidates that have not become an application -- and, since the
   * inversion (ticket 762db9a), NORMALLY EMPTY: the scan creates from exactly
   * this list before answering, so an empty `rows` on a scan that found plenty
   * is the correct reading rather than a scan that found nothing. What it
   * found is `createdApplications`.
   */
  rows: EmailImportCandidateResponse[];
  /** What THIS request created (ticket 762db9a) -- scoped to the request, not
   * cumulative over the scan, so a client can add them to a list it holds
   * without re-adding on every resume. The cumulative figure is
   * `approvedCount`. */
  createdApplications: EmailImportCreatedApplicationResponse[];
  /** `createdApplications.length`. */
  createdCount: number;
  /** The emails the scan read and deliberately did NOT act on -- the same
   * population `uncertainCount` tallies, as a list (ticket 762db9a). */
  uncertainRows: EmailImportUncertainCandidateResponse[];
  uncertainCount: number;
  notApplicationCount: number;
  approvedCount: number;
  /** Candidates whose approved application the user has since deleted
   * (ticket 945e806) -- examined, paid for, and never offered again. */
  applicationDeletedCount: number;
  /**
   * Rows the user set aside without deciding (ticket c62e5f7) -- skipped, so
   * not offered again, but NOT settled: skipping is deferral ("they can be
   * left until the user wants to decide"), so these still count as pending.
   *
   * One per ROW she skipped, not per message: a skipped conversation counts
   * once however many of its emails stand behind it.
   */
  dismissedCount: number;
  alreadyTrackedCount: number;
  /**
   * Candidates another message in the same Gmail thread already stands for --
   * either the row this scan is offering for that thread, or an application an
   * earlier scan already created from it (ticket 7e57bb7, step 3).
   *
   * Not a claim that duplication is solved: measured on real data, seven
   * untitled messages from one employer were four distinct threads.
   */
  threadGroupedCount: number;
  skippedCount: number;
  outOfWindowCount: number;
  examinedCount: number;
  oldestReceivedAt: string | null;
  remaining: number;
  moreToList: boolean;
  capped: boolean;
  complete: boolean;
  senderDomains: EmailImportSenderDomainCountResponse[];
  /** Applications this scan's mail already MOVED (ticket 904e7bc), named --
   * see EmailStatusUpdateResponse. Always the complete list; the naming
   * threshold is the client's, against NAME_UPDATED_APPLICATIONS_UP_TO. */
  statusUpdates: EmailStatusUpdateResponse[];
  /** Status emails that matched more than one application. A question, not a
   * result: nothing has happened to any candidate. */
  statusChoices: EmailStatusChoiceResponse[];
  /** Status emails that matched exactly one application whose status could
   * not legally change -- the ordinary, correct no-op. */
  statusUnchangedCount: number;
}

/**
 * HOW MANY UPDATED APPLICATIONS THE RESULT LINE NAMES before it switches to
 * counting them (Nicole's dogfood feedback item 7: "lets be specific about
 * which job application is updated... Idk what to do if many are updated,
 * that might make a mess").
 *
 * Mirrors NAME_UPDATED_APPLICATIONS_UP_TO in
 * apps/api/src/email/import/status-updates.ts, where the reasoning for the
 * number THREE is written out in full. Lives here as well, rather than only
 * there, because apps/web depends on this package and not on apps/api -- and
 * duplicating the number is still better than apps/web inventing a second
 * one.
 */
export const NAME_UPDATED_APPLICATIONS_UP_TO = 3;

/** One application an email actually moved -- mirrors EmailStatusUpdate in
 * apps/api/src/email/import/status-updates.ts. */
export interface EmailStatusUpdateResponse {
  /** The email_import_messages row that moved it. */
  messageId: string;
  /** Null when the application has since been deleted; `company`/`role` then
   * come from the email rather than from the application. */
  applicationId: string | null;
  company: string;
  /** Null for an application with no known job title (a4a782c). */
  role: string | null;
  status: ApplicationStatus;
}

/** One application a status email might be about -- mirrors
 * EmailStatusChoiceCandidate. */
export interface EmailStatusChoiceCandidateResponse {
  applicationId: string;
  company: string;
  role: string | null;
  currentStatus: ApplicationStatus | null;
}

/** One status email that matched several applications, with the choice --
 * mirrors EmailStatusChoice. No subject, no body, no model-authored evidence
 * sentence, exactly as EmailImportCandidateResponse carries none. */
export interface EmailStatusChoiceResponse {
  /** The email_import_messages row id -- what the pick endpoint takes. */
  messageId: string;
  company: string;
  role: string | null;
  sender: string;
  /** ISO 8601. */
  receivedAt: string;
  /** What picking one of the candidates would set it to. */
  status: ApplicationStatus;
  candidates: EmailStatusChoiceCandidateResponse[];
}

/** The `application` object inside the 201 body from
 * POST /email-import/candidates/:id/approve -- note `status` is a SIBLING
 * of this object in that body (routes.ts sends `{created, application,
 * status}`), not a field on it; see EmailImportApproveCreatedResponse. */
export interface EmailImportApprovedApplicationResponse {
  id: string;
  company: string;
  /** Null when the approved email named no job title (a4a782c). */
  role: string | null;
  origin: "app" | "email";
  /** ISO 8601. */
  createdAt: string;
}

/** The full 201 body from POST /email-import/candidates/:id/approve on
 * the `created` outcome. */
export interface EmailImportApproveCreatedResponse {
  created: true;
  application: EmailImportApprovedApplicationResponse;
  status: ApplicationStatus;
}

/** The 200 body from POST /email-import/candidates/:id/status when the
 * picked change was applied (ticket 904e7bc). */
export interface EmailStatusUpdateAppliedResponse {
  updated: true;
  applicationId: string;
  company: string;
  role: string | null;
  status: ApplicationStatus;
}

/** The 200 body from the same endpoint when this email had already moved a
 * status -- not an error; see the route's own comment. */
export interface EmailStatusUpdateAlreadyAppliedResponse {
  updated: false;
  reason: "already_applied";
  /** Null when the application it moved has since been deleted. */
  applicationId: string | null;
}

/**
 * Where on the product a recorded posting click happened (ticket 2533436,
 * Part 1 of "did the user apply through us?"). Closed in TypeScript only --
 * see the application_posting_clicks migration's header for why there is
 * deliberately no DB-level CHECK against this set. "dashboard_row" is the
 * one surface wired up today (the dashboard's "Open job page" link); the
 * ticket names a live-search-result click as a likely future second value,
 * not yet built.
 */
export type PostingClickSurface = "dashboard_row";

/** Body for POST /applications/:id/posting-clicks (ticket 2533436, Part 1). */
export interface RecordPostingClickRequest {
  surface: PostingClickSurface;
}

/** 201 response from POST /applications/:id/posting-clicks. */
export interface PostingClickResponse {
  id: string;
  /** Nullable since ticket 579a412: deleting the application a click
   * pointed at SETs this NULL rather than deleting the click, so a row
   * read back later (Part 2's correlation logic) may legitimately have no
   * application. The 201 this interface describes is a freshly-created
   * row and so always has one, but the type describes the shape, not just
   * this one response. */
  applicationId: string | null;
  /** Mandatory since ticket 579a412 -- a click with no job_url to capture
   * is refused at record time (409 `no_posting_url`) rather than created
   * with a null posting_url, so every click that DOES get created has
   * one. */
  postingUrl: string;
  surface: string;
  /** ISO 8601. */
  clickedAt: string;
}

/**
 * The job description stored for one application -- GET and PUT
 * /applications/:id/job-description (ticket b42b56b).
 *
 * WHY THIS IS ITS OWN ENDPOINT RATHER THAN A FIELD ON ApplicationResponse.
 * A description is kilobytes of third-party text; the dashboard fetches up
 * to 1000 applications in ONE request (see listApplications's `limit`) and
 * renders none of it -- Nicole's own 2026-12-29 decision was that these
 * rows show no description, exactly as search-sourced rows already don't.
 * Putting it on the list response would multiply that payload by the one
 * thing nothing on the page displays. So it is fetched only when the user
 * opens the editor for one specific row.
 *
 * `description` is null when the application has no `application_postings`
 * snapshot at all -- which is the same thing `ApplicationResponse.
 * hasPosting` reports as false, and the state this endpoint exists to let
 * a user leave. It is NEVER null for an application that has a snapshot:
 * that column is NOT NULL and may be the empty string (see migration
 * 1797700000000's header).
 */
export interface ApplicationJobDescriptionResponse {
  applicationId: string;
  /**
   * CAPABILITY, the same field and the same meaning as
   * ApplicationResponse.hasPosting -- true iff an `application_postings`
   * row exists, which is the only thing that makes this application
   * scorable and tailorable. A successful PUT always returns true.
   */
  hasPosting: boolean;
  /** Null iff `hasPosting` is false. */
  description: string | null;
}
