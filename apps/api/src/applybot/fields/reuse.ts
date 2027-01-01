import type { ControlKind, InventoryControl } from "./types.js";
import { COMPANY_SPECIFIC_ANSWER_PHRASES, labelMatches, normalizeLabel } from "./vocabulary.js";

/**
 * Is one application question's ANSWER safe to reuse on a DIFFERENT
 * employer's form? (Ticket f4caf89, child of Nicole's saved-answers
 * decision `d27018f`.)
 *
 * THE ONE THING THIS DECIDES: whether a "save this answer for future
 * applications" checkbox is offered beside the question, or deliberately
 * not offered at all. Nicole's words: *"on company specific ones, we
 * simply should not offer that save check mark."*
 *
 * THE ASYMMETRY THAT SETTLES EVERY JUDGEMENT CALL IN THIS FILE, also hers:
 * **wrong in one direction costs the user one extra click; wrong in the
 * other sends an essay about one employer to a different employer.** So
 * every doubt resolves AWAY from `reusable`, and the comments below say
 * "accepted" where a false `company_specific` is the price.
 *
 * WHAT THIS FILE IS NOT:
 *
 * - It is NOT a refusal. Nothing here changes whether ApplyBot answers a
 *   question, what it types, or whether it pauses. `isOwnWordsControl`
 *   and the never-answer rules in `plan.ts` are untouched and
 *   unconsulted; see `COMPANY_SPECIFIC_ANSWER_PHRASES`'s comment in
 *   `vocabulary.ts` for why the two lists stay apart. A question can be
 *   own-words and reusable at the same time, and there is a test for
 *   exactly that.
 * - It is NOT wired into the planner. This ticket is the pure function
 *   only; `0974a0b` (the checkbox) and `6aff263` (the stored flag) are
 *   its callers and they are separate tickets.
 * - It does NOT call a model. The three-layer design in `d27018f` puts a
 *   model at layer 3 for what the first two layers cannot settle; layer 3
 *   is deferred to its own ticket, and until it exists this function
 *   answers `undecided` where a reading would have been needed.
 *
 * THE CALLER'S RULE, which is why `undecided` is a real third answer and
 * not folded into either neighbour: **only `reusable` offers the
 * checkbox.** `company_specific` and `undecided` both withhold it, but
 * they withhold it for different reasons -- one is a finding, the other is
 * an absence of one -- and layer 3's ticket needs to be able to find the
 * second without re-deciding the first.
 */

/**
 * Every control kind whose answer is multi-line prose, and therefore the
 * kind this file's two label layers are NOT competent to judge.
 *
 * A phrase list can read a question; it cannot read the answer the
 * question invites. "What would your first ninety days look like?" names
 * no employer and matches no curated phrase, and its answer is
 * nonetheless about exactly one employer -- that discrimination is what
 * layer 3 is for. Until layer 3 exists, free prose with no company signal
 * is `undecided` rather than `reusable`: one extra click against the
 * chance of forwarding an employer-specific essay.
 *
 * THE EXAMPLE HERE USED TO BE "What excites you most about this
 * opportunity?", AND IT STOPPED BEING AN EXAMPLE OF THIS RULE. Layer 2
 * grew a `this opportunity` entry, which fires BEFORE this rule runs, so
 * that question is now `company_specific` / `company_specific_phrase` --
 * measured, not inferred. The old sentence was true when written and the
 * rule it described never changed; only a phrase list two files away did.
 * Pick an example with no word pointing at the employer (this/our/us/here)
 * -- the current one, "What would your first ninety days look like?", does
 * contain a pronoun ("your"), which does not disqualify it: "your" never
 * resolves to the EMPLOYER the way "this"/"our"/"us"/"here" do, so it is
 * not one of the words this rule has to stay clear of. The free-prose test
 * in `test/applybot-question-reuse.test.ts` ("is undecided on free prose
 * with no company signal") already pins this example against list growth;
 * that test is what to check when the list grows, not a re-reading of this
 * comment.
 *
 * `textarea` ONLY, deliberately. The longer structural tests
 * `isOwnWordsControl` applies (a `maxLength` over the essay threshold, an
 * essay-length label) are a REFUSAL's thresholds and are not borrowed
 * here -- borrowing them is the conflation `d27018f` warns against, and it
 * would couple a reuse decision to a refusal's tuning. The residual gap is
 * a single-line `text` box holding prose, which the extractors have not
 * seen on a real posting; when one turns up it belongs in this set, not in
 * a copy of the refusal's constants. (Layer 2's growth NARROWS that gap
 * without closing it: a prose `text` box whose question says "this
 * employer" or "our organization" is now caught a layer earlier, but one
 * phrased without a pronoun is still read as a short structured answer and
 * comes back `reusable`. Every other claim in this block was re-checked
 * against the code when the example above was replaced -- `textarea` is
 * still the only member, and neither `MAX_NON_ESSAY_TEXT_MAXLENGTH` nor
 * `MAX_NON_ESSAY_LABEL_LENGTH` is imported or used in this file -- both
 * constants exist, at `vocabulary.ts:704-705`, but neither is reached from
 * here.)
 */
