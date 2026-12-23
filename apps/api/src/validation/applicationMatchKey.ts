// One import only, of a module whose own header requires it to have zero
// (./jobTitleKey.js) -- so this file is still safe for src/db/queries.ts to
// pull in without the import cycle back through the db layer that
// constants.ts's header documents. See jobTitleKey.ts for that probe.
import { jobTitleKey } from "./jobTitleKey.js";

/**
 * THE DEDUPLICATION RULE FOR APPLICATIONS (ticket ed55128, epic c7015f7
 * section 2).
 *
 * -----------------------------------------------------------------------
 * THE QUESTION THIS ANSWERS
 * -----------------------------------------------------------------------
 *
 * "Stripe -- Backend Engineer" is found in the user's email and imported.
 * A live search later finds that same posting. Is that one application or
 * two? And the same question in the other order: a search found it first,
 * and now an email about it turns up.
 *
 * The two sides cannot be compared on the obvious key. A searched
 * application carries a job_url (and the unique index
 * applications_user_id_job_url_idx already dedupes search against search on
 * exactly that). An email-discovered one has NO url -- it has a sender
 * domain and a subject line. So the only thing both sides have is the
 * company and the title, which is fuzzy text written by two different
 * writers: a job board's company field on one side, a classifier's reading
 * of an email on the other.
 *
 * -----------------------------------------------------------------------
 * THE RULE, STATED AS A RULE
 * -----------------------------------------------------------------------
 *
 * Two applications are THE SAME APPLICATION if and only if all three hold:
 *
 *   1. same user_id, AND
 *   2. companyKey(company) is EXACTLY EQUAL, AND
 *   3. roleKey(role) is EXACTLY EQUAL.
 *
 * Equality of the two normalised strings. Nothing else -- no edit distance,
 * no token-overlap threshold, no "close enough" score, no model call. The
 * fuzziness lives entirely in the two normalisers below, each of whose folds
 * is enumerated and tested; past that the comparison is `===`. That is the
 * boundary, and it is a boundary precisely because a threshold would make
 * every future argument about dedup an argument about a number nobody can
 * justify.
 *
 * Deliberate consequences, so they are not discovered as bugs:
 *
 *  - "Backend Engineer" and "Software Engineer, Backend" are TWO
 *    applications. Same job in all likelihood; the rule does not know that
 *    and does not guess.
 *  - "Engineer (Senior)" and "Engineer (Junior)" are TWO applications,
 *    which is the reason parenthetical and comma-separated qualifiers are
 *    kept as words rather than stripped (see roleKey).
 *  - "Stripe" and "Stripe, Inc." are ONE company (see companyKey).
 *
 * -----------------------------------------------------------------------
 * WHICH WAY THE RULE ERRS, AND WHY
 * -----------------------------------------------------------------------
 *
 * Toward DUPLICATES, never toward MERGES. A match has to be earned; a
 * near-match is a miss.
 *
 * The asymmetry is not about which outcome is more annoying -- duplicates
 * are the exact thing Nicole is escaping between Claude Duet and this app,
 * so they are not cheap. It is about which outcome is VISIBLE. A wrong
 * duplicate is two rows on her dashboard: she can see it and delete one. A
 * wrong merge silently loses a real application -- in the search direction
 * a distinct opening is absorbed into an unrelated row and its URL is
 * attached to the wrong job; in the import direction an application she
 * genuinely sent is never created at all. Neither leaves a trace that
 * anything happened.
 *
 * This is also the discipline the tracker import already follows
 * (scripts/import-tracker.ts, ticket 36e2c49's second review round): an
 * entry whose (company, role) matches more than one existing application is
 * reported as ambiguous and skipped, never merged into a guess. The same
 * instinct, applied to the same table.
 *
 * -----------------------------------------------------------------------
 * WHERE THE RULE IS APPLIED, AND IN WHICH DIRECTION
 * -----------------------------------------------------------------------
 *
 * Both call sites live in src/db/queries.ts and are documented there; they
 * are asymmetric on purpose, because the two directions are different
 * operations:
 *
 *  - SEARCH FINDS A POSTING FOR AN ALREADY-IMPORTED APPLICATION
 *    (createApplicationFromSearch). We are about to MUTATE one specific
 *    existing row, so we must know WHICH. Exactly one matching candidate =>
 *    upgrade it in place. Two or more => ambiguous, upgrade nothing, insert
 *    a new row as before (the non-destructive fallback).
 *
 *  - AN EMAIL TURNS UP FOR AN APPLICATION THAT ALREADY EXISTS
 *    (findApplicationMatchesForEmailImport). We are about to CREATE, and
 *    there is no row to pick wrongly. One OR MORE matches => already
 *    tracked, create nothing. Zero => create.
 *
 * -----------------------------------------------------------------------
 * REPEAT RUNS ARE THE NORMAL CASE, NOT A BACKFILL
 * -----------------------------------------------------------------------
 *
 * Nicole's decision of 2026-12-20: the import entry point is PERMANENT, not
 * consumed after a first successful run, because recruiters contact her
 * indefinitely and applications keep originating outside the app. So this
 * rule runs on EVERY scan and every search run, not once. It is therefore
 * written to be idempotent and to make "nothing new" cheap and ordinary:
 * both call sites are pure lookups plus a conditional write, no state is
 * carried between runs, and a scan that finds nothing new performs no
 * writes at all and is indistinguishable from one that was never run.
 *
 * -----------------------------------------------------------------------
 * WHY THE KEYS ARE COMPUTED IN TYPESCRIPT AND NOT IN SQL
 * -----------------------------------------------------------------------
 *
 * Same reason seen_job_titles stores a precomputed title_key
 * (1797500000000's header): the fold needs Unicode normalisation and
 * accent stripping that Postgres cannot do without the `unaccent`
 * extension, which this app does not deploy. And unlike that table, nothing
 * here stores the key -- the callers SELECT a narrow candidate set by
 * user_id (plus, on the search side, `job_url IS NULL AND origin =
 * 'email'`) and compare in process.
 *
 * No SQL prefilter narrower than user_id is possible, and that is a
 * property of the rule rather than laziness: `lower(btrim(company))`
 * equality is NOT implied by companyKey equality ("Stripe, Inc." and
 * "Stripe" differ under it), so any such prefilter would silently drop real
 * matches. If the candidate scan ever becomes hot, the fix is a stored
 * `match_key` column maintained on write -- exactly seen_job_titles' shape
 * -- not a cleverer WHERE clause. Deliberately deferred: a user has tens to
 * low hundreds of applications, and a stored key is a second copy that has
 * to be kept in step with every writer.
 */

