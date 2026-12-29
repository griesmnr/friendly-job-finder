import type Anthropic from "@anthropic-ai/sdk";
import {
  type LevelFit,
  type MatchScoreComponents,
  deriveMatchScore,
  isLevelFit,
  isMatchScoreComponents,
} from "@friendly-job-finder/shared";
import type { AnthropicMessagesClient } from "../integrations/anthropic/client.js";
import { buildPdfDocumentBlock, looksLikePdf } from "../resumes/analysis.js";
import { extractDocxText, looksLikeDocxZip } from "../resumes/docx-text.js";
import type { NormalizedJob } from "../sources/types.js";

/**
 * Match-scoring plumbing (epic 9e55f38).
 *
 *  - bde55f3 (child 1 of 5) added the schema (ScoredJobFields below) and
 *    the async trigger point in src/search/run.ts, with a no-op stub
 *    (disabledScoreJob) satisfying ScoreJobFn until a real scorer existed.
 *  - dc340aa (child 2 of 5, THIS TICKET) adds the real scorer below:
 *    createClaudeScoreJob, one Claude call per (resume, job) pair, ported
 *    from the reference app's apps/api/src/matching/scoring.ts -- same
 *    SCHEMA/field names as ScoredJobFields (matchScore, rationale,
 *    levelFit, levelFitNote, strengths, gaps), same cache_control-marked
 *    prefix design, adapted to send this app's resume as a cached PDF
 *    `document` block (src/resumes/analysis.ts's buildPdfDocumentBlock)
 *    rather than the reference's plain resumeText string -- this app has
 *    no text-extraction step at all, so there is no resumeText to send.
 *  - ef3d963 (child 3 of 5) wraps createClaudeScoreJob's per-job scorer in
 *    a bounded-concurrency batch runner, so a search that creates many new
 *    applications scores them a handful at a time instead of one at a
 *    time (the reference app's "slow" lesson) or all at once.
 *
 * NOT WIRED INTO src/server.ts OR src/search/run.ts BY THIS TICKET, AND
 * DELIBERATELY SO. createClaudeScoreJob/createScoreJob below are exported,
 * tested, and ready to plug into JobSearchDeps.scoreJob -- but doing that
 * from src/server.ts today, the way createClaudeResumeAnalyzer is wired
 * there, would be wrong in two ways a resume analyzer wiring doesn't have
 * to worry about:
 *
 *   1. UNLIKE the Anthropic client or the resume analyzer, a scorer also
 *      needs ONE USER'S resume bytes, fetched fresh for whichever user's
 *      search is running -- not a single boot-time value src/server.ts can
 *      construct once and hand to buildApp(). There is no "find this
 *      user's linked resume bytes, analyzed or not" query yet either
 *      (findUnanalyzedLinkedResumeFile only returns a resume that hasn't
 *      been analyzed). Whatever wires this for real has to fetch that
 *      per search, not per process boot.
 *   2. src/search/run.ts's runOneSource calls `void dispatchScoring(...)`
 *      once per newly-created application, UNAWAITED and with no
 *      concurrency cap of its own -- see run.ts's own doc comment on that
 *      function. Plugging a real network-calling ScoreJobFn in before
 *      ef3d963's bounded-concurrency wrapper exists means a search that
 *      creates, say, 119 new applications (Nicole's own number, epic
 *      9e55f38's Context) fires up to 119 SIMULTANEOUS Claude calls --
 *      exactly the unbounded-concurrency hazard the epic's agreed speed
 *      plan (9e55f38's 2026-12-07 comment) exists to avoid, and a real
 *      rate-limit/cost risk besides. ef3d963 depends on dc340aa for
 *      exactly this reason: it is what makes plugging this in safe.
 *
 * So: this ticket makes the scorer real and verifies it against a live
 * call (see scripts/verify-scoring.ts), but production still runs
 * disabledScoreJob until ef3d963 does the per-search resume fetch +
 * concurrency-capped wiring. Either createClaudeScoreJob's raw per-job
 * scorer OR ef3d963's wrapped batch runner can be what finally plugs into
 * src/search/run.ts's JobSearchDeps.scoreJob -- WITHOUT any change to
 * run.ts's trigger wiring itself: that file only ever calls `ScoreJobFn`,
 * by type, and persists whatever it resolves with (see saveJobScore in
 * src/db/queries.ts).
 */