const FREE_PROSE_CONTROL_KINDS: ReadonlySet<ControlKind> = new Set<ControlKind>(["textarea"]);

/**
 * Tokens that are a company's legal form rather than its name, stripped
 * before matching because a form says "Are you currently an Acme client?"
 * while the application row may say "Acme Robotics, Inc."
 *
 * Stripping only ever WIDENS what layer 1 matches, so a wrong entry here
 * costs a click, never a leaked answer. Entries are bare tokens: a
 * trailing "." survives `normalizeLabel`, so the tokeniser strips dots
 * before looking a token up here.
 */
const LEGAL_FORM_TOKENS: ReadonlySet<string> = new Set([
  "inc",
  "incorporated",
  "llc",
  "ltd",
  "limited",
  "corp",
  "corporation",
  "co",
  "company",
  "plc",
  "gmbh",
  "ag",
  "sa",
  "nv",
  "bv",
  "oy",
  "ab",
  "pty",
  "llp",
  "lp",
]);

/**
 * Words that are never a usable single-token needle, because they are
 * grammar rather than identity. Without this, an employer named "The Home
 * Depot" contributes "the" and classifies every question on the form.
 *
 * That would be safe (it withholds checkboxes) but useless, and a layer
 * that fires on everything teaches the next reader nothing about why.
 */
const NAME_STOPWORD_TOKENS: ReadonlySet<string> = new Set([
  "the",
  "a",
  "an",
  "and",
  "of",
  "for",
  "at",
  "on",
  "in",
  "by",
  "to",
  "group",
  "holdings",
  "labs",
  "technologies",
  "solutions",
]);

/**
 * A single-token needle shorter than this is dropped, because a two-letter
 * word matches far too much ordinary English to say anything. The FULL
 * name is exempt (see `employerNeedles`), so a company genuinely called
 * "HP" is still matched by its whole name.
 *
 * RAISING THIS FAILS IN THE EXPENSIVE DIRECTION, which is why a test pins it
 * rather than a comment asking nicely. Fewer needles means fewer
 * company-specific findings means MORE `reusable` -- at 4, an employer whose
 * only distinctive token is three letters stops matching a question that
 * names it outright, and the save box is offered default-checked on an
 * answer about that one employer. 3 -> 4 survived f4caf89's first mutation
 * battery green; `applybot-question-reuse.test.ts` now has a
 * three-letter-token classification case that fails at 4.
 */
const MIN_NAME_TOKEN_LENGTH = 3;

export type QuestionReuseVerdict = "reusable" | "company_specific" | "undecided";