/**
 * The separator inside a composed match key. U+001F (unit separator), not
 * NUL: NUL is the one character Postgres `text` cannot hold, so a NUL-joined
 * key could never be stored if a later ticket does add the `match_key`
 * column discussed above. Nothing in a company name or job title contains
 * either.
 */
const KEY_SEPARATOR = "\u001f";

/**
 * Trailing company-form tokens stripped by companyKey.
 *
 * Every entry is a legal/registered form rather than a word that can carry
 * meaning in a name, which is what makes stripping it safe: no two distinct
 * employers differ only by whether "Inc." is written. The list is
 * deliberately NOT a general stopword list -- "Holdings", "Group", "Labs",
 * "Studios" and "Technologies" are real parts of real names and stay.
 *
 * Stripped repeatedly, because stacked forms are ordinary ("Toyota Motor Co
 * Ltd" -> "toyota motor"), and never down to nothing (a company literally
 * named "Co" keeps its key).
 */
const COMPANY_FORM_SUFFIXES: ReadonlySet<string> = new Set([
  "ab",
  "ag",
  "aps",
  "as",
  "bv",
  "co",
  "company",
  "corp",
  "corporation",
  "gmbh",
  "inc",
  "incorporated",
  "kg",
  "kk",
  "limited",
  "llc",
  "llp",
  "lp",
  "ltd",
  "mbh",
  "nv",
  "oy",
  "oyj",
  "plc",
  "pte",
  "pty",
  "sa",
  "sarl",
  "sas",
  "se",
  "spa",
  "srl",
  "ug",
]);

