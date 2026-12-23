import type { ApplicationStatus } from "@friendly-job-finder/shared";
import type { ApplicationWithCurrentStatus } from "../../db/queries.js";
import type { Application } from "../../db/types.js";
import { companyKey, sameApplication } from "../../validation/applicationMatchKey.js";
import type { EmailCategory } from "../classifier.js";
import { statusForStoredCategory } from "./status-category.js";
import type { EmailImportMessage } from "./store.js";

/**
 * EMAIL STATUS UPDATES (ticket 904e7bc) -- the half of the email scan that
 * changes an application the tracker ALREADY HAS, as opposed to creating one
 * it does not.
 *
 * Everything in this file is a pure decision. It reads a classified message
 * and a snapshot of the user's applications and says what should happen;
 * nothing here writes. The writes live in ./store.ts
 * (applyEmailImportStatusUpdate) and are called from ./scan.ts and
 * ./routes.ts, which is what keeps "decide" testable without a database and
 * keeps "apply" inside one transaction.
 *
 * ==========================================================================
 * THE THREE DECISIONS THIS TICKET HAD TO MAKE, AND WHAT THEY ARE
 * ==========================================================================
 *
 * ------------------------------------------------------------------
 * 1. WHICH EMAILS CARRY A STATUS AT ALL -- only rejections widen
 * ------------------------------------------------------------------
 *
 * Nicole's ownership rule (2026-12-22) is "the email's target decides what
 * happens to it: about an application we do NOT have, create it; about one we
 * DO have, update it." The question that rule leaves open is what "we have
 * it" means, and the answer is NOT the same for every category -- because the
 * classifier's categories are not equally informative about STATUS.
 *
 *  - `application_rejection` states a status outright, and it is the one the
 *    classifier has been reliable on (Nicole: "the classifier reading 'this
 *    is a rejection' is reliable"; "I keep getting some more rejections").
 *  - `application_confirmation` deliberately FOLDS an interview invitation,
 *    an assessment request and a bare receipt into one bucket (see
 *    EMAIL_CATEGORIES' own comment: "telling a receipt from an interview
 *    invite is status classification's job (904e7bc), and that ticket matches
 *    against applications that already exist"). It therefore implies only
 *    "applied", which is the floor the application already sits at or above.
 *  - `agency_submission` says the same thing from a recruiter's side.
 *
 * So: a rejection may reach for the WIDER, company-level candidate set
 * described below. A confirmation or an agency submission may only act on an
 * EXACT (company, role) match -- the create direction's own rule, unchanged.
 *
 * THAT ASYMMETRY IS NOT TIDINESS, IT PROTECTS ticket a4a782c's GUARANTEE.
 * An untitled confirmation at an employer the user already has a row for
 * must still CREATE a row, because two untitled emails from one employer are
 * two applications until proven otherwise ("a duplicate is a row she can see;
 * a merge is an application that never existed"). If confirmations took the
 * company-level path, such an email would be reclassified as a status email,
 * find the transition illegal (the row is already `applied`), change nothing,
 * and the application she actually made would never appear. A silent merge,
 * wearing this ticket's clothes.
 *
 * ------------------------------------------------------------------
 * 2. WHICH APPLICATION AN EMAIL IS ABOUT -- the MUTATE direction
 * ------------------------------------------------------------------
 *
 * This is not a second matching rule. applicationMatchKey.ts's own header
 * already distinguishes the two directions its rule is applied in, and this
 * ticket is squarely the first of them:
 *
 *   "SEARCH FINDS A POSTING FOR AN ALREADY-IMPORTED APPLICATION. We are
 *    about to MUTATE one specific existing row, so we must know WHICH.
 *    Exactly one matching candidate => upgrade it in place. Two or more =>
 *    ambiguous, upgrade nothing."
 *
 * Which is, word for word, Nicole's auto-versus-ask rule: apply
 * automatically when exactly one application matches, ask when zero or more
 * than one. The rule was already in this codebase; this ticket is its third
 * call site, not a rewrite.
 *
 * What is new is the CANDIDATE SET. The create direction asks "does an
 * identical (company, role) exist" and an unknown role answers "no" by
 * construction (sameApplication refuses two nulls). The mutate direction
 * cannot stop there: a rejection naming no title, at an employer the user has
 * eleven rows for, is not "about nothing" -- it is about one of those eleven,
 * and which one is precisely what the system does not know. Reading that as
 * zero matches would create a twelfth row, which is exactly the bug Nicole
 * reported on her live data (a Dropbox rejection created a new `rejected` row
 * while the Dropbox row she already had stayed `applied`).
 *
 * So the candidate set for a rejection is matched in two steps:
 *
 *   1. EXACT: every application satisfying sameApplication() -- the create
 *      direction's own rule, unchanged. If any match, those are the
 *      candidates and the widening below never runs.
 *   2. WIDENED: otherwise, every application at the same companyKey() WHOSE
 *      ROLE IS UNKNOWN, OR ALL OF THEM IF THE EMAIL'S ROLE IS UNKNOWN.
 *
 * Both steps use `companyKey` and `sameApplication` from
 * applicationMatchKey.ts. There is no new normalisation, no edit distance, no
 * threshold -- the fuzziness is still entirely inside those two functions and
 * past them the comparison is still `===`.
 *
 * NICOLE'S MEASUREMENT IS THE EVIDENCE FOR WIDENING AT ALL, and it is worth
 * spelling out because it is easy to read her numbers as being about
 * something else. She measured "152 applications, 72 companies holding
 * exactly one, 22 holding several (covering 80), 42 rows with no title. So
 * roughly half of matches are unambiguous today, and that share GROWS as
 * title extraction reduces the untitled rows." Both halves of that only parse
 * if untitled rows are in the candidate set: 72/152 is "roughly half", and an
 * untitled row can only make a match AMBIGUOUS (rather than absent) if it is a
 * candidate. Under exact matching alone every untitled row would be invisible,
 * and giving it a title would move it from absent to present, not from
 * ambiguous to resolved.
 *
 * ------------------------------------------------------------------
 * WIDEN ONLY ACROSS AN UNKNOWN ROLE. TWO KNOWN, DIFFERING ROLES ARE
 * NEVER THE SAME APPLICATION.
 * ------------------------------------------------------------------
 *
 * Step 2's role condition is the whole of why widening is safe, and it was
 * ADDED BY THIS TICKET'S ADVERSARIAL REVIEW after the first version of this
 * file widened across every row at the employer. That version marked the
 * wrong application rejected, permanently, in cases taken straight from
 * ed55128's own measured data:
 *
 *  - Counterpart Health "Senior Software Engineer, Agentic AI" at `applied`,
 *    and a rejection naming "Senior Software Engineer" -- her other real
 *    application there, never imported. The unrestricted rule found exactly
 *    one candidate, applied to it, consumed the message, and the application
 *    the mail was actually about was never created. That is a MERGE by a rule
 *    looser than `startsWith`, and ed55128's header forbids exactly it:
 *    "'Backend Engineer' and 'Software Engineer, Backend' are TWO
 *    applications."
 *  - An Affirm row at `backlog` that a live search created and she never
 *    applied to, and an Affirm rejection for a different role. Same outcome.
 *    Nothing in the unrestricted rule asked whether the candidate had ever
 *    been applied to.
 *
 * With the condition, both fall to "not a status email" and take the CREATE
 * path: a visible duplicate row instead of a silently wrong status, which is
 * the direction applicationMatchKey.ts's header says this rule must always
 * err in. What survives is the case the widening exists for, and the only one
 * where there is no contradicting evidence: an unknown role on at least one
 * side.
 *
 * ------------------------------------------------------------------
 * AND THE ERROR WOULD BE PERMANENT, WHICH IS WHY THE BAR IS HERE
 * ------------------------------------------------------------------
 *
 * This file used to say a wrong rejection was "visible on her dashboard, where
 * she can see it and change it." THE SECOND HALF WAS FALSE, and it was
 * load-bearing for the design. The only hand-set status path in this codebase
 * is mark-not-interested (ticket f1c6cc0), which is reachable only from
 * `backlog` or `needs_action`; and this file's own transition rule forbids
 * email from moving a row out of a terminal status. So a wrongly-applied
 * `rejected` cannot be undone by her, and cannot be corrected by any later
 * email either. It can only be deleted and re-created from scratch.
 *
 * An unrecoverable error does not get to be weighed against friction. That is
 * why the role condition above is a hard exclusion rather than a confidence
 * adjustment, and why the remaining widened case (an unknown role) is the only
 * one admitted: there, no evidence CONTRADICTS the match, which is a different
 * thing from evidence supporting it, and the one-versus-several count then
 * decides whether to act or ask.
 *
 * STILL ERRS TOWARD ACTING IN ONE PLACE, stated so it is not discovered as a
 * bug: an email naming no title at an employer where she has exactly one
 * application auto-applies to it, even if the rejection was really for an
 * application she never tracked. That is Nicole's rule applied literally
 * (exactly one match => apply) and is the case her 72-companies measurement is
 * about. The evidence is as good as it gets without a title on either side,
 * and refusing it would return this feature to its starting condition --
 * statuses that never move.
 *
 * ------------------------------------------------------------------
 * 3. WHICH TRANSITIONS ARE LEGAL -- forward, or out, never back
 * ------------------------------------------------------------------
 *
 * See isLegalEmailStatusTransition below, which states the rule and the case
 * behind every clause of it. The short version: email may move an application
 * FORWARD along the funnel, or into a terminal outcome, and may never move one
 * BACKWARD or out of a terminal status.
 */