/** Why the verdict is what it is. One per verdict path, for the caller's log. */
export type QuestionReuseReason =
  /** reusable: both deterministic layers scanned the question and found nothing. */
  | "no_company_signal"
  /** company_specific, layer 1: the employer's own name is in the question. */
  | "employer_name_in_question"
  /** company_specific, layer 2: a phrase that can only mean this employer. */
  | "company_specific_phrase"
  /** undecided: there is no question text for either layer to read. */
  | "no_question_text"
  /** undecided: no usable employer name, so layer 1 could not run at all. */
  | "employer_name_unknown"
  /** undecided: multi-line prose with no company signal -- layer 3's job. */
  | "free_prose_needs_a_reading";

/**
 * A DISCRIMINATED UNION, AND `reusableAcrossEmployers` IS DELIBERATELY
 * REDUNDANT WITH `verdict`.
 *
 * It is the guard rail the asymmetry demands. The careless caller does not
 * write `verdict === "reusable"`; it writes `verdict !== "company_specific"`,
 * which silently offers the checkbox on `undecided` -- the one mistake
 * this classification exists to prevent. So the obvious boolean on the
 * result is typed `true` on exactly one member and `false` on the other
 * two, which makes BOTH `if (c.reusableAcrossEmployers)` and
 * `if (!c.reusableAcrossEmployers)` correct for all three verdicts.
 *
 * The two fields cannot drift: every value of this type is built by one of
 * the three constructors below, and a test asserts the invariant
 * `reusableAcrossEmployers === (verdict === "reusable")` across every
 * verdict this module can produce.
 */
export type QuestionReuseClassification =
  | {
      readonly verdict: "reusable";
      readonly reusableAcrossEmployers: true;
      readonly reason: "no_company_signal";
      readonly matched: null;
    }
  | {
      readonly verdict: "company_specific";
      readonly reusableAcrossEmployers: false;
      readonly reason: "employer_name_in_question" | "company_specific_phrase";
      /** The needle or phrase that fired. Evidence, so a caller can explain itself. */
      readonly matched: string;
    }
  | {
      readonly verdict: "undecided";
      readonly reusableAcrossEmployers: false;
      readonly reason: "no_question_text" | "employer_name_unknown" | "free_prose_needs_a_reading";
      readonly matched: null;
    };

function reusable(): QuestionReuseClassification {
  return {
    verdict: "reusable",
    reusableAcrossEmployers: true,
    reason: "no_company_signal",
    matched: null,
  };
}

function companySpecific(
  reason: "employer_name_in_question" | "company_specific_phrase",
  matched: string,
): QuestionReuseClassification {
  return { verdict: "company_specific", reusableAcrossEmployers: false, reason, matched };
}

function undecided(
  reason: "no_question_text" | "employer_name_unknown" | "free_prose_needs_a_reading",
): QuestionReuseClassification {
  return { verdict: "undecided", reusableAcrossEmployers: false, reason, matched: null };
}

/**
 * LAYER 1's needles: the employer name as a form might actually write it.
 *
 * Returns the full normalized name with its legal form stripped, plus each
 * remaining significant token. Empty when the name normalizes to nothing,
 * which is what makes layer 1 report "could not run" rather than "clean".
 *
 * Exported for the mutation battery and for tests that need to see what
 * layer 1 is actually looking for; it is not part of the classification
 * contract.
 */