/**
 * What one scoring call resolves with. All six fields nullable, mirroring
 * the applications columns this ticket's migration adds
 * (add-match-scoring-columns-to-applications.ts) -- a scorer that cannot
 * produce a real answer (disabled, no API key, a failed/unreadable call)
 * returns every field null rather than throwing, the same "leave it null
 * and let the row stay in its pending state" contract
 * src/resumes/analysis.ts's ResumeAnalyzer uses for resume analysis. A real
 * scorer that DOES produce an answer is expected to set every field
 * together -- there is no partial-credit shape where, say, matchScore is
 * set but levelFit is null.
 */
export interface ScoredJobFields {
  /**
   * 0-100. How well the candidate's skills/experience cover the posting.
   *
   * DERIVED FROM `components`, NEVER ASKED FOR (ticket 5d0c45f). The model
   * is not given a `matchScore` field to fill in at all -- SCORING_SCHEMA
   * below asks for the four components and parseScoringResponse runs
   * deriveMatchScore over them. Asking for both would let the holistic
   * number and its own breakdown disagree, leaving two scores and no rule
   * for which is the score.
   */
  matchScore: number | null;
  /**
   * The four sub-scores `matchScore` was derived from -- see
   * MatchScoreComponents in packages/shared for why these four and not
   * some other decomposition.
   *
   * Null exactly when `matchScore` is null: this joins the all-null-or-
   * all-populated contract the rest of this interface already has (see
   * isCompleteScore/isEmptyScore in src/db/queries.ts, and the NOT NULL
   * column this is stored in).
   */
  components: MatchScoreComponents | null;
  /** One or two sentences: what lines up, what is missing. */
  rationale: string | null;
  /** Judged separately from matchScore -- see LevelFit's own doc comment. */
  levelFit: LevelFit | null;
  /** One short plain-language sentence on how level fit affects the candidate's odds. */
  levelFitNote: string | null;
  /** Discrete strengths a screener would notice. */
  strengths: string[] | null;
  /** Discrete gaps a screener would raise. */
  gaps: string[] | null;
}

/** Every ScoredJobFields field null -- the "not yet scored" state, and
 * exactly what disabledScoreJob resolves with. Exported so callers (and
 * their tests) have one shared value to assert against instead of each
 * writing out the same all-null object literal. */
export const UNSCORED: ScoredJobFields = {
  matchScore: null,
  components: null,
  rationale: null,
  levelFit: null,
  levelFitNote: null,
  strengths: null,
  gaps: null,
};

/**
 * EVERYTHING SCORING READS OFF A POSTING, AND NOTHING ELSE (ticket
 * 50c8135). Exactly the seven fields buildJobSuffix below interpolates
 * into the prompt, taken structurally from NormalizedJob so every
 * NormalizedJob already satisfies it and no adapter, test or call site
 * changed shape to produce one.
 *
 * WHY THIS EXISTS AS ITS OWN TYPE, rather than ScoreJobFn simply taking a
 * NormalizedJob the way it did before 50c8135. Two callers now produce
 * scoring input, and only one of them has a NormalizedJob:
 *
 *  - src/search/run.ts scores a posting a source adapter JUST returned,
 *    so it has the whole NormalizedJob in memory.
 *  - src/search/missingScores.ts re-scores an (application, resume) pair
 *    whose posting was seen on some earlier day and survives only as the
 *    snapshot in `application_postings` -- which stores the scoring
 *    inputs and deliberately not the rest of NormalizedJob (externalId,
 *    dataSource, postedAt, salaryRange; see that migration's header).
 *
 * Widening the snapshot table to satisfy a type whose extra fields the
 * prompt never reads would have been storage kept for the compiler's
 * sake; FABRICATING those fields at read time (a made-up externalId, or
 * captured_at passed off as postedAt) would have been worse, because a
 * fabricated value cannot be told apart from a real one later. Narrowing
 * the seam instead makes the real constraint explicit and enforced: if
 * buildJobSuffix ever starts reading an eighth field, THIS type is what
 * fails to compile, which is the signal that the snapshot table needs
 * that field too.
 */