/**
 * THE CATEGORIES THAT MAY REACH THE COMPANY-LEVEL CANDIDATE SET.
 *
 * Exactly one, and section 1 of this file's header is why. A constant rather
 * than an inline comparison so the policy is one grep away and so adding a
 * category to it is a deliberate edit with this file's reasoning attached --
 * the same posture, and for the same reason, as APPLICATION_CATEGORIES in
 * ../classifier.ts.
 */
export const COMPANY_LEVEL_STATUS_CATEGORIES: readonly EmailCategory[] = ["application_rejection"];

/**
 * HOW FAR ALONG THE FUNNEL EACH NON-TERMINAL STATUS SITS (ticket 49da638's
 * eight-stage funnel, ranked).
 *
 * The three statuses NOT in this map -- `rejected`, `closed`,
 * `not_interested` -- are TERMINAL and deliberately unranked: they are not
 * further along the same line, they are the line ending. Giving them ranks
 * would invite `rejected < closed` comparisons that mean nothing.
 */
const FUNNEL_RANK: Readonly<Partial<Record<ApplicationStatus, number>>> = {
  backlog: 0,
  needs_action: 1,
  applied: 2,
  heard_back: 3,
  interviewing: 4,
  offer: 5,
};

/** True for the three statuses an application does not come back from. */
export function isTerminalApplicationStatus(status: ApplicationStatus): boolean {
  return FUNNEL_RANK[status] === undefined;
}