export function employerNeedles(employerName: string | null | undefined): string[] {
  if (employerName == null) return [];
  const normalized = normalizeLabel(employerName);
  if (normalized === "") return [];

  const tokens = normalized
    .split(" ")
    .map((token) => token.replace(/^[.']+|[.']+$/g, ""))
    .filter((token) => token !== "");

  const nameTokens = tokens.filter((token) => !LEGAL_FORM_TOKENS.has(token));
  // A company whose whole name IS a legal form ("Group", "Co") would strip
  // to nothing; fall back to the un-stripped tokens rather than going blind.
  const kept = nameTokens.length > 0 ? nameTokens : tokens;

  const needles = new Set<string>();
  // The full name is always a needle, however short -- this is what matches
  // a genuinely two-letter company on its own name.
  needles.add(kept.join(" "));
  for (const token of kept) {
    // A DOT INSIDE A TOKEN HIDES THE BARE NAME, which was a real bug and not
    // a known limitation. `normalizeLabel` keeps "."; the tokeniser above
    // strips it only at token EDGES. So an employer stored as "<name>.com"
    // produced the SINGLE needle "<name>.com", and "Are you a <name>
    // customer?" -- which names the employer in plain words -- came back
    // `reusable`, offering a default-checked save box on an answer about one
    // company. The pre-dot part is emitted as its own needle so the bare
    // name matches too. Only the part before the FIRST dot: a trailing TLD
    // ("com", "io") is not identity and would fire on ordinary prose, and
    // widening further buys nothing a false refusal does not already cost.
    for (const candidate of token.includes(".") ? [token, token.split(".")[0]] : [token]) {
      if (candidate === undefined) continue;
      if (candidate.length < MIN_NAME_TOKEN_LENGTH) continue;
      if (NAME_STOPWORD_TOKENS.has(candidate)) continue;
      needles.add(candidate);
    }
  }
  return [...needles];
}

/**
 * The first phrase of `phrases` that appears in `text`, or null.
 *
 * Goes through the exported `labelMatches` one phrase at a time rather than
 * re-implementing its word-boundary rule: that rule is subtle (it is what
 * stops "city" matching "ethnicity"), and a second copy of it here would be
 * a second thing to get wrong. The phrase lists are six entries and a
 * handful of name tokens, and `labelMatches` caches its regexes.
 */
function firstMatchingPhrase(text: string, phrases: readonly string[]): string | null {
  for (const phrase of phrases) {
    if (labelMatches(text, [phrase])) return phrase;
  }
  return null;
}

/**
 * Classify one question for answer reuse across employers.
 *
 * Reads the control's `visibleLabel` and its `kind`, and nothing else --
 * and since ticket `0974a0b`'s review (`opus`, F3), that is now the
 * PARAMETER TYPE, not only a sentence in this comment. The earlier
 * signature took the whole `InventoryControl` and this comment used to
 * justify that by saying "so a future layer which DOES need the options
 * already has them, without widening a call chain to get them" -- a
 * speculative allowance for layer 3 that was never exercised (layer 3 is
 * still its own, undispatched ticket) and that let `0974a0b`'s first real
 * caller silently hand this function a `required: false` it invented out
 * of nothing, because the type said it had to supply one. Mutation
 * against that caller found exactly that: flipping the synthetic
 * `required` flag from `false` to `true` survived every test in the
 * suite, because nothing here ever reads it. Narrowing the parameter to
 * `Pick<InventoryControl, "visibleLabel" | "kind">` makes that a compile
 * error instead of a silent lie -- a caller with only those two fields
 * (exactly what a persisted `applybot_job_questions` row can honestly
 * supply) needs no third field it does not have, and a future layer-3
 * caller that genuinely needs `options` widens ITS OWN call, which is
 * where that widening belongs.
 *
 * - NOT `accessibleName`: this whole directory matches the rendered text
 *   the human reads and uses the accessible name only as a cross-check
 *   (design §3.1 rule 1), and a reuse decision has no business being the
 *   first place that changes.
 * - NOT `options`, though a full `InventoryControl` carries them. An
 *   option's text is ANSWER text, not question text: "I heard about this
 *   role from a friend" is an answer to a perfectly reusable question,
 *   and scanning it would hand layer 2 the user's own words to classify.
 *
 * `employerName` is the company on the application this question came
 * from. It is `string | null` because the row's own `company` can be null
 * (a failed email-import reading lands `no_company`), and a null here is
 * an honest `undecided`, never a silent pass.
 */
