import type {
  ApplicationPreferences,
  ApplyBotAskEntry,
  ApplyBotAskReason,
  ApplyBotDerivation,
  ApplyBotFillPlan,
  ApplyBotFillValue,
  ApplyBotPlanEntry,
  ApplyBotPolarity,
  ApplyBotPreferenceKey,
  ApplyBotQuestion,
  ApplyBotQuestionShape,
  ApplyBotRejectedMapping,
  ApplyBotSkipReason,
  VoluntaryDisclosures,
} from "@friendly-job-finder/shared";
import {
  APPLYBOT_BOOLEAN_ANSWER_NO,
  APPLYBOT_BOOLEAN_ANSWER_YES,
  isApplyBotPreferenceKey,
} from "@friendly-job-finder/shared";
import type { FieldMapperOutcome, FieldMapping } from "./mapper.js";
import { classifyQuestionReuse } from "./reuse.js";
import { BOOLEAN_PREFERENCE_KEYS } from "./structural.js";
import type {
  FieldInventory,
  InventoryControl,
  InventoryOption,
  PostedSalaryRange,
  PriorQuestionAnswer,
  SavedQuestionAnswer,
  StructuralClaim,
} from "./types.js";
import {
  ATTESTATION_PHRASES,
  EXPLANATION_REQUIRED_PHRASES,
  NOT_RESUME_FILE_PHRASES,
  UNTOLD_PERSONAL_DATA_PHRASES,
  consentBoxIsBundled,
  isBooleanControl,
  isBotCheckControl,
  isChoiceControl,
  isFreeTextControl,
  isMultilineTextControl,
  isOwnWordsControl,
  isPaymentControl,
  labelMatches,
  labelNamesSkill,
  labelsMateriallyDiverge,
  mentionsTheUnitedStates,
  normalizeForOptionMatch,
  normalizeLabel,
  parseYearsBucket,
  singlePercentageIn,
  yesNoOptionFor,
} from "./vocabulary.js";

/**
 * THE FILL PLAN (ticket 1a7b0e8; design docs/applybot-form-filling.md §1,
 * §3.1, §4 and §6).
 *
 * Pure functions: a field inventory in, a plan out. For every control a
 * form rendered, the plan says `fill`, `ask` or `skip`, names the
 * preference KEY the answer came from, and -- for an ask -- carries the
 * question verbatim as the user reads it plus the control's own options.
 *
 * THREE PROPERTIES THIS FILE EXISTS TO HOLD. Each one is a test, not a
 * comment; see test/applybot-fill-plan.test.ts.
 *
 *  1. NO VALUE COMES FROM A MODEL (§3). Layer 4's output reaches this file
 *     as at most a `preferenceKey` and a `polarity`, both validated
 *     against lists we sent. Every value in a plan is computed by the code
 *     below from the user's stored preferences, the pay range parsed from
 *     the posting, or the control's own option list. There is no code path
 *     from model output to a form value: the reply passes through
 *     `validateSemanticMappings`, which rebuilds each mapping as exactly
 *     four fields, and the resolvers that produce values are never handed
 *     a mapping at all -- only the name of the key to resolve.
 *  2. THE WALK IS OVER THE INVENTORY, NEVER THE PREFERENCE MODEL (§4.2).
 *     `buildFillPlan` iterates `inventory.controls` and nothing else. A
 *     preference no form asked about appears nowhere in the plan and can
 *     never cause a pause -- which is why a user with every salary
 *     preference NULL applies cleanly to a form with no pay question.
 *  3. NOTHING FILLS ON ONE READING (§3.1). A key is only answered when
 *     layer 3 and layer 4 independently agree on it (and on the polarity,
 *     for a boolean); disagreement is an ask, in both directions.
 */

/** A resume ApplyBot could attach, if the user consented to that. */
export interface PlannedResume {
  fileName: string;
  contentType: string;
}

export interface FillPlanInput {
  inventory: FieldInventory;
  preferences: ApplicationPreferences;
  /** Null when the user has no voluntary-disclosures row (it is deletable on its own). */
  disclosures: VoluntaryDisclosures | null;
  /** Parsed from THIS posting, or null when none was (design §4.4). */
  postedSalaryRange: PostedSalaryRange | null;
  resume: PlannedResume | null;
  /**
   * The app's accepted upper bound for a salary, in whole dollars
   * (design §4.4's second bound check).
   *
   * REQUIRED, AND DELIBERATELY A PARAMETER RATHER THAN AN IMPORT, even
   * though `MAX_ANNUAL_SALARY_USD` now lives in `packages/shared` (ticket
   * 5284798 consolidated it there). Taking it as a required field, rather
   * than importing it here too, is what makes it impossible for a caller
   * to silently skip the bound check or invent its own value: TypeScript
   * makes every caller supply it. `submission/index.ts` is the one
   * production caller, and it imports the shared constant and passes it
   * here.
   */
  maxAnnualSalaryUsd: number;
  /** Layer 3's claims (see structural.ts). */
  structuralClaims: readonly StructuralClaim[];
  /**
   * THE ANSWERS THE USER HAS ALREADY TYPED FOR THIS JOB (ticket 551ddf0),
   * oldest first, as `submission/index.ts`'s `loadPriorAnswers` projected
   * them. `[]` is the normal state: a job's first plan has been asked
   * nothing yet.
   *
   * REQUIRED, AND DELIBERATELY SO, for the same reason
   * `maxAnnualSalaryUsd` is: an absent field would default to "no answers",
   * which is indistinguishable from the bug this ticket fixes. A caller
   * that forgets it would re-ask every question forever and look exactly
   * like a caller that has none -- which is how the defect survived from
   * `988c9c9` to now. TypeScript makes every caller say which it is.
   */
  priorAnswers: readonly PriorQuestionAnswer[];
  /**
   * THE ANSWERS THE USER ASKED TO BE SAVED FOR FUTURE APPLICATIONS (ticket
   * 6aff263), as `submission/index.ts`'s `loadSavedAnswers` projected them.
   * `[]` is the normal state: a user who has never ticked the box has
   * none, and nothing here ever fills.
   *
   * A SEPARATE FIELD FROM `priorAnswers`, FED BY A SEPARATE QUERY, AND
   * CONSUMED BY A SEPARATE FUNCTION. Ticket 6aff263 is explicit that the
   * two must not be conflated: `priorAnswers` is this posting's own
   * conversation and needs no consent to be repeated back to the form it
   * was typed into; these have crossed an application boundary and exist
   * only because the user said they may. Folding them into one list would
   * make the consent rule a property of which element you happened to
   * read.
   *
   * REQUIRED, for the reason `priorAnswers` and `maxAnnualSalaryUsd` are:
   * an optional field defaulting to `[]` is indistinguishable from a
   * caller that forgot it, and "forgot it" here means cross-application
   * reuse silently stops working.
   */
  savedAnswers: readonly SavedQuestionAnswer[];
  /**
   * THE COMPANY ON THE APPLICATION THIS FORM BELONGS TO (ticket 6aff263),
   * or `null` when there is no usable name -- which is an honest
   * `undecided` and never a silent pass.
   *
   * THE DEBT THIS FIELD PAYS, named in `6aff263`'s own comment #1 and
   * measured twice: `f4caf89`'s parent claimed the employer name already
   * reached the planner. It did not -- nothing under `applybot/` received
   * one, because `company` lives on the `applications` row and a job
   * references it only by `application_id`. `0974a0b` classified at the
   * API's dashboard READ path instead, so the worker's plan path still had
   * no name at all.
   *
   * WHAT IT IS FOR, AND IT IS ONLY FOR THIS. `consumeSavedAnswer` re-runs
   * `classifyQuestionReuse` against the employer whose form is being
   * filled NOW, which is the one input that has changed since the answer
   * was saved. Nothing else in this file reads it: it is not a fill value,
   * it is never typed into a control, and no rule about what ApplyBot
   * answers consults it. See `consumeSavedAnswer` for why a `null` here
   * refuses every saved answer rather than waving them through.
   */
  employerName: string | null;
  /**
   * Layer 4's reply, exactly as the `FieldMapper` returned it -- or `null`
   * when there was no call (a caller that has no mapper at all).
   *
   * DELIBERATELY THE RAW OUTCOME RATHER THAN VALIDATED MAPPINGS:
   * `buildFillPlan` validates it itself (`validateSemanticMappings`), so
   * there is no caller-visible way to hand the plan an unvalidated
   * mapping, and no second code path for a future caller to forget.
   *
   * `null`, and a `skipped` outcome, are not "fill what layer 3 claimed":
   * the agreement rule has no second opinion to check against, so nothing
   * fills. That is what a test which forgets to inject a mapper gets --
   * feature off, never a live call and never a one-reading fill.
   */
  semantic: FieldMapperOutcome | null;
}

/**
 * Design §3.1 rule 2, DECIDED BY NICOLE 2026-12-10: auto-fill every
 * `direct` polarity; ask whenever the polarity is `negated` AND the
 * preference is in this set.
 *
 * §4.1's `requiresSponsorship` row used to contradict this (it said Auto
 * even on the inverted phrasing); that row was corrected under ticket
 * `6cd010b` and now agrees with §3.1 rule 2 and §10.1 -- Ask on `negated`,
 * Auto on `direct`. No implementation change was needed; this file already
 * matched the decision.
 *
 * "Plus any clearance field if one is ever stored" -- none is. A clearance
 * question therefore has no key for either layer to name, so it is
 * unclaimed and required-unclaimed asks (§6.2). There is a test for that.
 */
export const ELIGIBILITY_PREFERENCE_KEYS: ReadonlySet<ApplyBotPreferenceKey> = new Set([
  "authorizedToWorkInUs",
  "requiresSponsorship",
  "usCitizen",
]);

/**
 * Keys ApplyBot will not answer when LAYER 4 IS THE ONLY READER. Design
 * §3.1 allows a layer-4-only control to be filled "for a question with no
 * structural signal at all the model is the only reader there is" --
 * except for the never-answer categories, which this set is.
 */
export const SINGLE_READING_FORBIDDEN_KEYS: ReadonlySet<ApplyBotPreferenceKey> = new Set([
  "authorizedToWorkInUs",
  "requiresSponsorship",
  "usCitizen",
  "backgroundCheckConsent",
  "salaryAsk",
  "minAnnualSalaryUsd",
  "skillRatings",
  // Never-answer item 9: a total years figure claimed against whichever
  // question the model thought was asking for one.
  "yearsOfExperience",
  // The resume: layer 3 refuses a file input labelled "Cover Letter",
  // "Portfolio" or "Photo", and without this a layer-4-only mapping would
  // attach the resume to one of them -- a wrong document in a real
  // employer's hands, with no way to take it back.
  "resumeFile",
  "race",
  "gender",
  "veteranStatus",
  "disabilityStatus",
  "pronouns",
]);