export type ScorableJob = Omit<
  Pick<
    NormalizedJob,
    "title" | "company" | "description" | "location" | "locationType" | "payType" | "commitment"
  >,
  "title"
> & {
  /**
   * NULLABLE, where NormalizedJob's is not -- ticket b42b56b. An adapter
   * always knows the posting's title, so src/search/run.ts's caller never
   * passes null; the OTHER caller, src/search/missingScores.ts, reads
   * `applications.role`, which migration 1798200000000 made nullable
   * precisely so the email importer could record an application whose role
   * it could not resolve (42 of the 53 messages Nicole's real import could
   * not resolve were `no_role`).
   *
   * Before b42b56b a role-less row had no posting snapshot and so could
   * never reach the sweep at all, which is why this was unreachable rather
   * than merely unhandled. PUT /applications/:id/job-description is what
   * gives one a snapshot -- and an untitled imported row is the MODAL shape
   * of what that feature is for, so this is now the common case, not the
   * corner. buildJobSuffix below renders it "not stated", the same as every
   * other absent field.
   */
  title: string | null;
};

/**
 * The seam src/search/run.ts's trigger calls. Takes the posting's scoring
 * fields -- for run.ts, the NormalizedJob already in memory at the moment
 * a search creates an application, never re-fetched; for
 * src/search/missingScores.ts, the stored snapshot of the same fields (see
 * ScorableJob above) -- and resolves with the columns to store.
 *
 * MUST NEVER REJECT in a real implementation's intended use: run.ts's
 * caller (dispatchScoring) already treats a rejection as "leave the
 * columns null" and swallows it, so a throwing ScoreJobFn merely loses its
 * own result rather than crashing anything -- but a well-behaved
 * implementation should resolve with UNSCORED (or a partially-null
 * variant) on its own recoverable failures, the same discipline
 * src/resumes/analysis.ts's ResumeAnalyzer.analyze documents, rather than
 * relying on the caller's safety net.
 */
export type ScoreJobFn = (job: ScorableJob) => Promise<ScoredJobFields>;

/**
 * Default for every caller that does not inject a real scorer (every test,
 * and production until ef3d963 wires a real one in -- see this file's own
 * header comment for why dc340aa landing the real scorer below did not
 * flip that switch) -- never calls anything, resolves immediately with
 * UNSCORED. Same "feature present but nothing configured yet" contract as
 * src/resumes/analysis.ts's disabledResumeAnalyzer and src/app.ts's
 * BuildAppOptions.searchSources default of `{}`.
 */
export const disabledScoreJob: ScoreJobFn = async () => UNSCORED;

// ---------------------------------------------------------------------------
// The real scorer (ticket dc340aa). Ported from the reference app's
// apps/api/src/matching/scoring.ts -- SCORING_PREAMBLE/SCORING_SCHEMA below
// are that file's SCORING_PREAMBLE/SCHEMA, same wording and same field
// descriptions, because that wording already survived real iteration there
// (tickets aff284b and b182bde, cited inline below). What's different is
// the cached prefix's SHAPE: the reference built one resumeText string and
// sent it as a cache_control-marked TEXT block; this app has no
// text-extraction step (src/resumes/analysis.ts sends the resume PDF's raw
// bytes straight to Claude as a `document` block), so the cached prefix
// here is [preamble text block, cache_control-marked PDF document block]
// instead of one cache_control-marked text block. Both are a prefix match
// on the SAME bytes every call for one resume, which is all prompt caching
// requires -- see buildPdfDocumentBlock's own doc comment in analysis.ts.
// ---------------------------------------------------------------------------

/**
 * Sonnet, not Opus: unlike src/resumes/analysis.ts's RESUME_ANALYSIS_MODEL
 * (one call per resume, ever), this call repeats once per (user, job) pair
 * on every search -- epic 9e55f38's Context cites Nicole's own number, 119
 * postings in one search. The reference app made the identical choice for
 * the identical reason (its own MODEL constant, same file) rather than its
 * resume-title-inference prompt's choice of a stronger model; porting that
 * choice rather than second-guessing it. Revisit with a real
 * quality/cost measurement (scripts/verify-scoring.ts is a start, not a
 * substitute for one) before ever moving this to Opus.
 */
export const SCORING_MODEL = "claude-sonnet-5-5";