export function classifyQuestionReuse(
  control: Pick<InventoryControl, "visibleLabel" | "kind">,
  employerName: string | null,
): QuestionReuseClassification {
  const questionText = control.visibleLabel;
  if (normalizeLabel(questionText) === "") return undecided("no_question_text");

  // Layer 1. First because its evidence is the strongest: the employer
  // named itself in its own question, so no vocabulary is being trusted.
  const needles = employerNeedles(employerName);
  const employerHit = needles.length > 0 ? firstMatchingPhrase(questionText, needles) : null;
  if (employerHit !== null) return companySpecific("employer_name_in_question", employerHit);

  // Layer 2. Runs whether or not layer 1 could, because it does not depend
  // on knowing the employer -- that is the entire point of it.
  const phraseHit = firstMatchingPhrase(questionText, COMPANY_SPECIFIC_ANSWER_PHRASES);
  if (phraseHit !== null) return companySpecific("company_specific_phrase", phraseHit);

  // Nothing fired. Before calling the question reusable, account for the
  // two ways "nothing fired" means "nothing could".
  if (needles.length === 0) return undecided("employer_name_unknown");
  if (FREE_PROSE_CONTROL_KINDS.has(control.kind)) return undecided("free_prose_needs_a_reading");

  // Both layers read the question and found no company signal, and the
  // answer is a short, structured one. This is the only path that offers
  // the checkbox.
  //
  // THE KNOWN FALSE POSITIVE, AND IT IS THE CHEAP ONE, SO IT IS NOT
  // ENGINEERED AROUND. Layer 1 matches whole words, which already rules
  // out the naive-substring failure ("Box" inside "boxes", "Us" inside
  // "industry"). What survives is a whole-word collision: an employer
  // genuinely named "Box" matches "Please check this box", and one named
  // "Java" matches "Would you be able to interview in Java?". Both land on
  // `company_specific`, the user loses the checkbox on a durable answer,
  // and types it again next time. One click. The reverse mistake -- a
  // tolerant match the other way -- cannot be undone by a click.
  //
  // AND THE KNOWN LIMITATION THAT IS NOT CHEAP, RECORDED SO IT IS NOT
  // RE-DISCOVERED AS A BUG. Layer 1 matches the stored name's own tokens, so
  // an employer the form writes under a PUNCTUATION ALIAS is not matched:
  // "P&G" against a stored "Procter & Gamble", or "Macys" against a stored
  // "Macy's". Those land here, as `reusable`, which is the expensive
  // direction -- but closing them needs alias data this project does not
  // have, and guessing at them from punctuation alone would make the matcher
  // clever in exactly the way the rest of this file refuses to be. A dot
  // INSIDE a token ("<name>.com" against a bare "<name>") was the same shape
  // and is NOT in this bucket: it is fixed in `employerNeedles`, because it
  // needed no outside knowledge at all.
  //
  // AND THE SECOND NOT-CHEAP LIMITATION, WHICH NO PHRASE WILL EVER CLOSE --
  // THE QUESTION THAT REFERS TO THIS EMPLOYER WITHOUT REFERRING TO ANYTHING.
  // Measured `reusable` / `no_company_signal`: "Who referred you?",
  // "Referral name", "Are you an existing customer?", "Which location are
  // you applying for?". There is no employer name for layer 1 and no
  // pronoun for layer 2 -- "you" is the only pronoun in most of them, and it
  // points at the candidate. The answer is nonetheless about exactly one
  // employer, and a REFERRER'S NAME carried to the next employer is a real
  // leak, not one extra click. Nothing deterministic closes this: the signal
  // is in what the answer MEANS, not in any word of the question, which is
  // the definition of layer 3's job.
  //
  // SO THE TWO DETERMINISTIC LAYERS ARE NOT COMPLETE AND ARE NOT APPROACHING
  // COMPLETE. Adding phrases (this ticket did it twice) closes the family
  // that names the employer by pronoun; it does nothing at all for the
  // family that names it by nothing. Read a `reusable` from this function as
  // "neither label layer found a company signal", never as "this answer is
  // safe to reuse" -- the second is layer 3's sentence to say.
  return reusable();
}