// ---------------------------------------------------------------------------
// Outcomes. Every control resolves to exactly one of these, and the
// required/optional promotion below turns an `unanswered` into an `ask` or
// a `skip` -- design §6.1's one rule: `required && action !== "fill"` asks.
// ---------------------------------------------------------------------------

interface FillOutcome {
  kind: "fill";
  /** Null only for `derivation: "user_answer"` -- see ApplyBotFillEntry. */
  preferenceKey: ApplyBotPreferenceKey | null;
  value: ApplyBotFillValue;
  derivation: ApplyBotDerivation;
  polarity: ApplyBotPolarity;
}

interface UnansweredOutcome {
  kind: "unanswered";
  askReason: ApplyBotAskReason;
  skipReason: ApplyBotSkipReason;
  preferenceKey: ApplyBotPreferenceKey | null;
  polarity: ApplyBotPolarity | null;
  /**
   * Ask even when the control is optional. Two rules need it, both because
   * the never-answer list promises a question rather than silence:
   * never-answer item 6 ("if a form asks for your minimum, that's a
   * question it brings to you") and §3.1 rule 1's label divergence, which
   * the design states unconditionally.
   */
  forceAsk?: boolean;
  salaryConflict?: { computedAskUsd: number; floorUsd: number };
}

type Outcome = FillOutcome | UnansweredOutcome;

function unanswered(
  askReason: ApplyBotAskReason,
  skipReason: ApplyBotSkipReason,
  preferenceKey: ApplyBotPreferenceKey | null = null,
  extra: Partial<UnansweredOutcome> = {},
): UnansweredOutcome {
  return { kind: "unanswered", askReason, skipReason, preferenceKey, polarity: null, ...extra };
}

// ---------------------------------------------------------------------------
// Layer-4 validation. The only place a model's reply crosses into this
// module, and it crosses as two enum-ish fields and nothing else.
// ---------------------------------------------------------------------------

export interface SemanticValidationResult {
  mappings: FieldMapping[];
  rejected: ApplyBotRejectedMapping[];
}

/**
 * Narrows a mapper's reply to mappings the plan may consider, and records
 * what it threw away.
 *
 * Every returned object is CONSTRUCTED HERE with exactly four fields, so a
 * mapper that returns extra properties (a `value`, an `answer`, free text
 * of any kind) cannot carry them any further -- an attempted injection
 * becomes a rejected mapping, which is a visible event (§6.7), rather than
 * a silent pass-through.
 */
export function validateSemanticMappings(
  inventory: FieldInventory,
  mappings: readonly FieldMapping[],
): SemanticValidationResult {
  const knownControlIds = new Set(inventory.controls.map((control) => control.controlId));
  const seen = new Set<string>();
  const accepted: FieldMapping[] = [];
  const rejected: ApplyBotRejectedMapping[] = [];

  for (const mapping of mappings) {
    if (!knownControlIds.has(mapping.controlId)) {
      rejected.push({ controlId: String(mapping.controlId), reason: "unknown_control" });
      continue;
    }
    if (seen.has(mapping.controlId)) {
      rejected.push({ controlId: mapping.controlId, reason: "duplicate_control" });
      continue;
    }
    seen.add(mapping.controlId);

    const key = mapping.preferenceKey;
    if (mapping.action === "fill") {
      if (key === null || !isApplyBotPreferenceKey(key)) {
        rejected.push({ controlId: mapping.controlId, reason: "unknown_preference_key" });
        continue;
      }
      if (BOOLEAN_PREFERENCE_KEYS.has(key) && mapping.polarity === null) {
        // Nothing says which way to answer a yes/no, so this is not a
        // claim at all. Dropping it leaves the control to layer 3 alone
        // (an ask) or unclaimed (an ask when required).
        rejected.push({ controlId: mapping.controlId, reason: "missing_polarity" });
        continue;
      }
    }

    accepted.push({
      controlId: mapping.controlId,
      action: mapping.action,
      preferenceKey: mapping.action === "fill" ? key : null,
      polarity: mapping.polarity === "negated" ? "negated" : "direct",
    });
  }

  return { mappings: accepted, rejected };
}

// ---------------------------------------------------------------------------
// The plan.
// ---------------------------------------------------------------------------

export function buildFillPlan(input: FillPlanInput): ApplyBotFillPlan {
  const structural = new Map(input.structuralClaims.map((claim) => [claim.controlId, claim]));

  const validated =
    input.semantic === null || input.semantic.status !== "mapped"
      ? null
      : validateSemanticMappings(input.inventory, input.semantic.mappings);
  const semantic =
    validated === null
      ? null
      : new Map(validated.mappings.map((mapping) => [mapping.controlId, mapping]));

  const entries: ApplyBotPlanEntry[] = [];
  const questions: ApplyBotQuestion[] = [];
  const rejectedMappings: ApplyBotRejectedMapping[] = [...(validated?.rejected ?? [])];
  const priorAnswers = priorAnswersByLabel(input);
  const savedAnswers = savedAnswersByLabel(input);

  // THE WALK IS OVER THE CONTROLS THE FORM RENDERED (design §4.2). There
  // is no second loop over the preference model anywhere in this file.
  for (const control of input.inventory.controls) {
    const claim = structural.get(control.controlId) ?? null;
    const mapping = semantic?.get(control.controlId) ?? null;
    const decided = decideControl(control, claim, mapping, semantic !== null, input);

    if (
      decided.kind === "unanswered" &&
      isNeverAnswerReason(decided.askReason) &&
      mapping !== null &&
      mapping.action === "fill"
    ) {
      // §6.7: layer 4 named a key the rule table forbids for this control.
      // Record it so an attempted injection is visible, not silent.
      rejectedMappings.push({ controlId: control.controlId, reason: "forbidden_for_control" });
    }

    // TICKET 551ddf0: THE ANSWER THE USER ALREADY TYPED, READ BACK.
    //
    // Last, and deliberately last. `decideControl` above has already run
    // every never-answer rule, every agreement rule and the whole §4.1
    // table; this only ever turns an `unanswered` into a `fill`, and only
    // for a reason that is not a refusal -- with the single exception
    // ticket 0550509 added, `never_own_words`, which is TRANSCRIPTION and
    // not authorship (see `consumePriorAnswer`). It cannot reach a control
    // the rules filled (there is nothing to ask, so nothing was ever
    // asked).
    const context: ControlDecisionContext = {
      claim,
      mapping,
      hasSemanticReading: semantic !== null,
      input,
    };
    const outcome = consumePriorAnswer(control, decided, priorAnswers, context);
    // TICKET 6aff263: AND ONLY THEN THE CROSS-APPLICATION ANSWER.
    //
    // SECOND, AND THE ORDER IS A RULE RATHER THAN A PREFERENCE. An answer
    // the user typed into THIS job's own pause card is their word on THIS
    // employer's form, given minutes ago; a saved answer is their word on
    // the same question asked by someone else, possibly months ago. When
    // both exist for one label the nearer one wins, which is the same
    // "most recent word" principle `priorAnswersByLabel` applies within a
    // job, applied across the boundary.
    //
    // The `unanswered` test is what expresses that: `consumePriorAnswer`
    // returns a `fill` only when it consumed something, so reaching here
    // with an `unanswered` outcome means this job's own answers had
    // nothing for this control -- and any other outcome (a rule's fill, a
    // refusal) is left exactly as it was found, same as above.
    const finalOutcome =
      outcome.kind === "unanswered"
        ? consumeSavedAnswer(control, outcome, savedAnswers, context)
        : outcome;

    const entry = toEntry(control, finalOutcome);
    entries.push(entry);
    if (entry.action === "ask") questions.push(entry.question);
  }

  return { entries, questions, rejectedMappings };
}

// ---------------------------------------------------------------------------
// Ticket 551ddf0: consuming an answer the user typed into a pause card.
//
// Nicole, 2026-12-30, on the loop this exists to close: "I like the way you
// print out everything that went wrong, and then the user can update it,
// and then when it gets resumed, it can just try again." Before this it
// could not: `submission/index.ts`'s `findAnsweredResumeChoice` read back
// the ONE question ApplyBot authors itself, and every employer-authored
// field was saved, displayed, and ignored by the next plan. Measured on one
// real posting on 2026-12-31: 19 question rows on one job, the same six
// questions in three rounds, 13 of them answered, at ~$0.22 a press.
// ---------------------------------------------------------------------------

/**
 * THE MATCHING RULE, AND WHAT HAPPENS WHEN A LABEL CHANGES -- the hard
 * half of this ticket, so the argument is here rather than in a report.
 *
 * `findAnsweredResumeChoice` can match on a CONSTANT, because ApplyBot
 * authored the question it is looking for. An employer-authored field has
 * no such key: `applybot_job_questions` stores `question_text`,
 * `control_kind`, `options`, `kind` and the answer, and no `control_id` --
 * so **the question text is the only handle there is**, and it is a handle
 * the employer may change between two reads of the same form.
 *
 * SO THE JOIN IS EXACT EQUALITY ON THE TRIMMED VISIBLE LABEL, and a label
 * that changed does not match anything. The control then asks again, with
 * its new wording, and the user answers the question they are actually
 * being asked. That is the deliberate, asymmetric choice: **re-asking costs
 * a click; mis-filling sends the wrong answer to a real employer and cannot
 * be taken back.** No normalisation, no similarity, no prefix: "Why do you
 * want to work here?" and "Why do you want to work at Wealthfront?" are
 * different questions and a user who answered the first has not answered
 * the second.
 *
 * AND A LABEL THAT IDENTIFIES TWO CONTROLS IS NOT A HANDLE EITHER. Nothing
 * makes a visible label unique -- `controlId` is the inventory's unique
 * key, labels are not, and a form with two "Please explain" boxes is
 * ordinary. Two such controls both asked, the user answered both, and the
 * two rows are then indistinguishable: "last answered wins" would put one
 * answer into both boxes, which is the mis-fill above with extra steps. So
 * a label the CURRENT inventory renders more than once is dropped from this
 * map entirely and every control carrying it asks again. An empty label is
 * dropped for the same reason -- it identifies nothing.
 *
 * LAST ANSWERED WINS, BY ORDINAL, which is `findAnsweredResumeChoice`'s own
 * rule and for its own reason: a job can pause, be answered, run on and
 * pause again, and `pauseApplyJobForQuestions` numbers each pause's
 * questions after the previous pause's. The caller hands these over oldest
 * first, so a later entry overwriting an earlier one IS that rule. It is
 * also what makes the three-round shape on job `8abe9278` behave: rounds 2
 * and 3 of the same six questions simply overwrite round 1, and a round
 * that was asked but never answered is not in this map at all and shadows
 * nothing.
 */