/**
 * THE EMAIL STATUS TRANSITION RULE, as a predicate (ticket 904e7bc,
 * question 3 of the refined scope).
 *
 * A status change read out of email is allowed if and only if:
 *
 *   a. the application is not already in a TERMINAL status, AND
 *   b. the new status is terminal, OR it is strictly FURTHER ALONG the
 *      funnel than the current one.
 *
 * -----------------------------------------------------------------------
 * WHY: EMAIL IS A LAGGING, UNORDERED NARRATOR
 * -----------------------------------------------------------------------
 *
 * The scan reads a 90-day window in whatever order Gmail hands it back, mail
 * arrives out of order, and the classifier cannot tell a receipt from an
 * interview invite (EMAIL_CATEGORIES' own note). So an email is evidence that
 * something at least this far along happened -- never evidence that nothing
 * further has. Every rule below follows from that one sentence:
 *
 *  - `applied -> rejected`: ALLOWED. The obvious case, and the one Nicole is
 *    actually receiving.
 *  - `rejected -> applied`: REFUSED by clause (a). The ticket names this
 *    directly: "an interview invite arriving after a rejection is more likely
 *    a different application than a reversal." It is also the shape a
 *    MISMATCH takes -- if the company-level rule attached the wrong row, the
 *    damage is capped at one wrong terminal status instead of an application
 *    ping-ponging between states on every press of the button.
 *  - `interviewing -> applied`: REFUSED by clause (b). A confirmation receipt
 *    the scan reaches late must not undo an interview she has already had.
 *    This is the clause that earns its keep in practice: it is why a
 *    confirmation email is almost always a no-op, and why that no-op is
 *    correct rather than a missed update.
 *  - `applied -> applied`: REFUSED by clause (b) -- not an error, just
 *    nothing to do. Refusing it rather than writing an identical event is
 *    what keeps the status timeline free of a duplicate row per scan.
 *  - `not_interested -> rejected`: REFUSED by clause (a), and this one is
 *    about authority rather than ordering. `not_interested` is a decision the
 *    USER made by hand (ticket f1c6cc0); email is not entitled to overwrite
 *    it, even with a status that happens to agree.
 *  - `closed -> anything`: REFUSED by clause (a).
 *  - `backlog -> applied`: ALLOWED, and the one forward move a confirmation
 *    can make. A search-created row sits at `backlog`; she applies outside
 *    the app and the ATS receipt arrives. Reachable only through an EXACT
 *    (company, role) match -- see section 1 of this file's header.
 *
 * ONE KNOWN, ACCEPTED COST (recorded by this ticket's adversarial review as a
 * note rather than a blocker): `offer -> rejected` is allowed, so an ATS mass
 * "position filled" mail arriving after she has DECLINED an offer would
 * overwrite `offer` with `rejected`. It is allowed because the far more common
 * reading of a rejection after an offer is a withdrawn offer, which is true and
 * worth recording; the declined-offer case is rare, and the alternative --
 * treating `offer` as terminal -- would also block the genuine withdrawal. If
 * it ever bites, the fix is a `declined` status rather than a looser rule here,
 * since what the funnel actually lacks is a way to say she said no.
 *
 * A null `currentStatus` (an application with no status_events row at all,
 * which no creator in this codebase can produce) is treated as BELOW the
 * funnel: any change is forward from nothing. Stated rather than asserted,
 * because "cannot happen" is not a reason to leave the behaviour undefined.
 */