/**
 * The fold both keys share, applied AFTER jobTitleKey's own fold (NFKC ->
 * NFD -> Latin-base combining marks removed -> lowercase -> curly
 * apostrophes straightened -> whitespace collapsed -> trailing dots
 * trimmed).
 *
 * Three steps, each with a divergence it exists to fix:
 *
 *  1. "&" becomes " and ", so "Johnson & Johnson" and "Johnson and
 *     Johnson" agree. Done before step 3, which would otherwise turn the
 *     ampersand into a space and leave the two spellings apart.
 *  2. APOSTROPHES ARE DELETED, not spaced: "Trader Joe's" -> "trader joes",
 *     which is what "Trader Joes" folds to. A space here would produce
 *     "trader joe s" and match neither spelling.
 *  3. PERIODS ARE DELETED and every other punctuation/symbol becomes a
 *     SPACE. The split matters and is the only non-obvious line in this
 *     file: "I.B.M." has to reach "ibm" (delete) while "Hewlett-Packard"
 *     has to reach "hewlett packard" (space). One rule for both characters
 *     breaks one of the two pairs.
 *
 *     EXCEPT "+" AND "#", WHICH ARE KEPT AS LETTERS (fable review of
 *     ed55128). They are the two symbols that routinely name a different
 *     job: "C++ Developer", "C# Developer" and "C Developer" are three
 *     postings, and treating them as symbols keyed all three to
 *     "c developer" -- a silent merge, the direction this rule must never
 *     err in. Kept, "c++ developer" / "c# developer" / "c developer" are
 *     three keys. The cost is the usual one: "Engineer III+" and "Engineer
 *     III" become two applications; "+"-suffixed brand names also become
 *     duplicates; and requisition-style numbering like "Senior Engineer #2"
 *     versus "Senior Engineer 2" become two rows. All err toward visible
 *     duplicates, which this ticket explicitly permits.
 *
 * Letters in every script survive, because the strip is a punctuation
 * DENYLIST (\p{P}, \p{S}) rather than an [a-z0-9] allowlist -- an allowlist
 * would erase a CJK or Cyrillic company name down to the empty string and
 * collapse every such employer onto one key. Same hazard, and the same
 * answer, as jobTitleKey's scoped combining-mark strip.
 *
 * If the fold would leave nothing at all (a name made only of punctuation),
 * the pre-strip value is kept instead, so those stay distinct rather than
 * all colliding on "". Same guard, same reason, as jobTitleKey's.
 */