/**
 * Hard cap on the scorer's own response size. The schema below is small
 * (four integers, two short strings, two short string arrays), so this is
 * rarely actually reached; it exists as the real, code-enforced ceiling on
 * output tokens per call. Matches the reference's MAX_OUTPUT_TOKENS.
 *
 * CHECKED, NOT ASSUMED, FOR THE RICHER SCHEMA (ticket 5d0c45f asked for
 * exactly this). The schema change is a net SHRINK of the reply, not a
 * growth: the holistic `matchScore` integer is GONE (it is derived now, so
 * the model never emits it) and four integers take its place, for a net
 * +3 numbers -- call it 40 output tokens including their keys, against a
 * 2000-token ceiling whose previous occupant was an integer, two
 * sentences, two short lists and this model's own medium-effort thinking.
 * Nothing about the ratio of thinking to ceiling changed, and the one
 * failure mode a too-small cap has (stop_reason "max_tokens", which
 * parseScoringResponse turns into a named ScoringError and the caller
 * turns into an unscored pair the sweep retries) is unchanged in
 * likelihood. Left at 2000 deliberately rather than raised "to be safe":
 * raising it would change what this call can cost with no measurement
 * saying it needs to.
 */
export const MAX_SCORING_OUTPUT_TOKENS = 2000;

/** Job descriptions are truncated to this many characters before being sent
 * -- matches the reference's buildJobSuffix, which found this plenty for a
 * posting's substance without materially growing a cache-ineligible
 * per-call suffix on a handful of unusually long postings. */
const MAX_JOB_DESCRIPTION_CHARS = 6000;

/**
 * The structured-output schema the reply is constrained to.
 *
 * TICKET 5d0c45f REPLACED `matchScore` WITH `components`. The reply no
 * longer carries a holistic 0-100 integer at all: it carries four
 * independently-scored dimensions and parseScoringResponse derives the
 * headline from them (deriveMatchScore, packages/shared). Nicole got
 * 80% -> 80% and 72% -> 72% from tailoring on 2026-12-18, and a model
 * asked for one bare 0-100 integer answers on multiples of five, so a real
 * 3-point gain had nowhere to land -- see MatchScoreComponents' own doc
 * comment for the full argument and for why these four dimensions rather
 * than some other decomposition.
 *
 * Otherwise still the reference app's SCHEMA -- same remaining five
 * fields, same field descriptions (that
 * file's own comment: levelFit/levelFitNote added by ticket b182bde, after
 * real evidence that matchScore alone conflated capability fit with
 * leveling fit -- "matchScore values of 42-78 for the SAME leveling
 * mismatch across six real postings"). Kept separate from ScoredJobFields
 * above only in that this is additionally `additionalProperties: false`
 * and carries the field descriptions the model actually reads; the two
 * must stay in sync by hand, the same relationship RESPONSE_SCHEMA has to
 * ResumeAnalysis in src/resumes/analysis.ts.
 */