function priorAnswersByLabel(input: FillPlanInput): ReadonlyMap<string, unknown> {
  const timesRendered = new Map<string, number>();
  for (const control of input.inventory.controls) {
    const label = control.visibleLabel.trim();
    timesRendered.set(label, (timesRendered.get(label) ?? 0) + 1);
  }
  const byLabel = new Map<string, unknown>();
  for (const prior of input.priorAnswers) {
    const label = prior.questionText.trim();
    if (label === "") continue;
    if (timesRendered.get(label) !== 1) continue;
    byLabel.set(label, prior.answer);
  }
  return byLabel;
}

/**
 * The user's own answer, or the outcome the rules reached, unchanged.
 *
 * WHY THE REFUSALS ARE EXCLUDED, and it is the regression a broader fix
 * would cause. Every reason in `NEVER_ANSWER_REASONS` is a REFUSAL -- a
 * statement that this product will not answer this class of question on
 * anyone's behalf, on every plan, however the user replies. An attestation
 * is the clearest case: ticket 439cdbb renders it as a notice rather than
 * an answer box precisely because the answer would never be read, and
 * consuming one here would re-offer the user a box, accept their tick, and
 * put ApplyBot's name on an accuracy attestation it is not allowed to
 * make. A refused question is not an unanswered one, and only unanswered
 * ones are consumable. (`439cdbb` owns how the refusals are PRESENTED;
 * this ticket deliberately does not widen or narrow that set.)
 *
 * Everything else that asks is in scope, including `label_divergence`: the
 * card shows the user the control's verbatim visible label, and a user who
 * has read the question and answered it has adjudicated the divergence
 * that the two readers could not. That is a deliberate inclusion, not an
 * oversight -- the whole point of a pause is that the human is the better
 * reader.
 *
 * TICKET 0550509 ADDS EXACTLY ONE EXCEPTION TO THAT PARAGRAPH:
 * `never_own_words`. Nicole decided it on 2026-12-31, choosing between
 * three options each stating what it does, and the option she chose is
 * "transcribe what you typed" -- ApplyBot fills a long-answer box with the
 * EXACT TEXT THE USER TYPED ON THE CARD. Her words for what the refusal
 * becomes: *"ApplyBot doesn't author an essay"* rather than *"ApplyBot
 * won't touch a big box."*
 *
 * **TRANSCRIPTION, NOT AUTHORSHIP, AND THE DIFFERENCE IS THE WHOLE
 * DECISION.** Never-answer item 1 forbids ApplyBot AUTHORING prose -- the
 * harm is a model inventing a person's motivation and submitting it under
 * their name. Carrying a sentence the user typed themselves, verbatim, into
 * the box they were shown it next to is a different act. So the refusal is
 * unchanged where it is doing its job: `answeredFillValue` below only ever
 * returns a string the user supplied, this file has no code path from a
 * model's reply to a form value (property 1 at the top of this file), and
 * an own-words control with NO stored answer still asks, forever, exactly
 * as before.
 *
 * WHY IT MATTERED ENOUGH TO CHANGE. `isOwnWordsControl` is true for EVERY
 * textarea regardless of wording, and `fill` pauses on ANY outstanding ask
 * before it types anything into the page. So one unanswerable own-words
 * control meant nothing on the form got filled and nothing got submitted --
 * a user could never finish an application carrying a long-answer box, no
 * matter how mundane the box or how many times they answered it. Measured
 * on a real posting on 2026-12-31: after 551ddf0 landed, five of six
 * questions filled from the user's answers and the sixth came back a fourth
 * time with `reason: never_own_words`.
 *
 * `isOwnWordsControl` AND `OWN_WORDS_PHRASES` ARE DELIBERATELY UNTOUCHED.
 * The option she did NOT choose was narrowing the rule so a box's SHAPE
 * stops being the signal; keeping the classification as broad as it is means
 * no judgement call about which textareas are essays has to be made
 * anywhere.
 */
function consumePriorAnswer(
  control: InventoryControl,
  outcome: Outcome,
  priorAnswers: ReadonlyMap<string, unknown>,
  context: ControlDecisionContext,
): Outcome {
  if (outcome.kind !== "unanswered") return outcome;
  if (isNeverAnswerReason(outcome.askReason)) {
    if (outcome.askReason !== "never_own_words") return outcome;
    if (ownWordsHidesAnotherRefusal(control, context)) return outcome;
  }
  const label = control.visibleLabel.trim();
  if (!priorAnswers.has(label)) return outcome;
  const value = answeredFillValue(control, priorAnswers.get(label));
  if (value === null) return outcome;
  return {
    kind: "fill",
    // Kept when the rules identified one, which they do for a question the
    // preference model covers but had nothing stored for -- a salary ask,
    // a years-of-experience box. Null is the ordinary case: an
    // employer-authored field answers to no preference at all.
    preferenceKey: outcome.preferenceKey,
    value,
    derivation: "user_answer",
    // A FACT ABOUT THE LABEL, not about this operation, which is what
    // `polarity` means everywhere else in this file: `negated` says the
    // question is phrased in the negative, and `derivation` is what says
    // whether anything was inverted. Nothing is inverted here -- a user's
    // own word is taken literally, in every phrasing -- and
    // `"user_answer"` is the record of that.
    polarity: outcome.polarity ?? "direct",
  };
}

// ---------------------------------------------------------------------------
// Ticket 6aff263: consuming an answer the user saved for FUTURE
// applications -- the half of Nicole's decision `d27018f` that crosses an
// employer boundary.
//
// Her words: "save this answer for future applications. And then every
// future application should answer with that." And the constraint she put
// on it in the same breath: "That's my way of offering the intelligent
// learning that I would want from a bot, letting them know that it's
// happening, and then letting them control it and change it if they don't
// like it anymore."
//
// THE DISTINCTION THAT DEFINES THIS WHOLE SECTION, and it is the reason
// these are two functions and not one: `551ddf0` reuses an answer within
// ONE application because the user just typed it there. Reusing it on a
// DIFFERENT employer's form is permitted only because the user ticked a
// box saying so. The tick is a consent record, not a UI nicety, and the
// read path below refuses without it -- structurally, because an answer
// saved without it is not in `input.savedAnswers` at all.
// ---------------------------------------------------------------------------

/**
 * The saved answers that may be matched against THIS form, by label.
 *
 * EVERY RULE `priorAnswersByLabel` APPLIES, APPLIES HERE TOO, and for the
 * same reasons -- exact equality on the trimmed visible label, an empty
 * label dropped because it identifies nothing, and a label the CURRENT
 * inventory renders more than once dropped entirely because it is not a
 * handle. Read that function's comment for the argument; it is not
 * repeated here. The rules are duplicated rather than shared because the
 * two maps are built from different sources under different authority, and
 * a shared helper would be one edit away from making the consent rule
 * apply to both lists or to neither.
 *
 * WHAT IS NOT APPLIED HERE: "last answered wins". There is nothing to
 * resolve -- a saved answer is unique per (user, question text) at the
 * schema level (`applybot_saved_answers`'s own unique constraint), so two
 * entries in this list can never carry the same label. If they somehow do,
 * the later one wins by the same mechanism, which is the same answer to
 * the same question either way.
 */
function savedAnswersByLabel(input: FillPlanInput): ReadonlyMap<string, unknown> {
  const timesRendered = new Map<string, number>();
  for (const control of input.inventory.controls) {
    const label = control.visibleLabel.trim();
    timesRendered.set(label, (timesRendered.get(label) ?? 0) + 1);
  }
  const byLabel = new Map<string, unknown>();
  for (const saved of input.savedAnswers) {
    const label = saved.questionText.trim();
    if (label === "") continue;
    if (timesRendered.get(label) !== 1) continue;
    byLabel.set(label, saved.answer);
  }
  return byLabel;
}

/**
 * The answer the user saved for future applications, or the outcome the
 * rules reached, unchanged.
 *
 * FOUR GATES, EACH REFUSING, AND EACH FOR ITS OWN REASON. The asymmetry
 * Nicole set for this whole feature decides every one of them: **wrong in
 * one direction costs one extra click; wrong in the other sends one
 * employer's answer to a different employer and cannot be taken back.**
 *
 * 1. NOTHING THE RULES REFUSED IS CONSUMABLE -- every `NEVER_ANSWER_REASONS`
 *    reason, WITH NO EXCEPTION, which is deliberately stricter than
 *    `consumePriorAnswer` immediately above. That function carries ticket
 *    0550509's `never_own_words` exception, because transcribing the
 *    sentence the user typed on THIS job's card back into the box they
 *    were shown it next to is transcription rather than authorship. A
 *    saved answer is not that: carrying an essay written for one employer
 *    into a different employer's essay box is exactly the surprise
 *    `d27018f` exists to prevent, and it is the one Nicole named first
 *    ("that would save a Wealthfront-specific essay and send it to the
 *    next employer"). So own-words controls refuse here, and an attestation
 *    refuses here, and this is the SECOND independent guard on the
 *    attestation case -- the write path never stores one
 *    (`applybot_saved_answers` is written only for `kind = 'field'` rows),
 *    and this refuses one even if a row somehow existed.
 * 2. THE LABEL MUST MATCH (`savedAnswersByLabel` above).
 * 3. THE QUESTION MUST STILL BE REUSABLE AGAINST **THIS** EMPLOYER.
 *    `classifyQuestionReuse` is re-run here, on the current form's own
 *    control and the company whose form is being filled now -- not the one
 *    the answer was saved from. This is why `FillPlanInput.employerName`
 *    exists at all.
 *
 *    WHY RE-CLASSIFY WHEN THE CHECKBOX WAS ALREADY GATED ON IT. Because
 *    the verdict is a function of (label, employer) and only ONE of those
 *    two was known when the checkbox was offered. `0974a0b`'s review
 *    accepted classifying at ask time on exactly that understanding: "the
 *    reuse decision for a FUTURE application needs that future employer's
 *    name, so a verdict frozen at ask time would be the wrong verdict at
 *    the point you consume it." This is the point where it is consumed.
 *
 *    AND WHAT IT ACTUALLY CATCHES, stated honestly rather than implied,
 *    because the match is exact and that narrows it a lot: the labels
 *    agree by construction, so the only input that differs is the employer
 *    name -- i.e. this fires on a question that names the employer whose
 *    form is being filled NOW. A `null` employer name refuses everything
 *    (`employer_name_unknown` is `undecided`, and `undecided` does not
 *    reuse), which is the gate doing its job in the one direction that
 *    matters: a worker that fails to plumb the name stops reusing saved
 *    answers rather than quietly reusing them unchecked.
 * 4. THE VALUE MUST STILL PLACE ON THIS CONTROL, and for a choice control
 *    it must place UNAMBIGUOUSLY -- see `savedOptionIsUnambiguous`.
 *
 * Only then does it fill, as `derivation: "saved_answer"`, which is the
 * label the plan shows the user and the one `fill` counts usage from.
 */