export function isLegalEmailStatusTransition(
  currentStatus: ApplicationStatus | null,
  nextStatus: ApplicationStatus,
): boolean {
  if (currentStatus !== null && isTerminalApplicationStatus(currentStatus)) return false;
  if (isTerminalApplicationStatus(nextStatus)) return true;
  if (currentStatus === null) return true;
  const current = FUNNEL_RANK[currentStatus];
  const next = FUNNEL_RANK[nextStatus];
  // Both are non-terminal here, so both ranks exist; `?? -1` keeps this total
  // rather than asserting, and ranks an unknown status below everything.
  return (next ?? -1) > (current ?? -1);
}

/**
 * THE CANDIDATE APPLICATIONS one classified message could be about.
 *
 * Pure, and the whole of decision 2 above. `applications` is the user's own
 * set (listApplicationsWithCurrentStatus) -- ownership is established by the
 * caller's query, never re-checked here, exactly as
 * findApplicationMatchesForEmailImport establishes it in its WHERE clause.
 *
 * Returns [] for a message with no company: there is nothing to match on, and
 * the create direction already refuses such a message for the same reason.
 */
export function statusCandidatesFor(
  message: Pick<EmailImportMessage, "company" | "role" | "category">,
  applications: readonly ApplicationWithCurrentStatus[],
): StatusCandidates {
  if (message.company === null) return { via: "exact", candidates: [] };

  const exact = applications.filter((candidate) =>
    sameApplication(
      message.company as string,
      message.role,
      candidate.application.company,
      candidate.application.role,
    ),
  );
  if (exact.length > 0) return { via: "exact", candidates: exact };

  // Only a rejection widens past exact equality -- section 1 of the header.
  if (!COMPANY_LEVEL_STATUS_CATEGORIES.includes(message.category as EmailCategory)) {
    return { via: "exact", candidates: [] };
  }

  const wanted = companyKey(message.company);
  const candidates = applications.filter(
    (candidate) =>
      companyKey(candidate.application.company) === wanted &&
      // THE RESTRICTION THE REVIEW ADDED, and the whole of why the widened set
      // is safe. See "WIDEN ONLY ACROSS AN UNKNOWN ROLE" in this file's header.
      (candidate.application.role === null || message.role === null),
  );
  return { via: "widened", candidates };
}