export const SCORING_SCHEMA = {
  type: "object",
  properties: {
    components: {
      type: "object",
      description:
        "The four dimensions the match score is made of. Score each 0-100 INDEPENDENTLY -- " +
        "do not make them agree with each other, and do not aim at any particular total.",
      properties: {
        skillsMatch: {
          type: "integer",
          description:
            "0-100. How much of what this posting asks the candidate to DO they can actually do, " +
            "judged on evidence in the resume. The dimension a screener rejects on.",
        },
        experienceDepth: {
          type: "integer",
          description:
            "0-100. Whether the candidate's relevant experience is DEEP ENOUGH for this work. " +
            "One-directional: never lower this because they have MORE experience than the posting " +
            "asks for -- that is levelFit's job, not this one.",
        },
        domainFit: {
          type: "integer",
          description:
            "0-100. Familiarity with the industry, product area or problem space this posting " +
            "sits in. 50 when the work is domain-neutral and no particular background helps.",
        },
        keywordCoverage: {
          type: "integer",
          description:
            "0-100. How much of the POSTING'S OWN LANGUAGE the resume actually uses -- the " +
            "specific tools, technologies, methods and phrases it names, present in the resume's " +
            "own words. Judge the WORDING, not the underlying capability: a candidate who plainly " +
            "has a skill but never names it the way this posting does scores LOW here and HIGH on " +
            "skillsMatch, and that difference is the point of asking for both.",
        },
      },
      required: ["skillsMatch", "experienceDepth", "domainFit", "keywordCoverage"],
      additionalProperties: false,
    },
    rationale: {
      type: "string",
      description: "One or two sentences. What lines up, and what is missing.",
    },
    levelFit: {
      type: "string",
      enum: ["underqualified", "well_matched", "overqualified"],
      description:
        "Where the candidate's seniority sits against the level THIS POSTING is written for. " +
        "Judge against the posting's own stated level and years-of-experience range, not against " +
        "their skills. 'overqualified' when they are clearly above it, 'underqualified' when the " +
        "posting's level is above them, 'well_matched' otherwise.",
    },
    levelFitNote: {
      type: "string",
      description:
        "One short sentence, plain language, addressed to the candidate, on how level fit affects " +
        "their real chance of being hired here -- screening risk, compensation mismatch, or a stretch. " +
        "Quote the posting's own stated level or years range when it states one. " +
        "Empty string when levelFit is 'well_matched'.",
    },
    strengths: { type: "array", items: { type: "string" } },
    gaps: { type: "array", items: { type: "string" } },
  },
  required: ["components", "rationale", "levelFit", "levelFitNote", "strengths", "gaps"],
  additionalProperties: false,
} as const;

/**
 * Instruction preamble -- byte-identical across every scoring call sharing
 * one resume, ported verbatim from the reference app's SCORING_PREAMBLE.
 * Sent as the FIRST block in the cached prefix (see createClaudeScoreJob),
 * ahead of the resume document block, so one cache_control breakpoint on
 * that document block covers the preamble too -- same reasoning the
 * reference's own comment gives for folding its preamble into the same
 * cached text block as the resume, adapted here to two blocks (text +
 * document) because the resume itself can no longer be concatenated into
 * one string with the preamble.
 */
export const SCORING_PREAMBLE = [
  "Score how well this candidate matches this job posting.",
  "Be honest and calibrated -- most candidates are not a 90.",
  "",
  "Judge two separate things and report both.",
  "",
  "CAPABILITY fit is reported as four separate component scores, each 0-100. Score each one on",
  "its own evidence. Do NOT reconcile them with each other, and do NOT have an overall score in",
  "mind and work backwards to components that average to it -- the overall score is computed",
  "from your components afterwards, so the components ARE the answer, not a justification of one.",
  "",
  "  skillsMatch      -- can they do what the posting asks?",
  "  experienceDepth  -- is their relevant experience deep enough? Never lower this because the",
  "                      candidate has MORE experience than the posting asks for.",
  "  domainFit        -- do they know this industry or problem space?",
  "  keywordCoverage  -- does the resume use the POSTING'S OWN words for the things it names?",
  "",
  "keywordCoverage is about WORDING ALONE and is expected to disagree with skillsMatch. A",
  "candidate who clearly has a skill but never writes it the way this posting writes it is HIGH",
  "on skillsMatch and LOW on keywordCoverage. Report that gap rather than smoothing it over:",
  "it is the difference between a resume that needs rewording and one that needs different",
  "experience, and nothing downstream can tell those apart if you make the four numbers agree.",
  "",
  "levelFit is LEVELING fit: whether the candidate sits below, at, or above the level this",
  "posting is written for. levelFitNote is one plain sentence to the candidate about how that",
  'affects their real chance of being hired; leave it empty when levelFit is "well_matched".',
].join("\n");

/**
 * The per-job suffix -- the only part of a scoring prompt that varies
 * across calls sharing one resume. Placed AFTER the cached prefix's
 * cache_control breakpoint so a new job posting never invalidates the
 * cache. Adapted from the reference's buildJobSuffix: `location`/
 * `locationType`/`payType`/`commitment` are all optional on THIS app's
 * NormalizedJob (src/sources/types.ts -- several sources have no
 * unambiguous value to offer), where the reference's always had a value,
 * so each falls back to "not stated" instead of interpolating `undefined`
 * into the prompt.
 *
 * `title` FALLS BACK THE SAME WAY, as of ticket b42b56b, and it is the one
 * field here where that was missing: it interpolated directly, so a
 * role-less application (ScorableJob.title's own comment explains when that
 * happens and why b42b56b made it reachable) put the literal four
 * characters `Title: null` into a prompt otherwise written to say "not
 * stated" for anything absent. Measured in
 * test/application-job-description.test.ts, which pins the fallback.
 *
 * Changing this suffix is SAFE for prompt caching, which is the reason the
 * fix could land in b42b56b rather than waiting: the suffix sits AFTER the
 * cached prefix's cache_control breakpoint, so no cache entry is
 * invalidated by editing it.
 */