function consumeSavedAnswer(
  control: InventoryControl,
  outcome: UnansweredOutcome,
  savedAnswers: ReadonlyMap<string, unknown>,
  context: ControlDecisionContext,
): Outcome {
  if (isNeverAnswerReason(outcome.askReason)) return outcome;
  const label = control.visibleLabel.trim();
  if (!savedAnswers.has(label)) return outcome;
  if (!classifyQuestionReuse(control, context.input.employerName).reusableAcrossEmployers) {
    return outcome;
  }
  const value = answeredFillValue(control, savedAnswers.get(label));
  if (value === null) return outcome;
  if (!savedOptionIsUnambiguous(control, value)) return outcome;
  return {
    kind: "fill",
    preferenceKey: outcome.preferenceKey,
    value,
    derivation: "saved_answer",
    polarity: outcome.polarity ?? "direct",
  };
}

/**
 * TICKET 678820d'S HAZARD, REFUSED RATHER THAN MOVED (ticket 6aff263).
 *
 * **THE MEASURED SHAPE.** `answeredOptionValueMatch` matches a stored
 * answer against the control's option VALUES, and Ashby radios ship with no
 * `value=` attribute at all -- 28 of 28 in the captured sample -- so every
 * member of such a group carries the same placeholder value. Within one
 * application that is already bad and is already caught: the answer is
 * stored as that placeholder, the planner resolves it to the FIRST member
 * carrying it, and `fill`'s `assertOptionsAreDistinguishable` then throws,
 * which is a loud stop and the right failure direction.
 *
 * **ACROSS APPLICATIONS IT IS WORSE, WHICH IS WHY THIS GUARD IS HERE AND
 * NOT THERE.** A saved placeholder matched against a DIFFERENT employer's
 * indistinguishable group resolves to that form's first option -- whatever
 * it happens to say -- and the only thing standing between that and a real
 * employer is a guard two steps later, in `fill`. Relying on it would be
 * moving the loop rather than closing it, which is precisely what `678820d`
 * says a fix must not do. So a saved answer whose value does not identify
 * exactly ONE option is refused here, in the plan, and the control asks
 * again with its own wording.
 *
 * **WHY IT IS NOT IN `answeredFillValue` INSTEAD**, where it would cover
 * `551ddf0`'s same-application path too: that path's behaviour is
 * `678820d`'s subject and not this ticket's, it is already guarded by the
 * throw in `fill`, and changing it here would change what ApplyBot does
 * with an answer the user typed for the form in front of them -- a
 * different decision, for a different ticket, with a different owner.
 *
 * Returns true for every value kind that names no option at all; there is
 * nothing for this rule to say about text, numbers or booleans.
 */
function savedOptionIsUnambiguous(control: InventoryControl, value: ApplyBotFillValue): boolean {
  const chosen =
    value.kind === "option" ? [value.option] : value.kind === "options" ? value.options : [];
  if (chosen.length === 0) return true;
  const options = control.options ?? [];
  return chosen.every((picked) => options.filter((option) => option.value === picked).length === 1);
}

/**
 * Everything `decideControl` was given about this control, so a decision
 * can be re-asked for with one rule suppressed. Ticket 0550509's only
 * caller; `buildFillPlan` already holds all four.
 */
interface ControlDecisionContext {
  claim: StructuralClaim | null;
  mapping: FieldMapping | null;
  hasSemanticReading: boolean;
  input: FillPlanInput;
}

/**
 * TICKET 0550509'S LOAD-BEARING GUARD: is this own-words control ALSO
 * refused on some other ground, which the own-words rule reached first?
 *
 * **THE HAZARD, AND IT IS AN ORDERING ACCIDENT RATHER THAN ANYTHING
 * VISIBLE.** `decideControl` runs `isOwnWordsControl` BEFORE the attestation
 * rule, the bundled-consent rule and the §4.1 table that produces
 * `never_disclose_floor`. So a TEXTAREA whose label reads *"I certify that
 * the information provided is accurate and complete"* is reported as
 * `never_own_words` and never reaches the attestation check at all -- the
 * refusal that actually applies to it is the one it never gets. Before this
 * ticket that was harmless, because both reasons refuse. Making
 * `never_own_words` consumable turns it into a hole: a stored answer against
 * that label would have let ApplyBot tick an accuracy attestation.
 *
 * **NEVER-ATTEST IS SETTLED** (Nicole, 2026-12-10 and confirmed again
 * 2026-12-31, ticket `a4fd1a7`): there is no "unless" clause, no escape
 * hatch, and transcription is no exception -- an attestation is a legal
 * statement about a person, not a sentence they are being asked to write.
 * The same holds for the other two: a bundled consent is not the one consent
 * ApplyBot may give, and never-answer item 6's salary floor is a negotiating
 * position the user set as a walk-away number, not an answer they typed on a
 * card.
 *
 * **SO THE GUARD IS A RE-DECISION, NOT A SECOND COPY OF THE RULES.** It asks
 * `decideControl` the same question with own-words classification suppressed
 * and reports whether what comes back is still a refusal. A duplicated list
 * of "the refusals that come after own-words" would be a second statement of
 * a fact that lives in `decideControl`'s ordering -- exactly the kind of
 * sentence this codebase keeps finding has rotted -- whereas this one cannot
 * drift: any refusal a future edit adds anywhere after the own-words check is
 * respected here the day it lands, with no edit to this function.
 * `decideControl` is pure (it reads its arguments and returns an outcome;
 * nothing in this file mutates through it), so asking it twice is free of
 * consequence beyond the answer.
 *
 * A re-decision that comes back `fill` is NOT a refusal and does not block
 * transcription: it means the rules know a stored-preference answer for a
 * control they were forbidden to fill, and the user has since typed one
 * themselves against the label they were shown. Their own words win, which is
 * the whole point of the pause.
 */
function ownWordsHidesAnotherRefusal(
  control: InventoryControl,
  context: ControlDecisionContext,
): boolean {
  const withoutOwnWords = decideControl(
    control,
    context.claim,
    context.mapping,
    context.hasSemanticReading,
    context.input,
    "ignore_own_words",
  );
  return withoutOwnWords.kind === "unanswered" && isNeverAnswerReason(withoutOwnWords.askReason);
}

/**
 * The option a USER-CHOSEN answer names, matched BYTE-FOR-BYTE on
 * `option.value`, or null when the control no longer offers it.
 *
 * NOT `exactOptionMatch`, which is "exact" only up to
 * `normalizeForOptionMatch` (`toLowerCase()` plus dropping every
 * non-alphanumeric character). That normalisation is right for its own
 * callers -- `yearsOfExperienceFill` and `voluntaryDisclosureFill` compare
 * a value from OUR preference model against an employer's spelling of the
 * same idea, where "2+ years" and "2 years" must meet -- and it is wrong
 * here, because two of a form's own options can collapse onto one key:
 * `C`, `C++` and `C#` all normalise to `c`, and `Yes` and `Yes!` both to
 * `yes`. Under normalisation the FIRST option that collapses equal wins,
 * so a user who picked `C++` on the card gets `C` typed into a real
 * employer's form under their own name, and no read-back can catch it
 * because `C` is a genuine option the box accepts.
 *
 * Byte equality is lossless here and nowhere else in this file, because of
 * exactly where this string came from: the needs-input card renders the
 * question's stored option list and sends back `option.value` verbatim
 * (`ApplyBotNeedsInputSection.tsx`'s `onChange(option.value)`, for both the
 * radio and the checkbox branch), and those stored values are the control's
 * own, copied unchanged by `questionDraftFor`. So an answer that came from
 * the card either equals an offered value exactly or names an option the
 * employer has since changed -- and the second is a re-ask, not a near miss
 * to be recovered by loosening the comparison.
 *
 * LABELS ARE NOT MATCHED, for the same reason: the card never sends one, so
 * a label match could only ever fire on an answer this product did not
 * produce, and two options may legitimately share a label.
 */
function answeredOptionValueMatch(
  control: InventoryControl,
  answer: string,
): InventoryOption | null {
  if (answer === "") return null;
  for (const option of control.options ?? []) {
    if (option.value === answer) return option;
  }
  return null;
}

/**
 * The user's stored answer as a value THIS control can carry, or null when
 * it cannot carry it -- in which case the control asks again.
 *
 * RESOLVED AGAINST THE CONTROL AS IT IS NOW, never against the shape the
 * question had when it was asked (which is why `PriorQuestionAnswer` does
 * not carry it). The consequence is that a control whose SHAPE changed
 * under a stable label re-asks for free: a text box that became a dropdown
 * cannot carry free text as an option, a dropdown whose options the
 * employer replaced no longer offers the one the user picked, and a yes/no
 * that became a text box cannot carry "Yes" as a boolean. Each of those
 * returns null here and asks.
 *
 * THE ANSWER IS NEVER NORMALISED INTO MEANING (design §4.3), and on the
 * option path it is never normalised AT ALL -- see
 * `answeredOptionValueMatch` below. The only vocabularies read are ones
 * with exactly one author each: the form's own option values
 * (byte-identical, because the card sent one back), and this product's own
 * two yes/no words for a control the form gave no options for. There is no
 * guessing at prose -- "yep" is not a yes, and asking again is the right
 * answer to it.
 */