/** One application this scan's mail actually moved. */
export interface EmailStatusUpdate {
  /** The email_import_messages row that moved it. */
  messageId: string;
  /** NULL when the application has since been deleted (ticket 945e806's
   * posture: the record that this email acted survives the row it acted on).
   * The company/role below then come from the EMAIL rather than from the
   * application, which is the only naming left. */
  applicationId: string | null;
  company: string;
  role: string | null;
  status: ApplicationStatus;
}

/** One candidate inside a choice the user has to make. */
export interface EmailStatusChoiceCandidate {
  applicationId: string;
  company: string;
  /** NULL for an application with no known job title (ticket a4a782c) --
   * rendered as an explicit unknown, never as a blank. */
  role: string | null;
  currentStatus: ApplicationStatus | null;
}

/**
 * ONE STATUS EMAIL THAT MATCHED MORE THAN ONE APPLICATION -- a choice, and
 * NOTHING has happened to any of them.
 *
 * Carries no subject, no body and no model-authored evidence sentence, for
 * exactly the reasons EmailImportCandidate carries none.
 */
export interface EmailStatusChoice {
  /** The email_import_messages row id -- what the pick endpoint takes. */
  messageId: string;
  /** The employer the email named. */
  company: string;
  role: string | null;
  /** The From header verbatim, so the row names its sender to a human. */
  sender: string;
  /** ISO 8601. */
  receivedAt: string;
  /** What picking one of the candidates would set it to. */
  status: ApplicationStatus;
  candidates: EmailStatusChoiceCandidate[];
}

/** What a message's status decision came to. */
/**
 * WHICH OF THE TWO MATCHING STEPS PRODUCED A CANDIDATE SET.
 *
 * Carried out of the matcher rather than inferred, because one caller has to
 * behave DIFFERENTLY for the two (see `no_legal_change` below), and inferring
 * it at the call site would mean a second, divergent copy of the rule that
 * decided it.
 *
 *  - "exact": `sameApplication` named these rows, or named none. A claim about
 *    THIS application.
 *  - "widened": only the company matched, with an unknown role on at least one
 *    side. A claim about this EMPLOYER, and a weaker one.
 */
export type StatusMatchPath = "exact" | "widened";

export interface StatusCandidates {
  via: StatusMatchPath;
  candidates: ApplicationWithCurrentStatus[];
}

export type EmailStatusDecision =
  /** Exactly one candidate and a legal transition: apply it, with no asking. */
  | { kind: "apply"; applicationId: string; status: ApplicationStatus }
  /** More than one candidate: ask. Nothing changes until she picks. */
  | { kind: "choose"; candidates: ApplicationWithCurrentStatus[]; status: ApplicationStatus }
  /**
   * Exactly one candidate, but the change the email implies is not a legal
   * move from where that application already is. Nothing changes.
   *
   * `via` IS LOAD-BEARING HERE AND NOWHERE ELSE (review fix, case 3). On the
   * EXACT path this consumes the message and is counted: the email names this
   * application, the application cannot move, and there is nothing else to do
   * with it. On the WIDENED path it must NOT consume it -- all that was
   * established is that the employer matches, so "this employer's one row
   * cannot move" is no reason to throw away an email that may be about a
   * different application entirely. The caller falls through to the create
   * branch instead.
   *
   * Before this distinction existed, an untitled Affirm rejection arriving
   * when her only Affirm row was already `rejected` became a tally in
   * `statusUnchangedCount` -- a number the web renders nowhere -- where before
   * this ticket it produced an approvable untitled rejected candidate. That is
   * the same silent loss this file's section 1 refuses for confirmations,
   * reached through the category that does widen.
   */
  | {
      kind: "no_legal_change";
      via: StatusMatchPath;
      applicationId: string;
      currentStatus: ApplicationStatus | null;
    }
  /**
   * No candidate at all: this email is not about an application the tracker
   * has, so the CREATE half owns it. The one outcome that is not a status
   * outcome -- it is how "no email is ever eligible for both" is expressed.
   */
  | { kind: "not_a_status_email" };

/**
 * THE WHOLE STATUS DECISION FOR ONE MESSAGE, in one place.
 *
 * Callers must already have excluded messages that are not eligible -- see
 * `isStatusEligibleMessage`. Keeping the eligibility filter separate from the
 * decision is what lets ./scan.ts apply and ./routes.ts validate a pick using
 * the identical rule without either one re-deriving the other's half.
 */