export function buildJobSuffix(job: ScorableJob): string {
  return `\n\n${[
    "=== JOB POSTING ===",
    `Title: ${job.title ?? "not stated"}`,
    `Employer: ${job.company}`,
    `Location: ${job.location ?? "not stated"}${job.locationType ? ` (${job.locationType})` : ""}`,
    `Type: ${job.payType ?? "not stated"}, ${job.commitment ?? "not stated"}`,
    "",
    job.description.slice(0, MAX_JOB_DESCRIPTION_CHARS),
  ].join("\n")}`;
}

/**
 * Thrown for a reply that came back but can't be used. `reason` is a fixed
 * code, safe to log; the message never includes model output. Same shape
 * and same reason codes as src/resumes/analysis.ts's ResumeAnalysisError --
 * kept as its own class (not a shared one) because the two have no other
 * coupling and a future change to one's reasons (e.g. a new validation
 * rule) should not force a decision about the other.
 */
export class ScoringError extends Error {
  constructor(
    readonly reason: "refusal" | "max_tokens" | "no_text" | "invalid_json" | "invalid_shape",
    detail?: string,
  ) {
    super(detail === undefined ? reason : `${reason}: ${detail}`);
    this.name = "ScoringError";
  }
}

/**
 * Turns the API reply into ScoredJobFields, or throws ScoringError. Exported
 * for direct testing. Mirrors src/resumes/analysis.ts's
 * parseAnalysisResponse step for step (refusal/max_tokens checks, skipping
 * past any fallback block, JSON.parse, shape validation) because both parse
 * the same kind of reply; see that function for why each step exists.
 *
 * The one validation this file adds that parseAnalysisResponse has no
 * analogue for: every component must be an in-range integer (so the
 * derived matchScore is one too) and levelFit must be
 * a real LevelFit, because unlike resume analysis's free-form title
 * strings, these two feed a database CHECK constraint (match_score,
 * level_fit on application_resume_scores -- see migrations/1797200000000_
 * create-application-resume-scores.ts, which ticket 2b94cb8 moved them to
 * from the six columns 1796800000006 put on `applications`) that would
 * otherwise fail saveJobScore's write with a raw Postgres error instead of
 * a clear, logged ScoringError.
 */
export function parseScoringResponse(
  response: Anthropic.Beta.Messages.BetaMessage,
): ScoredJobFields {
  if (response.stop_reason === "refusal") {
    // Reaching this means the whole fallback chain declined (there is none
    // configured here, so in practice this model's own decision).
    throw new ScoringError("refusal", response.stop_details?.category ?? undefined);
  }
  if (response.stop_reason === "max_tokens") {
    throw new ScoringError("max_tokens");
  }

  let start = 0;
  response.content.forEach((block, index) => {
    if (block.type === "fallback") start = index + 1;
  });
  const text = response.content
    .slice(start)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  if (text.trim() === "") {
    throw new ScoringError("no_text");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ScoringError("invalid_json");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ScoringError("invalid_shape", "reply is not an object");
  }
  const { components, rationale, levelFit, levelFitNote, strengths, gaps } = parsed as Record<
    string,
    unknown
  >;

  // The components are validated; the TOTAL is computed (ticket 5d0c45f).
  // There is deliberately no `matchScore` in the reply to validate -- if a
  // future schema change reintroduces one, this destructure will simply
  // ignore it, which is the right failure: the derived total stays the
  // only total.
  if (!isMatchScoreComponents(components)) {
    throw new ScoringError(
      "invalid_shape",
      "components is not four integers 0-100 (skillsMatch, experienceDepth, domainFit, keywordCoverage)",
    );
  }
  if (typeof rationale !== "string") {
    throw new ScoringError("invalid_shape", "rationale is not a string");
  }
  if (typeof levelFit !== "string" || !isLevelFit(levelFit)) {
    throw new ScoringError("invalid_shape", "levelFit is not a recognized value");
  }
  if (typeof levelFitNote !== "string") {
    throw new ScoringError("invalid_shape", "levelFitNote is not a string");
  }
  if (!Array.isArray(strengths) || !strengths.every((entry) => typeof entry === "string")) {
    throw new ScoringError("invalid_shape", "strengths is not a string array");
  }
  if (!Array.isArray(gaps) || !gaps.every((entry) => typeof entry === "string")) {
    throw new ScoringError("invalid_shape", "gaps is not a string array");
  }

  const fit: LevelFit = levelFit;
  return {
    // Derived here, once, at the boundary -- so every path that produces a
    // score (a search's per-job scoring, the re-score sweep, and the
    // tailoring dialog's projection, which all go through this same
    // function via createClaudeScoreJob) gets the same arithmetic with no
    // chance of a second implementation.
    matchScore: deriveMatchScore(components),
    components,
    rationale: rationale.trim(),
    levelFit: fit,
    levelFitNote: levelFitNote.trim(),
    strengths,
    gaps,
  };
}