function answeredFillValue(control: InventoryControl, answer: unknown): ApplyBotFillValue | null {
  switch (control.kind) {
    // NEVER, and each for its own reason. `file` is the resume path's
    // alone -- `submission/index.ts`'s `chooseResume` is the only thing
    // that may name a document, and a typed answer cannot name file bytes.
    // `password` and `bot_check` are never-answer classes that
    // `decideControl` has already refused above; listed here so that this
    // function is safe to read on its own and a future caller cannot make
    // it the only guard.
    case "file":
    case "password":
    case "bot_check":
      return null;
    case "checkbox": {
      const checked = booleanAnswer(answer);
      return checked === null ? null : { kind: "boolean", checked };
    }
    case "radio_group":
    case "select":
    case "combobox": {
      // The answer the card sent is one of the form's OWN option values
      // (apps/web's QuestionField renders the stored option list), so this
      // is an equality against what the control offers today -- the same
      // staleness property `chooseResume` has: an option the employer
      // removed is not an option, and the question is asked again.
      if (typeof answer !== "string") return null;
      const option = answeredOptionValueMatch(control, answer);
      return option === null
        ? null
        : { kind: "option", option: option.value, optionLabel: option.label };
    }
    case "multi_select": {
      if (!Array.isArray(answer) || answer.length === 0) return null;
      const options: string[] = [];
      const optionLabels: string[] = [];
      for (const picked of answer) {
        if (typeof picked !== "string") return null;
        const option = answeredOptionValueMatch(control, picked);
        // ALL OF THEM OR NONE. Dropping a selection the form no longer
        // offers would submit a narrower answer than the user gave, under
        // their name, with nothing telling them it happened.
        if (option === null) return null;
        if (options.includes(option.value)) return null;
        options.push(option.value);
        optionLabels.push(option.label);
      }
      return { kind: "options", options, optionLabels };
    }
    case "number": {
      // The card renders a number control as a TEXT box (questionDraftFor
      // maps the `number` shape to `controlKind: "text"`, because the pause
      // UI has no numeric kind), so what comes back is a string.
      if (typeof answer !== "string") return null;
      const text = answer.trim();
      // Strict, and no thousands separators: `Number("")` is 0 and
      // `Number(" 12 ")` is 12, so a shape check has to come first. A
      // figure this rejects is asked again rather than guessed at.
      if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
      const parsed = Number(text);
      if (!Number.isFinite(parsed)) return null;
      // The CANONICAL form is what gets typed, not the user's spelling of
      // it: `fill`'s read-back compares the box against `String(number)`,
      // so "5.0" would be typed as "5" and then read back as a mismatch
      // that fails a job over a formatting difference. Same number, one
      // spelling.
      return { kind: "number", number: parsed };
    }
    case "date": {
      // An `input[type=date]` holds `YYYY-MM-DD` and silently blanks
      // anything else, which `fill`'s read-back would then report as a
      // mismatch and fail the job on. The card renders a native date
      // input, so this is what it sends; anything else asks again.
      if (typeof answer !== "string") return null;
      const text = answer.trim();
      return /^\d{4}-\d{2}-\d{2}$/.test(text) ? { kind: "text", text } : null;
    }
    default: {
      // The free-text kinds: text, textarea, email, tel, url. Asserted
      // rather than assumed, so a new `ControlKind` lands in this function
      // as a refusal to fill rather than as free text typed into something
      // nobody classified.
      if (!isFreeTextControl(control)) return null;
      if (typeof answer !== "string") return null;
      // Trimmed, as `textFill` trims a stored string: whitespace is not an
      // answer, and leading whitespace is not part of one.
      //
      // CRLF NORMALISED TO LF HERE (ticket 5911aec, found by 0550509's
      // `fable` review). The card's own textarea can never produce `\r\n`
      // -- only a direct API client bypassing it can -- but if one does,
      // `fill`'s `applyValue` types this exact string into the control and
      // `readBack` then compares it, character for character, against
      // Playwright's `inputValue()`, which normalises a textarea's line
      // breaks to `\n` on read. An un-normalised `\r\n` would type fine and
      // then fail the job on read-back over a line-ending difference the
      // user never made. Normalising the one string both sides derive from
      // keeps them in agreement instead of chasing the mismatch at the
      // comparison.
      const text = answer.trim().replace(/\r\n?/g, "\n");
      if (text === "") return null;
      // A SINGLE-LINE CONTROL CANNOT HOLD A PARAGRAPH BREAK (review fix,
      // ticket 5911aec FINDING 1b). `isMultilineTextControl` now draws a
      // textarea ONLY for a real `<textarea>` control, so a non-textarea
      // control here is, by construction, single-line -- but a stored
      // answer can still carry a `\n` two different ways: the control's
      // own shape narrowed since the answer was typed (the card answered a
      // textarea, the employer's re-rendered form now offers a plain
      // `<input>` under the same label), or the API was called directly,
      // bypassing the card entirely. Either way, filling it would DOM-strip
      // the newline on a real `<input>` and fail `readBack`'s
      // character-for-character comparison against what was typed -- so
      // this asks again, the same posture as the `maxLength` refusal
      // immediately below: the control cannot carry it, so it does not get
      // part of it.
      if (control.kind !== "textarea" && text.includes("\n")) return null;
      // A BOX THAT CANNOT HOLD THE WHOLE ANSWER DOES NOT GET PART OF IT
      // (ticket 0550509). Reachable at all only now that a long answer can
      // be transcribed: an essay box carrying a `maxlength` the user's text
      // exceeds has exactly two bad outcomes if this fills anyway -- a
      // truncated essay submitted under their name, or a read-back mismatch
      // that fails the job (`submission/fill.ts`'s `readBack` compares the
      // box against the string it typed, character for character). Both are
      // worse than asking again, which is this path's standing answer to
      // "the control cannot carry it". The user is then told the real
      // question on the card and can shorten it themselves -- which is the
      // only party allowed to decide which of their sentences to drop.
      if (typeof control.maxLength === "number" && text.length > control.maxLength) return null;
      return { kind: "text", text };
    }
  }
}

/**
 * This product's own two yes/no words, matched EXACTLY.
 *
 * A bare checkbox has no options for the card to render, so the card
 * renders two buttons of our own and sends back one of these two strings
 * (apps/web's QuestionField). Matching them exactly, against shared
 * constants the buttons themselves use, is what keeps the producer and the
 * reader one fact rather than two literals -- and anything else is not a
 * boolean answer to a yes/no box, so the box asks again.
 *
 * NOT `classifyYesNoOption`, deliberately: that reads what an EMPLOYER's
 * option means and is tolerant on purpose ("y", "true", "1"). There is
 * exactly one author of the string arriving here and no reason to be
 * tolerant about it.
 */
function booleanAnswer(answer: unknown): boolean | null {
  if (answer === APPLYBOT_BOOLEAN_ANSWER_YES) return true;
  if (answer === APPLYBOT_BOOLEAN_ANSWER_NO) return false;
  return null;
}

/** The never-answer list's own reasons, as opposed to "we had no answer". */
const NEVER_ANSWER_REASONS: ReadonlySet<ApplyBotAskReason> = new Set<ApplyBotAskReason>([
  "never_own_words",
  "never_attestation",
  "bundled_consent",
  "never_untold_personal_data",
  "never_bot_check",
  "never_credentials",
  "never_payment",
  "never_disclose_floor",
]);

function isNeverAnswerReason(reason: ApplyBotAskReason): boolean {
  return NEVER_ANSWER_REASONS.has(reason);
}

function toEntry(control: InventoryControl, outcome: Outcome): ApplyBotPlanEntry {
  const label = control.visibleLabel.trim();
  if (outcome.kind === "fill") {
    return {
      action: "fill",
      controlId: control.controlId,
      preferenceKey: outcome.preferenceKey,
      value: outcome.value,
      derivation: outcome.derivation,
      polarity: outcome.polarity,
      label,
    };
  }

  // DESIGN §6.1, the one rule: a required control that is not filled asks.
  // `forceAsk` adds the two rules that ask even when optional.
  //
  // A PRE-TICKED CONTROL ALSO ASKS, which is not in the design and is a
  // gap I found while testing it. §4.2's "optional -> left blank" assumes
  // blank is what the control already is. For a box the form shipped
  // ALREADY TICKED, `skip` does not mean blank -- it means leave the
  // employer's default standing, and that default is an affirmative
  // answer ApplyBot did not give. Two live instances: an optional
  // pre-ticked marketing opt-in (never-answer item 10 promises "off
  // unless you turned them on") and an optional pre-ticked acknowledgement
  // (item 2 promises ApplyBot agrees to nothing on your behalf). Both
  // would otherwise be submitted ticked.
  //
  // The narrow alternative -- actively UNtick it -- is right for an opt-in
  // and wrong for an acknowledgement, and choosing per control means
  // deciding which never-answer rule wins. Asking is correct for both.
  if (control.required || outcome.forceAsk === true || control.preChecked === true) {
    const ask: ApplyBotAskEntry = {
      action: "ask",
      controlId: control.controlId,
      preferenceKey: outcome.preferenceKey,
      reason: outcome.askReason,
      question: buildQuestion(control, outcome.askReason, outcome.preferenceKey),
      polarity: outcome.polarity,
      label,
    };
    if (outcome.salaryConflict !== undefined) ask.salaryConflict = outcome.salaryConflict;
    return ask;
  }

  return {
    action: "skip",
    controlId: control.controlId,
    preferenceKey: outcome.preferenceKey,
    reason: outcome.skipReason,
    question:
      label === "" ? null : buildQuestion(control, outcome.askReason, outcome.preferenceKey),
    label,
  };
}

function buildQuestion(
  control: InventoryControl,
  reason: ApplyBotAskReason,
  preferenceKey: ApplyBotPreferenceKey | null,
): ApplyBotQuestion {
  return {
    controlId: control.controlId,
    // VERBATIM, as the user reads it on the form (design §6.8). Never the
    // accessible name, never a paraphrase.
    text: control.visibleLabel.trim(),
    shape: questionShape(control),
    options: (control.options ?? []).map((option) => ({
      value: option.value,
      label: option.label,
    })),
    required: control.required,
    reason,
    preferenceKey,
    // TICKET 5911aec: structural signals for the pause card's rendering,
    // never the label. `null`/`false` for anything not free text -- a
    // `number` or `date` control is asked through this same function but
    // neither has a box the card sizes by these two fields.
    maxLength: isFreeTextControl(control) ? (control.maxLength ?? null) : null,
    multiline: isMultilineTextControl(control),
  };
}

function questionShape(control: InventoryControl): ApplyBotQuestionShape {
  switch (control.kind) {
    case "number":
      return "number";
    case "date":
      return "date";
    case "file":
      return "file";
    case "checkbox":
      return "boolean";
    case "multi_select":
      return "multi_choice";
    case "radio_group":
    case "select":
    case "combobox":
      return isBooleanControl(control) ? "boolean" : "choice";
    default:
      return "text";
  }
}

// ---------------------------------------------------------------------------
// One control.
// ---------------------------------------------------------------------------