export function decideEmailStatus(
  message: Pick<EmailImportMessage, "company" | "role" | "category">,
  applications: readonly ApplicationWithCurrentStatus[],
): EmailStatusDecision {
  const { via, candidates } = statusCandidatesFor(message, applications);
  if (candidates.length === 0) return { kind: "not_a_status_email" };

  const status = statusForStoredCategory(message.category);
  if (candidates.length > 1) return { kind: "choose", candidates, status };

  const only = candidates[0];
  if (!isLegalEmailStatusTransition(only.currentStatus, status)) {
    return {
      kind: "no_legal_change",
      via,
      applicationId: only.application.id,
      currentStatus: only.currentStatus,
    };
  }
  return { kind: "apply", applicationId: only.application.id, status };
}

/**
 * WHETHER A STORED MESSAGE IS EVEN A CANDIDATE FOR THE STATUS PATH.
 *
 * Four conditions, each closing a door this feature must keep shut:
 *
 *  - `verdict === "application"`: an `uncertain` row is counted, never acted
 *    on (c7015f7's posture, unchanged).
 *  - `company !== null`: nothing to match on.
 *  - `applicationId === null && applicationDeletedAt === null`: this message
 *    already CREATED an application, or created one the user then deleted.
 *    Either way it has had its say -- the ownership rule, from the other
 *    side.
 *  - `statusAppliedAt === null`: it has already moved a status. Idempotence,
 *    and the reason the scan's reported result does not decay to "no changes"
 *    while the scan is still running (migration 1798500000000's header).
 */
export function isStatusEligibleMessage(message: EmailImportMessage): boolean {
  return (
    message.verdict === "application" &&
    message.company !== null &&
    message.applicationId === null &&
    message.applicationDeletedAt === null &&
    message.statusAppliedAt === null
  );
}

/**
 * HOW MANY UPDATED APPLICATIONS GET NAMED BEFORE THE LINE SWITCHES TO
 * COUNTING THEM (Nicole's dogfood feedback item 7, 060931e).
 *
 * Her words: "lets be specific about which job application is updated when we
 * checked for status updates instead of just saying we updated 1 application.
 * Idk what to do if many are updated, that might make a mess." So: name them
 * when few, count them when many. This is the line, and it is THREE.
 *
 * Why three, deliberately:
 *
 *  - The result line is ONE LINE, and it is modelled on the search's own
 *    ("Manual search - Dec 16, 2:16 PM - Found 16 new"). Three named
 *    applications at a typical "Company -- Senior Product Designer" length is
 *    about ninety characters of names; four wraps on a narrow viewport, and a
 *    wrapping status line is precisely the "mess" she is describing.
 *  - Three is also the shape of the STEADY STATE this feature lives in. A
 *    weekly press finds the rejections of one week; Nicole's own history is 27
 *    rejections across a year of applying. The first catch-up scan of a 90-day
 *    window is the case that produces a dozen, and that is the case the count
 *    is for.
 *  - It is not one. Naming exactly one is the specific complaint ("instead of
 *    just saying we updated 1 application"), so a threshold of one would
 *    answer her feedback for the single case and nothing else; two updates is
 *    still obviously nameable, and so is three.
 *
 * Lives here, next to the rule it describes, rather than in apps/web: the
 * boundary is a product decision about honesty, and the API's own tests pin
 * it. The web client reads `statusUpdates.length` against this same number
 * (mirrored in packages/shared) rather than inventing a second one.
 */
export const NAME_UPDATED_APPLICATIONS_UP_TO = 3;

/** Shapes one applied update for the wire. Prefers the APPLICATION's own
 * company and role -- that is the row the user sees on her dashboard, and
 * the email's reading of the employer's name may differ from it ("Stripe,
 * Inc." versus "Stripe") -- and falls back to the email's when the
 * application has since been deleted. */
export function statusUpdateForWire(
  message: EmailImportMessage,
  application: Application | null,
): EmailStatusUpdate {
  return {
    messageId: message.id,
    applicationId: application?.id ?? null,
    company: application?.company ?? (message.company as string),
    role: application === null ? message.role : application.role,
    status: statusForStoredCategory(message.category),
  };
}