function foldPunctuation(folded: string): string {
  const stripped = folded
    .replace(/&/g, " and ")
    .replace(/['.]/g, "")
    .replace(/(?:(?![+#])[\p{P}\p{S}])+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped === "" ? folded : stripped;
}

/**
 * The matching key for a COMPANY name: foldPunctuation over jobTitleKey's
 * fold, then trailing legal-form tokens removed.
 *
 * "Stripe", "stripe", "Stripe, Inc.", "Stripe Inc" and "STRIPE INC." all
 * key to "stripe". "Stripe" and "Striped" do not, and neither do "Stripe"
 * and "Stripe Technologies" -- see this file's header on erring toward
 * duplicates.
 */
export function companyKey(company: string): string {
  const base = foldPunctuation(jobTitleKey(company));
  let tokens = base.split(" ");
  while (tokens.length > 1 && COMPANY_FORM_SUFFIXES.has(tokens[tokens.length - 1])) {
    tokens = tokens.slice(0, -1);
  }
  return tokens.join(" ");
}

/**
 * The matching key for a JOB TITLE as an application records it:
 * foldPunctuation over jobTitleKey's fold, and nothing more.
 *
 * NO legal-form stripping (meaningless on a title) and, more importantly,
 * NO removal of qualifiers. A parenthetical or comma-separated qualifier
 * becomes an ordinary word -- "Engineer (Senior)" -> "engineer senior",
 * "Engineer, Senior" -> "engineer senior" -- which fixes the real
 * divergence (boards write the same qualifier with different punctuation)
 * without the destructive one (dropping the qualifier would make
 * "Engineer (Senior)" and "Engineer (Junior)" the same job).
 *
 * This is a WIDER fold than seen_job_titles' title_key, which is
 * jobTitleKey alone. That is deliberate and the two are not interchangeable:
 * title_key compares titles the user typed or was offered, where her own
 * punctuation is hers to keep, while this compares a board's rendering of a
 * posting against a classifier's reading of an email, which have no reason
 * to agree on a hyphen.
 */
export function roleKey(role: string): string {
  return foldPunctuation(jobTitleKey(role));
}

/**
 * The composed (company, role) match key -- what the rule in this file's
 * header compares. Per user: callers always scope their candidate set to one
 * user_id, so the user is not part of the string.
 */
export function applicationMatchKey(company: string, role: string): string {
  return `${companyKey(company)}${KEY_SEPARATOR}${roleKey(role)}`;
}

/**
 * WHETHER TWO (company, role) PAIRS ARE THE SAME APPLICATION -- the rule in
 * this file's header, as a predicate, and THE ONLY COMPARISON ANY CALLER
 * SHOULD USE.
 *
 * -----------------------------------------------------------------------
 * AN UNKNOWN ROLE MATCHES NOTHING. NOT EVEN ANOTHER UNKNOWN ROLE.
 * -----------------------------------------------------------------------
 *
 * Ticket a4a782c. `applications.role` is nullable as of migration
 * 1798200000000, because the email classifier can be certain an application
 * was made and certain of the employer while naming no job title -- 42 of
 * the 53 unresolved messages on Nicole's real import, seventeen of them at
 * confidence 100. Those rows now exist, so this rule has to say what they
 * match.
 *
 * They match NOTHING. A null role is not a value that can be equal to
 * something; it is the absence of the one half of the key that distinguishes
 * two applications at the same employer. Treating two absences as equal is
 * not a conservative reading of the rule, it is the single outcome the rule
 * is written to prevent:
 *
 *   Affirm appears ELEVEN times in Nicole's real tracker export, every one
 *   a different role (ed55128's measured cases). A key that ignores the
 *   role collapses eleven applications into one. The 42 no-role messages
 *   span only 31 distinct companies, so eleven of THEM share an employer
 *   with another no-role message -- the same collapse, a company at a time,
 *   silently, on the import her tracker is being rebuilt from.
 *
 * So two no-role emails from one employer produce TWO applications. Some of
 * those pairs are genuinely the same application reported twice, and that is
 * accepted on purpose: this file's header sets out why the rule errs toward
 * duplicates and never toward merges, and nothing about a missing title
 * changes that arithmetic. A duplicate is a row she can see; a merge is an
 * application that never existed.
 *
 * ONE HONEST CAVEAT, because the header's phrase is "visible and deletable"
 * and only the first word is true today: there is no delete endpoint
 * (ticket 945e806, deferred by Nicole). An unwanted duplicate is visible,
 * and for now that is all it is. The direction of the error is still the
 * right one -- a visible row she cannot yet remove is recoverable, and an
 * application that was never created is not -- but the cost is higher than
 * the header implies until 945e806 lands.
 *
 * -----------------------------------------------------------------------
 * WHY THIS IS A PREDICATE AND NOT A NULLABLE KEY
 * -----------------------------------------------------------------------
 *
 * The obvious shape -- let applicationMatchKey take `string | null` and
 * return some distinguished key for the unknown case -- CANNOT express this
 * rule, and fails in the silent direction. Every string is equal to itself,
 * so whatever that key were, two unknown-role rows would key alike and
 * merge; and if it returned `null` instead, `null === null` is `true` in
 * JavaScript and TypeScript raises no objection at all to comparing two
 * `string | null`s with `===`. The call site would read exactly as it does
 * today and be wrong.
 *
 * So `applicationMatchKey` keeps `role: string`. That is deliberate type
 * design and not an oversight: it is what makes passing a possibly-null role
 * a COMPILE error at every call site, which is the only enforcement
 * available here. The nullability lives in this function, where the refusal
 * is written once, in one place, as the first line of the body.
 */
export function sameApplication(
  aCompany: string,
  aRole: string | null,
  bCompany: string,
  bRole: string | null,
): boolean {
  if (aRole === null || bRole === null) return false;
  return applicationMatchKey(aCompany, aRole) === applicationMatchKey(bCompany, bRole);
}