function decideControl(
  control: InventoryControl,
  claim: StructuralClaim | null,
  mapping: FieldMapping | null,
  hasSemanticReading: boolean,
  input: FillPlanInput,
  /**
   * Ticket 0550509. `"ignore_own_words"` suppresses the own-words
   * classification ONLY, so `ownWordsHidesAnotherRefusal` can find out what
   * this control would have been refused for if the own-words rule had not
   * reached it first. Never passed on the production path -- `buildFillPlan`
   * always decides with the rule in force, and the suppressed decision is
   * used as a predicate, never as a plan entry.
   */
  ownWords: "classify" | "ignore_own_words" = "classify",
): Outcome {
  // ---- The never-answer classes that depend on nothing but the control.
  // These run FIRST so that no mapping, from either layer, can route
  // around them.
  if (isBotCheckControl(control)) {
    return unanswered("never_bot_check", "never_answered");
  }
  if (control.kind === "password") {
    return unanswered("never_credentials", "never_answered");
  }
  if (isPaymentControl(control)) {
    return unanswered("never_payment", "never_answered");
  }
  if (labelMatches(control.visibleLabel, UNTOLD_PERSONAL_DATA_PHRASES)) {
    // Never-answer item 7. "The reason it can't get this wrong is that it
    // has nowhere to get them from" -- but a layer that mapped "Street
    // address" to `city` would get it wrong anyway, so the refusal is
    // explicit rather than implied.
    return unanswered("never_untold_personal_data", "never_answered");
  }
  if (ownWords === "classify" && isOwnWordsControl(control)) {
    return unanswered("never_own_words", "never_answered");
  }

  // ---- Design §3.1 rule 1's cross-check.
  if (labelsMateriallyDiverge(control.visibleLabel, control.accessibleName)) {
    return unanswered("label_divergence", "never_answered", null, { forceAsk: true });
  }

  // ---- §6.7's ORDERED attestation / consent rule. The ordering IS the
  // rule: a flat attestation match would quietly make
  // `backgroundCheckConsent` a field the user can set and ApplyBot can
  // never use, because the attestation vocabulary contains "consent".
  const consentIsInPlay =
    claim?.preferenceKey === "backgroundCheckConsent" ||
    (mapping?.action === "fill" && mapping.preferenceKey === "backgroundCheckConsent");
  if (consentIsInPlay && consentBoxIsBundled(control.visibleLabel)) {
    // Runs BEFORE the carve-out below, which is what makes the carve-out
    // safe: a box that is both a background-check consent and an accuracy
    // attestation is caught here, not waved through as "the one consent
    // ApplyBot can give".
    return unanswered("bundled_consent", "never_answered", "backgroundCheckConsent");
  }

  const resolution = agree(control, claim, mapping, hasSemanticReading);

  if (
    labelMatches(control.visibleLabel, ATTESTATION_PHRASES) &&
    !(resolution.kind === "agreed" && resolution.preferenceKey === "backgroundCheckConsent")
  ) {
    // Never-answer item 2, absolute: no privacy-notice acknowledgement, no
    // accuracy attestation, no pre-approval. Nicole declined both escape
    // hatches on 2026-12-10, so there is no "unless" clause to add here.
    return unanswered("never_attestation", "never_answered", resolution.preferenceKey ?? null);
  }

  if (resolution.kind !== "agreed") return resolution.outcome;

  const { preferenceKey, polarity } = resolution;

  // ---- §3.1 rule 2 (Nicole, 2026-12-10). Every negation is recorded
  // either way: the ask entry below carries `polarity: "negated"`.
  if (polarity === "negated" && ELIGIBILITY_PREFERENCE_KEYS.has(preferenceKey)) {
    return unanswered("negated_eligibility", "never_answered", preferenceKey, {
      polarity: "negated",
    });
  }

  const outcome = resolveByKey(preferenceKey, polarity, control, input);
  if (outcome.kind === "unanswered" && outcome.polarity === null) {
    return { ...outcome, polarity };
  }
  return outcome;
}

type Resolution =
  | { kind: "agreed"; preferenceKey: ApplyBotPreferenceKey; polarity: ApplyBotPolarity }
  | { kind: "unresolved"; outcome: UnansweredOutcome; preferenceKey: ApplyBotPreferenceKey | null };

/**
 * Design §3.1's agreement rule, over the WHOLE inventory rather than the
 * residue: layer 4 sees every control, and nothing is filled unless both
 * layers independently name the same key (and, for a boolean, the same
 * polarity).
 */
function agree(
  control: InventoryControl,
  claim: StructuralClaim | null,
  mapping: FieldMapping | null,
  hasSemanticReading: boolean,
): Resolution {
  if (!hasSemanticReading) {
    // No second reading exists for any control. Nothing can be filled;
    // the plan is honest about why.
    return {
      kind: "unresolved",
      preferenceKey: claim?.preferenceKey ?? null,
      outcome: unanswered(
        "semantic_mapping_unavailable",
        "unclaimed_optional",
        claim?.preferenceKey ?? null,
      ),
    };
  }

  if (mapping !== null && mapping.action === "ask") {
    return {
      kind: "unresolved",
      preferenceKey: claim?.preferenceKey ?? null,
      outcome: unanswered(
        "semantic_requests_ask",
        "unclaimed_optional",
        claim?.preferenceKey ?? null,
      ),
    };
  }

  const semanticKey = mapping !== null && mapping.action === "fill" ? mapping.preferenceKey : null;
  const semanticPolarity = mapping?.polarity ?? "direct";

  if (claim !== null && semanticKey !== null) {
    if (claim.preferenceKey !== semanticKey) {
      return {
        kind: "unresolved",
        preferenceKey: claim.preferenceKey,
        outcome: unanswered("layer_disagreement", "unclaimed_optional", claim.preferenceKey),
      };
    }
    // Compared whenever the CONTROL can carry a boolean, not only when the
    // KEY is one of the boolean-answered ones. `maxTravelPercent` is a
    // number, but "Are you unable to travel up to 25%?" is answered yes/no
    // -- and keying this check on BOOLEAN_PREFERENCE_KEYS alone let layer
    // 3's polarity win unchecked on exactly that control.
    if (
      (BOOLEAN_PREFERENCE_KEYS.has(semanticKey) || isBooleanControl(control)) &&
      claim.polarity !== semanticPolarity
    ) {
      return {
        kind: "unresolved",
        preferenceKey: claim.preferenceKey,
        outcome: unanswered("layer_disagreement", "unclaimed_optional", claim.preferenceKey, {
          polarity: claim.polarity,
        }),
      };
    }
    return { kind: "agreed", preferenceKey: semanticKey, polarity: claim.polarity };
  }

  if (claim !== null && semanticKey === null) {
    // "A control only layer 3 claims is Ask." This is the §3.1 mitigation
    // that catches `#phone` labelled "Emergency contact phone": layer 3's
    // phone rule claims it, layer 4 has no key for it, so it is asked
    // rather than filled.
    return {
      kind: "unresolved",
      preferenceKey: claim.preferenceKey,
      outcome: unanswered("structural_only", "unclaimed_optional", claim.preferenceKey, {
        polarity: claim.polarity,
      }),
    };
  }

  if (claim === null && semanticKey !== null) {
    if (SINGLE_READING_FORBIDDEN_KEYS.has(semanticKey)) {
      return {
        kind: "unresolved",
        preferenceKey: semanticKey,
        outcome: unanswered("semantic_only_sensitive", "unclaimed_optional", semanticKey, {
          polarity: semanticPolarity,
        }),
      };
    }
    return { kind: "agreed", preferenceKey: semanticKey, polarity: semanticPolarity };
  }

  // Unclaimed by construction (§6.2). There is no "unrecognised but
  // probably fine" branch to get wrong.
  return {
    kind: "unresolved",
    preferenceKey: null,
    outcome: unanswered("no_stored_answer", "unclaimed_optional"),
  };
}

// ---------------------------------------------------------------------------
// Design §4.1's mapping table, and §4.4's salary cases, as code.
//
// Every function below reads the user's stored data and the control. None
// of them receives a mapping, a model reply, or anything derived from one:
// by the time control reaches here, layer 4 has contributed exactly one
// thing -- the name of the key being resolved.
// ---------------------------------------------------------------------------

function resolveByKey(
  key: ApplyBotPreferenceKey,
  polarity: ApplyBotPolarity,
  control: InventoryControl,
  input: FillPlanInput,
): Outcome {
  const prefs = input.preferences;

  switch (key) {
    case "firstName":
    case "middleName":
    case "lastName":
      return textFill(key, prefs[key], control, "stored");
    case "fullName":
      return fullNameFill(prefs, control);
    case "email":
      return textFill(key, prefs.email, control, "stored");
    case "phone":
      return textFill(key, prefs.phone, control, "stored");
    case "city":
      return freeTextOnlyFill(key, prefs.city, control);
    case "currentLocation":
      return freeTextOnlyFill(key, prefs.currentLocation, control);
    case "linkedinUrl":
      return textFill(key, prefs.linkedinUrl, control, "stored");
    case "githubUrl":
      return textFill(key, prefs.githubUrl, control, "stored");

    case "authorizedToWorkInUs":
      return workAuthorizationFill(prefs.authorizedToWorkInUs, polarity, control);
    case "requiresSponsorship":
      return eligibilityBooleanFill(key, prefs.requiresSponsorship, polarity, control);
    case "usCitizen":
      return eligibilityBooleanFill(key, prefs.usCitizen, polarity, control);

    case "canStartImmediately":
      // §4.1: Auto for the yes/no, Ask for a date or a notice period in
      // weeks -- we store a boolean, not a date.
      return booleanFill(key, prefs.canStartImmediately, polarity, control);
    case "willingToRelocate":
      return booleanFill(key, prefs.willingToRelocate, polarity, control);
    case "officeDaysOk":
      // §4.1: Ask when it asks for a specific NUMBER of days.
      return booleanFill(key, prefs.officeDaysOk, polarity, control);
    case "maxTravelPercent":
      return travelFill(prefs.maxTravelPercent, polarity, control);

    case "salaryAsk":
      return salaryAskFill(control, input);
    case "minAnnualSalaryUsd":
      // NEVER-ANSWER ITEM 6, and §4.1's "Ask. Never auto". The floor is a
      // walk-away number, not an opening offer: typed into a "desired
      // salary" box it costs the user real money in a negotiation they
      // never knew had started, and item 5 does not catch it because the
      // floor IS a number they set. Disclosing a negotiating floor is a
      // decision, not a fill -- so this asks whether the control is
      // required or not.
      return unanswered("never_disclose_floor", "never_answered", key, { forceAsk: true });

    case "optInNewsletters":
    case "optInJobAlerts":
    case "optInSms":
    case "optInWhatsapp":
      return optInFill(key, prefs[key], polarity, control);

    case "hasOutsideBusiness":
    case "hasNonCompete":
    case "hasGovernmentTiesOrConflicts":
      return backgroundBooleanFill(key, prefs[key], polarity, control);
    case "backgroundCheckConsent":
      return backgroundCheckConsentFill(prefs.backgroundCheckConsent, polarity, control);

    case "yearsOfExperience":
      return yearsOfExperienceFill(prefs.yearsOfExperience, control);
    case "skillRatings":
      return skillRatingFill(prefs.skillRatings, control);
    case "aiToolsUsed":
      return aiToolsFill(prefs.aiToolsUsed, control);
    case "howDidYouHearAboutUs":
      return freeTextOnlyFill(key, prefs.howDidYouHearAboutUs, control);

    case "resumeFile":
      return resumeFill(control, input);

    case "race":
    case "gender":
    case "veteranStatus":
    case "disabilityStatus":
    case "pronouns":
      return voluntaryDisclosureFill(key, input.disclosures?.[key] ?? null, control);
  }
}

// ---- Text ----------------------------------------------------------------