/**
 * Builds a real, Claude-backed `ScoreJobFn` for ONE resume's bytes --
 * ported from the reference app's makeClaudeScorer, adapted to this app's
 * one-argument `ScoreJobFn` (the reference's took `(job, resumeText)`
 * per call; here the resume is instead bound once, at construction, via
 * closure, because `ScoreJobFn` itself -- fixed by ticket bde55f3, not this
 * one -- takes only `job`). One real call per returned function invocation.
 *
 * NOT A PDF: resumeFileBytes is checked ONCE, here, with the same
 * looksLikePdf check src/resumes/analysis.ts uses on upload -- a resume
 * that fails it (e.g. stored bytes somehow corrupted, or a future resume
 * format that isn't actually a PDF) can never score, so every call the
 * returned function would ever make would fail the same way. Resolving
 * with UNSCORED here, instead of making N identical doomed-to-fail-the-
 * same-way API calls, is the one deliberate "resolve with UNSCORED rather
 * than throw" case in this function -- see ScoreJobFn's own doc comment on
 * why a well-behaved implementation prefers that over relying on run.ts's
 * dispatchScoring safety net. Every OTHER failure (API error, refusal,
 * max_tokens, a malformed/unparseable reply) is a per-call, not a
 * per-resume, problem and is allowed to reject normally -- see
 * parseScoringResponse and this file's ScoreJobFn doc comment on why that
 * is still safe (dispatchScoring already catches and swallows it).
 *
 * OR A .DOCX (ticket b16765a): checked the same way, by bytes alone
 * (looksLikeDocxZip), not by a contentType parameter -- this function's
 * signature is unchanged by this ticket, so every existing PDF-path call
 * site and test keeps working without modification. A resume whose bytes
 * are neither a PDF nor a readable .docx still resolves with UNSCORED, the
 * same catch-all this function already had. See
 * src/resumes/docx-text.ts's header comment for why extracting text (not
 * converting to PDF) is this app's chosen way to read a .docx at all, and
 * src/resumes/analysis.ts's analyze() for the sibling resolution of the
 * identical question for resume analysis.
 */