function textFill(
  key: ApplyBotPreferenceKey,
  stored: string | null,
  control: InventoryControl,
  derivation: ApplyBotDerivation,
): Outcome {
  if (!isFreeTextControl(control)) return unanswered("shape_mismatch", "no_matching_option", key);
  const value = stored?.trim() ?? "";
  if (value === "") return unanswered("no_stored_answer", "no_stored_answer", key);
  return {
    kind: "fill",
    preferenceKey: key,
    value: { kind: "text", text: value },
    derivation,
    polarity: "direct",
  };
}

function fullNameFill(prefs: ApplicationPreferences, control: InventoryControl): Outcome {
  if (!isFreeTextControl(control)) {
    return unanswered("shape_mismatch", "no_matching_option", "fullName");
  }
  const first = prefs.firstName?.trim() ?? "";
  const last = prefs.lastName?.trim() ?? "";
  // Both halves are required. A "full name" box holding only a first name
  // is not a reversible composition of what the user stored; it is a
  // partial answer to a question the form asked in full.
  if (first === "" || last === "") {
    return unanswered("no_stored_answer", "no_stored_answer", "fullName");
  }
  const middle = prefs.middleName?.trim() ?? "";
  const text = [first, middle, last].filter((part) => part !== "").join(" ");
  return {
    kind: "fill",
    preferenceKey: "fullName",
    value: { kind: "text", text },
    derivation: "composed_name",
    polarity: "direct",
  };
}

/**
 * The rule §4.1 gives three times -- for `city`, `currentLocation` and
 * `howDidYouHearAboutUs`: Auto for a free-text input, Ask for a
 * typeahead/enum that requires picking one of a fixed list that may not
 * contain the user's answer. Greenhouse renders all three as async
 * comboboxes whose options are not even in the inventory (§2.1), and our
 * stored value is free text that may match none of them; picking the
 * closest one is guessing.
 */
function freeTextOnlyFill(
  key: ApplyBotPreferenceKey,
  stored: string | null,
  control: InventoryControl,
): Outcome {
  if (isFreeTextControl(control)) return textFill(key, stored, control, "stored");
  return unanswered("enum_may_not_match", "no_matching_option", key);
}

// ---- Booleans ------------------------------------------------------------

function booleanValue(control: InventoryControl, answer: boolean): ApplyBotFillValue | null {
  if (control.kind === "checkbox") return { kind: "boolean", checked: answer };
  const option = yesNoOptionFor(control, answer);
  return option === null
    ? null
    : { kind: "option", option: option.value, optionLabel: option.label };
}

function booleanFill(
  key: ApplyBotPreferenceKey,
  stored: boolean | null,
  polarity: ApplyBotPolarity,
  control: InventoryControl,
  derivationWhenDirect: ApplyBotDerivation = "stored",
): Outcome {
  if (!isBooleanControl(control)) {
    return unanswered("shape_mismatch", "no_matching_option", key);
  }
  // NULL is "the user has not answered" and is NEVER read as "no" -- the
  // schema's own discipline, which §4 says this design depends on
  // completely.
  if (stored === null) return unanswered("no_stored_answer", "no_stored_answer", key);
  const answer = polarity === "negated" ? !stored : stored;
  const value = booleanValue(control, answer);
  if (value === null) return unanswered("shape_mismatch", "no_matching_option", key);
  return {
    kind: "fill",
    preferenceKey: key,
    value,
    derivation: polarity === "negated" ? "negated" : derivationWhenDirect,
    polarity,
  };
}

/**
 * §4.1's `authorizedToWorkInUs` row, which has two Ask cases a plain
 * boolean fill would miss: an enum of authorisation TYPES (measured:
 * Vercel's "Please choose the option that describes your work
 * authorization" -- a boolean cannot pick among four visa categories), and
 * a question that is not unambiguously about US work authorisation.
 */
function workAuthorizationFill(
  stored: boolean | null,
  polarity: ApplyBotPolarity,
  control: InventoryControl,
): Outcome {
  if (isChoiceControl(control) && !isBooleanControl(control)) {
    return unanswered("authorization_enum", "no_matching_option", "authorizedToWorkInUs");
  }
  if (!mentionsTheUnitedStates(control.visibleLabel)) {
    return unanswered(
      "authorization_country_unclear",
      "no_matching_option",
      "authorizedToWorkInUs",
    );
  }
  return booleanFill("authorizedToWorkInUs", stored, polarity, control);
}

/** `requiresSponsorship` / `usCitizen`: an enum of types is not a boolean either. */
function eligibilityBooleanFill(
  key: ApplyBotPreferenceKey,
  stored: boolean | null,
  polarity: ApplyBotPolarity,
  control: InventoryControl,
): Outcome {
  if (isChoiceControl(control) && !isBooleanControl(control)) {
    return unanswered("authorization_enum", "no_matching_option", key);
  }
  return booleanFill(key, stored, polarity, control);
}

/**
 * §4.1's three background rows: Auto for the plain yes/no, Ask whenever
 * the control also demands an explanation ("if yes, describe") -- the
 * description is free text, which is in the never list.
 */
function backgroundBooleanFill(
  key: ApplyBotPreferenceKey,
  stored: boolean | null,
  polarity: ApplyBotPolarity,
  control: InventoryControl,
): Outcome {
  if (labelMatches(control.visibleLabel, EXPLANATION_REQUIRED_PHRASES)) {
    return unanswered("explanation_required", "never_answered", key);
  }
  return booleanFill(key, stored, polarity, control);
}

/**
 * §4.1: Auto only when `true`. When `false` or unset, Ask -- a form that
 * requires consent and gets "no" is an application that fails, and the
 * user should decide that rather than discover it. Never auto-`true`.
 *
 * Reached only after §6.7's bundling check in `decideControl`: this is the
 * one consent ApplyBot can give, and only when the box is that consent
 * alone.
 */
function backgroundCheckConsentFill(
  stored: boolean,
  polarity: ApplyBotPolarity,
  control: InventoryControl,
): Outcome {
  if (!stored) {
    return unanswered("consent_not_given", "never_answered", "backgroundCheckConsent");
  }
  if (!isBooleanControl(control)) {
    return unanswered("shape_mismatch", "no_matching_option", "backgroundCheckConsent");
  }
  return booleanFill("backgroundCheckConsent", stored, polarity, control);
}

/**
 * §4.1's opt-in row: Auto, and ALWAYS to the stored value, which is
 * `false` unless turned on. Never ticked by default, never ticked because
 * the form pre-ticked it -- a pre-ticked opt-in whose stored value is
 * `false` is actively UNticked (never-answer item 10).
 */
function optInFill(
  key: ApplyBotPreferenceKey,
  stored: boolean,
  polarity: ApplyBotPolarity,
  control: InventoryControl,
): Outcome {
  const unticking = control.preChecked === true && !stored && polarity === "direct";
  return booleanFill(key, stored, polarity, control, unticking ? "opt_in_untick" : "stored");
}

// ---- Numbers and buckets -------------------------------------------------

/**
 * §4.1's `maxTravelPercent` row. The honest answer to "able to travel up
 * to 60%?" from a stored maximum of 40 is NO, and that is an Auto answer
 * too -- never-answer item 3's worked case, in the other direction.
 */
function travelFill(
  stored: number | null,
  polarity: ApplyBotPolarity,
  control: InventoryControl,
): Outcome {
  const key: ApplyBotPreferenceKey = "maxTravelPercent";
  if (stored === null) return unanswered("no_stored_answer", "no_stored_answer", key);

  if (isBooleanControl(control)) {
    const threshold = singlePercentageIn(control.visibleLabel);
    if (threshold === null) {
      return unanswered("shape_mismatch", "no_matching_option", key);
    }
    const answer = polarity === "negated" ? !(threshold <= stored) : threshold <= stored;
    const value = booleanValue(control, answer);
    if (value === null) return unanswered("shape_mismatch", "no_matching_option", key);
    return { kind: "fill", preferenceKey: key, value, derivation: "travel_threshold", polarity };
  }

  if (control.kind === "number") {
    return {
      kind: "fill",
      preferenceKey: key,
      value: { kind: "number", number: stored },
      derivation: "stored",
      polarity: "direct",
    };
  }

  if (isChoiceControl(control)) {
    const exact =
      exactOptionMatch(control, `${stored}%`) ?? exactOptionMatch(control, String(stored));
    if (exact !== null) {
      return {
        kind: "fill",
        preferenceKey: key,
        value: { kind: "option", option: exact.value, optionLabel: exact.label },
        derivation: "exact_option_match",
        polarity: "direct",
      };
    }
    // §4.1: Ask when the control is an enum whose buckets straddle the
    // stored value.
    return unanswered("enum_may_not_match", "no_matching_option", key);
  }

  if (isFreeTextControl(control)) {
    return {
      kind: "fill",
      preferenceKey: key,
      value: { kind: "text", text: String(stored) },
      derivation: "stored",
      polarity: "direct",
    };
  }
  return unanswered("shape_mismatch", "no_matching_option", key);
}

/**
 * §4.1's `yearsOfExperience` row: Auto for a number input; Auto for an
 * enum whose bucket unambiguously contains the stored value; Ask when
 * buckets straddle it. "Unambiguously" is implemented as exactly one
 * parseable bucket containing the value -- zero or two or more is an Ask.
 */
function yearsOfExperienceFill(stored: number | null, control: InventoryControl): Outcome {
  const key: ApplyBotPreferenceKey = "yearsOfExperience";
  if (stored === null) return unanswered("no_stored_answer", "no_stored_answer", key);

  if (control.kind === "number") {
    return {
      kind: "fill",
      preferenceKey: key,
      value: { kind: "number", number: stored },
      derivation: "stored",
      polarity: "direct",
    };
  }
  if (isChoiceControl(control)) {
    const containing = (control.options ?? []).filter((option) => {
      const bucket = parseYearsBucket(option.label) ?? parseYearsBucket(option.value);
      if (bucket === null) return false;
      return stored >= bucket.min && (bucket.max === null || stored <= bucket.max);
    });
    if (containing.length === 1) {
      return {
        kind: "fill",
        preferenceKey: key,
        value: {
          kind: "option",
          option: containing[0].value,
          optionLabel: containing[0].label,
        },
        derivation: "experience_bucket",
        polarity: "direct",
      };
    }
    return unanswered("enum_may_not_match", "no_matching_option", key);
  }
  if (isFreeTextControl(control)) {
    return {
      kind: "fill",
      preferenceKey: key,
      value: { kind: "text", text: String(stored) },
      derivation: "stored",
      polarity: "direct",
    };
  }
  return unanswered("shape_mismatch", "no_matching_option", key);
}

/**
 * §4.1's `skillRatings` row: Auto ONLY on an exact skill-name match, and
 * only when the form's scale is mappable to 0-10 without rounding that
 * changes the claim. Ask otherwise. Never rate a skill that is not in the
 * map (epic c02e645's truthfulness rule, never-answer item 9).
 *
 * "Mappable without rounding" is implemented as: the control offers the
 * integers of a 0-10 or 1-10 scale as its options, and the stored rating
 * is one of them. A bare number input is an Ask, because nothing in the
 * inventory says what scale it is on -- a 7/10 typed into a 1-5 box is a
 * false claim about the user's own skill.
 */
function skillRatingFill(skillRatings: Record<string, number>, control: InventoryControl): Outcome {
  const key: ApplyBotPreferenceKey = "skillRatings";
  const matches = Object.keys(skillRatings).filter((skill) =>
    labelNamesSkill(control.visibleLabel, skill),
  );
  if (matches.length !== 1) return unanswered("no_stored_answer", "no_stored_answer", key);

  const rating = skillRatings[matches[0]];
  const options = control.options ?? [];
  const numbers = options.map((option) => Number.parseInt(option.value, 10));
  const allNumeric = numbers.length > 0 && numbers.every((value) => Number.isInteger(value));
  if (!allNumeric) return unanswered("shape_mismatch", "no_matching_option", key);
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  if (max !== 10 || (min !== 0 && min !== 1)) {
    return unanswered("enum_may_not_match", "no_matching_option", key);
  }
  const index = numbers.indexOf(rating);
  if (index === -1) return unanswered("enum_may_not_match", "no_matching_option", key);
  return {
    kind: "fill",
    preferenceKey: key,
    value: {
      kind: "option",
      option: options[index].value,
      optionLabel: options[index].label,
    },
    derivation: "stored",
    polarity: "direct",
  };
}

/**
 * §4.1's `aiToolsUsed` row: Auto for the intersection with the form's
 * options. NEVER add an option that is not in the stored list.
 */
function aiToolsFill(aiToolsUsed: string[], control: InventoryControl): Outcome {
  const key: ApplyBotPreferenceKey = "aiToolsUsed";
  if (!isChoiceControl(control)) return unanswered("shape_mismatch", "no_matching_option", key);
  const stored = new Set(aiToolsUsed.map(normalizeForOptionMatch).filter((entry) => entry !== ""));
  if (stored.size === 0) return unanswered("no_stored_answer", "no_stored_answer", key);
  const chosen = (control.options ?? []).filter(
    (option) =>
      stored.has(normalizeForOptionMatch(option.value)) ||
      stored.has(normalizeForOptionMatch(option.label)),
  );
  if (chosen.length === 0) return unanswered("no_stored_answer", "no_matching_option", key);
  return {
    kind: "fill",
    preferenceKey: key,
    value: {
      kind: "options",
      options: chosen.map((option) => option.value),
      optionLabels: chosen.map((option) => option.label),
    },
    derivation: "option_intersection",
    polarity: "direct",
  };
}

function exactOptionMatch(control: InventoryControl, stored: string): InventoryOption | null {
  const wanted = normalizeForOptionMatch(stored);
  if (wanted === "") return null;
  for (const option of control.options ?? []) {
    if (
      normalizeForOptionMatch(option.value) === wanted ||
      normalizeForOptionMatch(option.label) === wanted
    ) {
      return option;
    }
  }
  return null;
}

// ---- Pay (design §4.4) ---------------------------------------------------

/**
 * §4.4's table, in order. The three gates it separates are: does this form
 * even ask (handled by the inventory walk -- a form with no pay control
 * never reaches this function at all), is the box required, is there
 * anything to compute from, and does the user know what they want.
 *
 * There is NO salary-specific blocking gate anywhere: an unanswered
 * salary question is one entry in a pause's list of questions, resolved in
 * the same round trip as the others. §4.4 item 1 calls that the strongest
 * evidence that the required-with-no-answer rule is the right shape.
 */
function salaryAskFill(control: InventoryControl, input: FillPlanInput): Outcome {
  const key: ApplyBotPreferenceKey = "salaryAsk";
  const prefs = input.preferences;

  // "Yes, optional | any | any -> Leaves it blank, recorded as skipped
  // with the question text. An optional pay box is the one place where
  // saying nothing is a legitimate position, and it is reversible. Never
  // pause on it."
  if (!control.required) {
    return unanswered("salary_ask_not_chosen", "salary_optional", key);
  }

  if (prefs.salaryAsk === null) {
    // The USER-shaped reason: fixed once, in preferences, for every future
    // application.
    return unanswered("salary_ask_not_chosen", "salary_optional", key);
  }

  let amount: number;
  let derivation: ApplyBotDerivation;
  if (prefs.salaryAsk === "fixed_amount") {
    if (prefs.fixedSalaryAskUsd === null) {
      // The DB's biconditional CHECK guarantees this is present, so
      // reaching here means the row violated it. Treat it as "not chosen"
      // rather than inventing a number.
      return unanswered("salary_ask_not_chosen", "salary_optional", key);
    }
    amount = prefs.fixedSalaryAskUsd;
    derivation = "salary_fixed_amount";
  } else {
    const range = input.postedSalaryRange;
    if (range === null) {
      // The POSTING-shaped reason: there is nothing to take the
      // bottom/midpoint/top of.
      return unanswered("salary_no_posting_range", "salary_optional", key);
    }
    if (prefs.salaryAsk === "range_bottom") {
      amount = range.minUsd;
      derivation = "salary_range_bottom";
    } else if (prefs.salaryAsk === "range_top") {
      amount = range.maxUsd;
      derivation = "salary_range_top";
    } else {
      amount = Math.round((range.minUsd + range.maxUsd) / 2);
      derivation = "salary_range_midpoint";
    }
  }

  // §4.4's two bound checks, both of which PAUSE RATHER THAN CLAMP.
  const floor = prefs.minAnnualSalaryUsd;
  if (floor !== null && amount < floor) {
    return unanswered("salary_below_floor", "salary_optional", key, {
      salaryConflict: { computedAskUsd: amount, floorUsd: floor },
    });
  }
  if (amount < 0 || amount > input.maxAnnualSalaryUsd) {
    return unanswered("salary_out_of_bounds", "salary_optional", key);
  }

  if (control.kind === "number") {
    return {
      kind: "fill",
      preferenceKey: key,
      value: { kind: "number", number: amount },
      derivation,
      polarity: "direct",
    };
  }
  if (isFreeTextControl(control)) {
    return {
      kind: "fill",
      preferenceKey: key,
      value: { kind: "text", text: String(amount) },
      derivation,
      polarity: "direct",
    };
  }
  // A pay enum ("$100k-$120k") is a bucket, and picking the closest one is
  // guessing at a number the user did not name.
  return unanswered("enum_may_not_match", "salary_optional", key);
}

// ---- The resume ----------------------------------------------------------

/**
 * §4.1's `resumeUploadConsent` row and §6.6's checks. The plan says
 * "attach the selected resume"; it never carries bytes, a path or a file
 * name as a value.
 */
function resumeFill(control: InventoryControl, input: FillPlanInput): Outcome {
  const key: ApplyBotPreferenceKey = "resumeFile";
  if (control.kind !== "file") return unanswered("shape_mismatch", "resume_not_attached", key);
  if (labelMatches(control.visibleLabel, NOT_RESUME_FILE_PHRASES)) {
    // Defence in depth. Layer 3 already refuses to CLAIM a file input
    // labelled "Cover Letter", "Portfolio" or "Photo", and `resumeFile` is
    // in SINGLE_READING_FORBIDDEN_KEYS so layer 4 cannot claim one alone --
    // this is the third line, because the cost of being wrong once is a
    // wrong document in a real employer's hands with no way to take it
    // back.
    return unanswered("shape_mismatch", "resume_not_attached", key);
  }
  if (!input.preferences.resumeUploadConsent) {
    return unanswered("resume_consent_withheld", "resume_not_attached", key);
  }
  if (input.resume === null) return unanswered("resume_missing", "resume_not_attached", key);
  if (!acceptAllowsResume(control.accept ?? null, input.resume)) {
    // §6.6: check `accept` BEFORE uploading, rather than uploading
    // something that will be rejected.
    return unanswered("resume_type_not_accepted", "resume_not_attached", key);
  }
  return {
    kind: "fill",
    preferenceKey: key,
    value: { kind: "file", source: "selected_resume" },
    derivation: "resume_attachment",
    polarity: "direct",
  };
}

export function acceptAllowsResume(accept: string | null, resume: PlannedResume): boolean {
  const tokens = (accept ?? "")
    .split(",")
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token !== "");
  if (tokens.length === 0) return true;

  const contentType = resume.contentType.trim().toLowerCase();
  const dot = resume.fileName.lastIndexOf(".");
  const extension = dot === -1 ? "" : resume.fileName.slice(dot).toLowerCase();

  return tokens.some((token) => {
    if (token === "*" || token === "*/*") return true;
    if (token.startsWith(".")) return token === extension;
    if (token.endsWith("/*")) return contentType.startsWith(token.slice(0, -1));
    return token === contentType;
  });
}

// ---- Voluntary disclosures ----------------------------------------------

/**
 * §4.1's `voluntary_disclosures` row and never-answer item 4. Auto ONLY on an exact option
 * match; blank when the stored value is NULL; blank when the form's
 * taxonomy has no matching option; Ask when such a question is required.
 *
 * AND NEVER "DECLINE TO ANSWER" ON THE USER'S BEHALF -- leaving it blank
 * and declining are different answers, and that choice is the user's. That
 * is why the NULL branch below returns an unanswered outcome and never
 * looks at the control's options: there is no code path from "stored value
 * is NULL" to any option at all, let alone a decline one. When the stored
 * value IS `decline_to_answer`, filling the form's decline option is the
 * user's own answer, and the exact-match branch handles it like any other.
 *
 * Matching is normalized equality (letters and digits, case-folded), never
 * similarity: measured taxonomies include "Hispanic or Latine" against our
 * `hispanic_or_latino` and "Neurodivergent" against nothing we store. A
 * near-miss leaves the question blank, which is the safe side of a
 * question about the user's own identity.
 */
function voluntaryDisclosureFill(
  key: ApplyBotPreferenceKey,
  stored: string | null,
  control: InventoryControl,
): Outcome {
  if (stored === null) {
    return unanswered("voluntary_disclosure_required", "voluntary_disclosure_blank", key);
  }
  if (!isChoiceControl(control)) {
    return unanswered("shape_mismatch", "no_matching_option", key);
  }
  const option = exactOptionMatch(control, stored);
  if (option === null) {
    return unanswered("voluntary_disclosure_required", "no_matching_option", key);
  }
  return {
    kind: "fill",
    preferenceKey: key,
    value: { kind: "option", option: option.value, optionLabel: option.label },
    derivation: "exact_option_match",
    polarity: "direct",
  };
}