export function createClaudeScoreJob(
  client: AnthropicMessagesClient,
  resumeFileBytes: Buffer,
): ScoreJobFn {
  // Built ONCE per resume (not per job): this block's content must stay
  // byte-identical across every call for the cache_control breakpoint
  // below to actually hit a warm cache on the second and later calls in a
  // search's batch -- true whether it is a PDF document block or a .docx's
  // extracted-text block.
  let resumeContentBlock: Anthropic.Beta.Messages.BetaContentBlockParam;
  if (looksLikePdf(resumeFileBytes)) {
    resumeContentBlock = {
      ...buildPdfDocumentBlock(resumeFileBytes),
      // Ticket aff284b (reference app) -- everything up to and including
      // this block is the cache breakpoint. Default TTL (5 minutes) is
      // fine here: a search's whole scoring batch finishes in well under
      // that window. See buildPdfDocumentBlock's own doc comment and this
      // file's header comment for why this is a `document` block rather
      // than the reference's single cache_control-marked text block.
      //
      // CACHE_MIN_PREFIX_TOKENS (reference's name for the real API's minimum
      // cacheable-prefix length, ~1,024 tokens for a text prefix) is NOT
      // reproduced as a constant here, deliberately: this file sends
      // `cache_control` unconditionally, the same way the reference's own
      // makeClaudeScorer does, and relies on the live API's own documented
      // behavior for a too-short prefix -- silently creating no cache entry
      // (`cache_creation_input_tokens: 0`, scored normally at full price)
      // rather than erroring. See test/scoring.test.ts's "too short to
      // cache" coverage, and this ticket's manual live-API verification,
      // for confirmation that a PDF document block degrades the same way a
      // text block does.
      cache_control: { type: "ephemeral" },
    };
  } else if (looksLikeDocxZip(resumeFileBytes)) {
    const text = extractDocxText(resumeFileBytes);
    if (text === null) {
      return async () => UNSCORED;
    }
    // Same cache-breakpoint reasoning as the PDF branch above, just on a
    // `text` block instead of a `document` block -- this is exactly the
    // reference app's OWN original prefix shape (this file's header
    // comment), so the "degrades the same way" confirmation the PDF branch
    // cites does not even apply here: a cache_control-marked text block is
    // the reference's well-measured case, not an adaptation.
    resumeContentBlock = { type: "text", text, cache_control: { type: "ephemeral" } };
  } else {
    return async () => UNSCORED;
  }

  return async function scoreJob(job: ScorableJob): Promise<ScoredJobFields> {
    const response = await client.beta.messages.create({
      model: SCORING_MODEL,
      max_tokens: MAX_SCORING_OUTPUT_TOKENS,
      // Server-side refusal fallback, same reason and same pattern as
      // src/resumes/analysis.ts's identical call (that file's own comment):
      // if a safety classifier declines the request on this model, the API
      // re-runs it on a fallback model inside this same call instead of
      // just stopping. A false-positive decline on an ordinary job
      // description is unlikely, but without this a refusal just leaves
      // this one application's score null forever (there is no retry loop
      // anywhere above this call -- run.ts's dispatchScoring treats a
      // rejection as "leave it null" and moves on), rather than it being a
      // non-event. parseScoringResponse already skips past any `fallback`
      // content block to the answer after it, the same way
      // parseAnalysisResponse does, so no parsing change is needed here.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      // Adaptive thinking is on by default for this model; effort is set
      // explicitly, the same deliberate-not-accidental reasoning
      // RESUME_ANALYSIS_MODEL's call gives for its own "medium": matchScore
      // and especially levelFit are real judgment calls (see SCORING_SCHEMA
      // above and reference ticket b182bde's evidence of miscalibration
      // without one), not a mechanical classification, but this is one
      // short structured reply repeated per job, not a long agentic task --
      // and per epic 9e55f38's own cost framing, "medium" rather than
      // "high"/"xhigh" on a call that recurs per (user, job) is a
      // deliberate cost choice, revisit with a real measurement before
      // raising it.
      output_config: {
        effort: "medium",
        format: { type: "json_schema", schema: SCORING_SCHEMA },
      },
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: SCORING_PREAMBLE },
            resumeContentBlock,
            { type: "text", text: buildJobSuffix(job) },
          ],
        },
      ],
    });

    return parseScoringResponse(response);
  };
}

/**
 * The seam a future ticket (ef3d963) calls once per search, after fetching
 * that search's user's resume bytes: resolves the same
 * disabledResumeAnalyzer-vs-createClaudeResumeAnalyzer choice src/server.ts
 * already makes for resume analysis (src/server.ts:15-16), for scoring.
 * Not called from src/server.ts itself yet -- see this file's header
 * comment for why a scorer needs a per-search resume, not a boot-time
 * value, and why wiring this into src/search/run.ts before ef3d963's
 * concurrency cap exists would be a correctness hazard, not just a
 * missing feature.
 */
export function createScoreJob(
  client: AnthropicMessagesClient | null,
  resumeFileBytes: Buffer,
): ScoreJobFn {
  return client === null ? disabledScoreJob : createClaudeScoreJob(client, resumeFileBytes);
}
