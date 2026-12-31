import {
  type ApplicationStatus,
  type EmailImportCreatedApplicationResponse,
  type EmailImportUncertainCandidateResponse,
  type EmailStatusChoiceResponse,
  type EmailStatusUpdateResponse,
  NAME_UPDATED_APPLICATIONS_UP_TO,
} from "@friendly-job-finder/shared";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  type EmailImportFailureCode,
  type EmailImportScanResult,
  approveEmailImportCandidate,
  deleteApplication,
  getEmailImportPendingCount,
  googleSignInUrl,
  pickEmailStatusUpdate,
  resumeEmailImportScan,
  startEmailImportScan,
} from "@/lib/api";
import { roleLabel } from "@/lib/unknownRole";
import { cn } from "@/lib/utils";

/**
 * ONE BUTTON: "Update from email" (ticket 904e7bc, Nicole's decision of
 * 2026-12-22, superseding the two-button design).
 *
 * (Her approved copy, verbatim, and rendered verbatim below. She chose
 * "Update from email" over "Catch up from email" and "Sync with email".)
 *
 *   > Update from email
 *   > We'll look through your recent email for job applications you've made
 *   > and any updates on ones you're already tracking.
 *
 * "ONE BUTTON" above is about the email SCAN itself -- it replaced a
 * two-button design (one button to import, a second to check statuses) with
 * a single "Update from email" control. It is not, and was never meant as,
 * a prohibition on any other control ever sharing this row. Ticket 733aaa1
 * (epic 7cb2f02) puts the recruiter-outreach entry point immediately to this
 * button's right, in this same row, at Nicole's own request -- that is a
 * second, unrelated control riding alongside the one-button scan, not a
 * reopening of the 904e7bc decision.
 *
 * ==========================================================================
 * THE FLOW IS INVERTED (TICKET 216a3b6, EPIC 4ac17ee) -- THERE IS NO APPROVAL
 * ==========================================================================
 *
 * This component used to be the approval gate: a scan OFFERED candidates and
 * Nicole approved each one. She decided on 2026-12-23, after looking at the
 * `120b610` prototype, that she does not want that:
 *
 *   > "no, i felt great about that. i mean, it showed me. this is the way i
 *   > want to go, and im ready for the backend to match."
 *
 * So the scan now CREATES the applications it is confident about (ticket
 * 762db9a, the API half of this one -- the two land together), and this
 * screen's job changed completely:
 *
 *  - It no longer offers anything. There is no Approve button, no Reject
 *    button, no per-row decision of any kind in the create path.
 *  - `rows` on the scan response is NORMALLY EMPTY now and is deliberately
 *    not rendered as a list. It holds confident candidates that have not
 *    become applications yet, which -- because the create phase runs when the
 *    walk FINISHES -- is exactly "mid-scan, not created yet" and nothing a
 *    user can act on. Reading it as "found 0 possible applications" is the
 *    bug that held 762db9a at the gate.
 *  - What it renders instead is `createdApplications` (what the scan just
 *    wrote into her tracker) and a REPORT of everything else the scan did.
 *
 * ==========================================================================
 * THE REPORT REPLACES THE APPROVAL GATE AS HER OVERSIGHT (TICKET 633c31a)
 * ==========================================================================
 *
 * This is the half of the bargain that makes the inversion acceptable. With
 * per-row approval she saw every row before it existed; without it, the only
 * thing standing between a noisy mailbox and her tracker is being told
 * exactly what happened. Her own words, after a four-hour import she could not
 * read at all:
 *
 *   > "oh i wasnt aware that thered be no updates, so i didnt monitor the
 *   > statuses section, but i do also think we should get some report of what
 *   > happened so its obvious."
 *
 * She could not tell an import that did a lot from one that did nothing. So
 * the report names every population the server already computes, most of
 * which this component has never read: applications created, statuses changed
 * AND WHICH APPLICATIONS (she specifically did not know to watch the statuses
 * section), status emails that changed nothing, already tracked, ambiguous
 * choices still waiting on her, the uncertain population, candidates she
 * skipped in the old flow, and -- the distinction she could not make at all --
 * HOW MANY EMAILS WERE READ. "Nothing to do" and "nothing happened" look
 * identical without that last number.
 *
 * A SCAN THAT CREATES NOTHING SAYS SO IN WORDS ("No applications added."),
 * and a scan that never ran renders no report at all. Those two must not look
 * alike, and that is the whole reason the report is a block that either exists
 * or does not, rather than a row of counters that reads "0" in both cases.
 *
 * ==========================================================================
 * NICOLE'S THREE CONSTRAINTS, IN HER OWN WORDS
 * ==========================================================================
 *
 * 1. NO ANNOUNCEMENT. The prototype popped up "5 more just landed" and she
 *    called it "pretty unsettling" -- the app narrating its own activity at
 *    her. There is no banner, no toast, nothing to dismiss. The report sits
 *    in the panel she just pressed a button in, and she reads it when she
 *    looks. (The inversion also makes the prototype's phasing case moot:
 *    applications are created when the walk COMPLETES, so one press produces
 *    exactly one landing, not three waves.)
 *
 * 2. NOT APOLOGETIC. "Don't want to make the app too apologetic." The count
 *    line ENDS AT THE COUNT -- "23 applications added." -- with no hedge, no
 *    "we think", no apology for the ones it got wrong. The action line is
 *    "Remove anything you don't want tracked", NOT "remove anything we got
 *    wrong": a row can be perfectly correct and still unwanted, and her
 *    reason for removing one is not this app's business.
 *
 * 3. NO FEATURE FLAG (CLAUDE.md, ticket fb3a6bb). The old approval flow is
 *    gone, not hidden behind a switch.
 *
 * She also liked the brief per-row highlight as rows land, so it is kept --
 * see LANDED_HIGHLIGHT_MS.
 *
 * ==========================================================================
 * THE LIST BELOW REFRESHES ITSELF (TICKET f2cee54)
 * ==========================================================================
 *
 * f2cee54's root cause was that `DashboardPage.tsx` rendered
 * `<EmailToolsSection />` WITH NO PROPS AT ALL, so there was no channel by
 * which the dashboard could learn an application had been created; she had to
 * reload to see her own imports. In the inverted flow the created
 * applications ARE the output, so that stops being a papercut and becomes the
 * feature -- an import whose results never appear does nothing visible.
 *
 * `onApplicationsChanged` is therefore REQUIRED, not optional. A required prop
 * makes f2cee54's exact root cause -- rendering this component bare -- a
 * compile error rather than a silent nothing. It fires on all three paths that
 * ticket asked about, not just the first: a scan that CREATED applications, a
 * scan that CHANGED a status (automatically or by her pick), and a REMOVAL.
 *
 * ==========================================================================
 * REMOVAL IS THE CHEAP ACTION NOW, AND IT IS ONE CLICK
 * ==========================================================================
 *
 * The epic's whole risk argument is that a misclassification now writes into
 * her tracker, and that this is acceptable because removal became cheap
 * (945e806's delete, ed55128's dedupe, 7e57bb7's thread grouping,
 * `application_deleted_at`). "Cheap" has to be literally true here: ONE CLICK,
 * NO CONFIRMATION DIALOG. A confirmation dialog (the application card's own
 * Delete button had one, until ticket 99caad6 removed both the button and
 * the dialog) is right for a row she typed herself and has lived with for
 * weeks; it is wrong for a row this app created ten seconds ago without
 * asking, where the dialog would be the app asking her to confirm undoing
 * its own guess.
 *
 * It goes through the ordinary DELETE /applications/:id, so 945e806's
 * `application_deleted_at` marker applies unchanged: the email it came from is
 * not re-offered and not re-classified on the next scan (migration
 * 1798300000000). Nothing bespoke was built for removal here.
 *
 * ==========================================================================
 * WHAT SURVIVES THE INVERSION, DELIBERATELY
 * ==========================================================================
 *
 *  - THE AMBIGUOUS STATUS CHOICES (`statusChoices`, ticket 904e7bc) stay
 *    exactly as they were, and they are NOT the approval gate this ticket
 *    removes. "Approving a change she was always going to approve is pure
 *    friction; approving a CHOICE BETWEEN CANDIDATES is her supplying
 *    knowledge the system does not have." Nothing has happened to those
 *    emails and nothing can be decided for her -- which of several
 *    applications at one employer an email is about is not a confidence
 *    problem the classifier can solve. Their "None of these -- add it as a
 *    new application" escape still goes through the approve endpoint, which
 *    is why `approveEmailImportCandidate` is still imported: it is a CREATE
 *    she asked for, not a gate on a create the scan wanted to make.
 *
 *  - THE PENDING COUNT on the button (ticket 8cbe57b) stays. Its meaning
 *    narrows rather than breaking: with the scan deciding every confident
 *    candidate, what is left to count is the ambiguous choices and the rows
 *    she skipped under the old flow, which is still "work she owes".
 *
 *  - THE SKIP MACHINERY (`dismissed_at`, ticket c62e5f7) is left working on
 *    the server and is no longer reachable from this screen, because there is
 *    no row to skip. Whether it is vestigial is the epic's open question 5
 *    and is explicitly not decided here; the report still names skipped rows
 *    so the button's count stays accountable to a number on screen.
 *
 *  - `approvedCount` on the wire now means "created". Accepted debt, recorded
 *    on the ticket, deliberately not renamed: the response field keeps its
 *    published name. This component uses the per-request `createdCount`
 *    instead, which is what "this press added N" actually means.
 *
 * ==========================================================================
 * THE GMAIL EMAIL-TOOLS UI FLAG IS GONE (TICKET 2DD48A2)
 * ==========================================================================
 *
 * This section used to be gated by a flag in lib/features.ts; ticket 2dd48a2
 * removed it. The remaining gate, `lastSearchRun !== null`, is not this
 * component's concern -- see DashboardPage.tsx's own comment at the call site.
 */

/**
 * Status labels this section has to show.
 *
 * TWO of these are what an email can SET -- `applied` and `rejected`, the only
 * values apps/api's statusForCategory can return. The rest are needed as of
 * ticket 904e7bc for a different job: a status choice names each candidate
 * application's CURRENT status, so she can tell the one at `interviewing`
 * from the one already `rejected`, and that can be any of the nine.
 *
 * A `Record`, not a `Partial<Record>`, now that it has to be total: an
 * ApplicationStatus added to packages/shared without a label here is a compile
 * error rather than a raw enum value appearing on screen. Still not a shared
 * import of DashboardPage's STATUS_META, which is private to that file and
 * carries colours and ordering this section has no use for.
 *
 * Label corrected 2026-12-31 (ticket 6881563): `needs_action`'s text here
 * moved from "Needs action" to "Needs your input", matching STATUS_META's
 * same-day correction in DashboardPage.tsx -- same reasoning, same date,
 * two sites because this map is deliberately its own copy, not a shared
 * import (see the paragraph above). The stored value is unchanged.
 */
const IMPORT_STATUS_LABELS: Record<ApplicationStatus, string> = {
  backlog: "Backlog",
  needs_action: "Needs your input",
  applied: "Applied",
  heard_back: "Heard back",
  interviewing: "Interviewing",
  offer: "Offer",
  rejected: "Rejected",
  closed: "Closed",
  not_interested: "Not interested",
};

function importStatusLabel(status: ApplicationStatus): string {
  return IMPORT_STATUS_LABELS[status] ?? status;
}

/** "Company -- Role", with an unknown title spelled out rather than left as
 * a blank (ticket a4a782c). One helper so the report, the choice list and the
 * created list all name an application the same way. */
function applicationLabel(company: string, role: string | null): string {
  return `${company} -- ${roleLabel(role)}`;
}

/**
 * THE EMPLOYER, when even that is unknown (ticket 762db9a).
 *
 * `EmailImportUncertainCandidateResponse.company` is NULLABLE and
 * `EmailImportCandidateResponse.company` is not, because `no_company` -- the
 * extraction failed to find an employer at all -- is one of the two ways a
 * reading lands in the uncertain bucket. So the uncertain list, alone among
 * the lists here, has to render a missing COMPANY as well as a missing role.
 * Same rule as a4a782c's for the role: say so in words rather than trailing
 * off after nothing.
 */
const UNKNOWN_COMPANY_LABEL = "Unknown company";

function uncertainLabel(company: string | null, role: string | null): string {
  return applicationLabel(company ?? UNKNOWN_COMPANY_LABEL, role);
}

function plural(count: number, singular: string, pluralForm?: string): string {
  return count === 1 ? singular : (pluralForm ?? `${singular}s`);
}

/**
 * THE NAMES OF THE UPDATED APPLICATIONS, as one readable fragment.
 *
 * This is Nicole's feedback item 7 (060931e), answered: "lets be specific
 * about which job application is updated when we checked for status updates
 * instead of just saying we updated 1 application. Idk what to do if many are
 * updated, that might make a mess."
 *
 * So: name them when few, count them when many. The threshold is THREE and
 * lives in packages/shared (mirroring apps/api's own constant, where the
 * reasoning is written out) rather than as a literal here -- the number is a
 * product decision about how one line reads, not a rendering detail. THE
 * THRESHOLD ITSELF LIVES AT THE RENDER SITE, not in here: this function only
 * ever names, so there is one place that decides to count instead and it is
 * the place that also decides what to do with the names it is no longer
 * saying inline.
 *
 * WHICH APPLICATIONS IS NOW AN ACCEPTANCE CRITERION, not just a nicety
 * (ticket 216a3b6: "statuses changed and which applications they touched"),
 * and a bare count of four does not answer it. So past the threshold the
 * report keeps the count as the thing she reads at a glance and puts the
 * names in a list one click underneath it -- a mess she has to read past is
 * what she objected to, not the names existing.
 */
function namedStatusChangeFragment(updates: readonly EmailStatusUpdateResponse[]): string {
  const names = updates.map((update) => applicationLabel(update.company, update.role));
  if (names.length === 1) return `Status changed on ${names[0]}`;
  // "A, B and C" -- an Oxford-comma-free list, because the names themselves
  // contain commas often enough ("Engineer, Senior") that one more would read
  // as part of a title.
  return `Status changed on ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * THE REPORT'S OWN ONE-WORD VERDICT, published on `data-outcome`.
 *
 * The same honest vocabulary the previous one-line status report used
 * ("no_changes" / "updated" / "unsure"), with ONE value added for the thing
 * that can now happen and could not before: the scan CREATED something.
 * Kept rather than invented afresh because the copy, the tests and Nicole's
 * own reading of it were all built on those three words, and "no changes is
 * normal" is still the posture -- this feature legitimately finds nothing
 * most of the time, and a tracker that silently changes nothing is
 * indistinguishable from a broken one.
 *
 * ORDER MATTERS, and it is the order of how much happened. Creating wins over
 * a status change, which wins over the uncertain count: leading with what
 * could not be read would bury what was done. `statusChoices` deliberately do
 * NOT make this read as "updated" -- nothing has happened to them.
 *
 * A FIFTH VALUE, `partial`, is published by the render site rather than by
 * this function (216a3b6's adversarial review, fix 2): a walk that DIED has
 * no outcome, and labelling one that applied two statuses before failing as
 * "updated" is the report presenting as a settled account of a scan that never
 * settled. See `reportIsPartial`.
 */
type ReportOutcome = "created" | "updated" | "unsure" | "no_changes";

function reportOutcome(
  createdCount: number,
  statusUpdateCount: number,
  uncertainCount: number,
): ReportOutcome {
  if (createdCount > 0) return "created";
  if (statusUpdateCount > 0) return "updated";
  if (uncertainCount > 0) return "unsure";
  return "no_changes";
}

function approveFailureMessage(code: string): string {
  switch (code as EmailImportFailureCode) {
    case "not_approvable":
      return "This one couldn't be confidently matched to a company and role, so nothing was added.";
    case "candidate_not_found":
      return "This email isn't available to import anymore.";
    default:
      return "Couldn't add this one just now. Try again.";
  }
}

/**
 * THE ONE NON-RECONSENT FAILURE COPY, shared by every code that isn't
 * `google_reauth_required` -- scope discipline over a bespoke sentence per
 * server error code, which the ticket doesn't ask for and which would mean
 * five near-identical strings to keep in sync with routes.ts's own copy.
 * `scan_already_running` never reaches this: see runScanSteps's own
 * comment on why that one is swallowed before it gets here.
 */
function scanFailureMessage(_code: string): string {
  return "Couldn't check your inbox just now. Nothing was lost -- try again.";
}

/**
 * EVERYTHING THE SERVER RECOMPUTES ON EVERY STEP, which is almost all of it.
 *
 * Replaced wholesale by each step's response rather than accumulated: the
 * server rebuilds the full picture on every step from stored facts, so the
 * latest response IS the whole answer, and merging would double-count an
 * update that two steps both report.
 *
 * `createdApplications`/`createdCount` are the ONE exception and are
 * deliberately NOT in here -- see `createdTotal` and `createdOrder` in the
 * component, and `EmailImportScanResponse.createdApplications`' own comment
 * on why that field is request-scoped rather than cumulative.
 */
interface ScanProgress {
  uncertainCount: number;
  /** The emails the scan read and deliberately did NOT act on (ticket
   * 762db9a) -- classified, counted, and NOT created, because the
   * inversion's bargain is that the app acts on what it believes and an
   * uncertain row is the app asserting something it does not believe. */
  uncertainRows: EmailImportUncertainCandidateResponse[];
  /** On the wire since 0022243 and unread by this component until now
   * (ticket a3c9527): a re-scan that recognises everything used to report
   * "Found 0 possible applications", which reads as a broken scan rather
   * than as an up-to-date mailbox. */
  alreadyTrackedCount: number;
  /** On the wire since 904e7bc and unread until now -- flagged by 762db9a's
   * review as silent: a status email whose transition was refused (out of a
   * terminal status, say) changed nothing and said nothing. */
  statusUnchangedCount: number;
  dismissedCount: number;
  capped: boolean;
  complete: boolean;
  remaining: number;
  examinedCount: number;
  statusUpdates: EmailStatusUpdateResponse[];
  statusChoices: EmailStatusChoiceResponse[];
}

type ImportPhase = "idle" | "scanning" | "reconsent" | "error";

/** ONE STATUS CHOICE'S LOCAL STATE (ticket 904e7bc). Picking calls the
 * network and there is no un-pick, so a picked choice is final on this
 * screen. */
type ChoiceDecision =
  | { kind: "pending" }
  | { kind: "picking" }
  | { kind: "picked"; company: string; role: string | null; status: ApplicationStatus }
  | { kind: "picked_already" }
  | { kind: "error"; message: string };

/**
 * "NONE OF THESE -- ADD IT AS A NEW APPLICATION"'S OWN OUTCOME (ticket
 * 904e7bc), and the reason it is not simply a boolean.
 *
 * `approveEmailImportCandidate` answers `ok: true` with `created: FALSE` for
 * `already_tracked` and `already_approved` -- the route's own ruling that
 * "it's already there" is the thing the user wanted to be true rather than an
 * error. **That is not the same event as a create, and it must not wear the
 * same label.** An earlier version of this file (ticket 216a3b6, caught by its
 * adversarial review) branched on `result.ok` alone and rendered "Added as a
 * new application." for a dedupe hit or a stale double-press -- a success
 * claim for a create that did not happen, on the one create path the
 * inversion left standing.
 *
 * So `added` and `already` are separate states, exactly as the removed
 * per-row flow had them. They are both terminal and both settle the choice;
 * what differs is only what is TRUE, which is the only thing this screen has
 * to get right.
 */
type ChoiceAdd =
  | { kind: "adding" }
  | { kind: "added" }
  | { kind: "already"; reason: "already_tracked" | "already_approved" }
  | { kind: "error"; message: string };

function pickFailureMessage(code: string): string {
  switch (code as EmailImportFailureCode) {
    case "status_change_refused":
      return "That application's status can't be changed by this email, so nothing changed.";
    case "not_a_status_candidate":
      return "That application isn't one this email could be about, so nothing changed.";
    case "not_a_status_update":
    case "candidate_not_found":
      return "This email isn't available to apply anymore.";
    default:
      return "Couldn't update that one just now. Try again.";
  }
}

/**
 * ONE CREATED ROW'S REMOVAL STATE.
 *
 * NOT OPTIMISTIC, unlike the old skip was -- and the reasoning is the exact
 * inverse of the skip's. A skip created nothing and was undoable, so showing
 * it instantly cost nothing if the write failed. A removal DESTROYS a row in
 * her tracker and cannot be undone on either side of the wire, so a row that
 * looked gone and was not would be this screen lying about the one record she
 * uses to know what is real. "Removing..." for one round trip is not a
 * confirmation dialog and does not make removal expensive; it is the truth
 * about what has happened so far.
 *
 * There is no un-remove, so `removed` is terminal: the row is on its way out
 * of the list (see scheduleRowDeparture) and its button is gone, not disabled.
 */
type RemovalState =
  | { kind: "idle" }
  | { kind: "removing" }
  | { kind: "removed" }
  | { kind: "error"; message: string };

/**
 * `DELETE /applications/:id` answers 204, 404 (not found OR another
 * account's -- deliberately indistinguishable) or 400 (not a uuid), and
 * `deleteApplication` reports a dead fetch as status 0.
 *
 * A 404 IS NOT AN ERROR HERE, the same posture the application card's own
 * delete path used before ticket 99caad6 removed it: the end state she
 * asked for is the end state she has, so the row leaves rather than showing
 * her a complaint about an application that is already gone. Everything
 * else is retryable, because the
 * only honest thing a one-click removal can do on a transient failure is stay
 * where it is and let her click again.
 */
function removalFailureMessage(status: number): string {
  return status === 400
    ? "Couldn't remove this one -- reload to see where it ended up."
    : "Couldn't remove this one just now. Try again.";
}

/**
 * HOW LONG A ROW STAYS, FULLY VISIBLE, BEFORE IT STARTS TO FADE
 * (ticket 8cbe57b). Long enough to actually read "Removed." -- this is not a
 * cosmetic nicety, it is why this is two timers and not one; see
 * scheduleRowDeparture's own comment.
 *
 * ORIGINALLY THIS WAS THE APPROVED ROW'S DEPARTURE. Nicole's phrase was
 * "maybe they could disappear softly after you approve to make more room",
 * and with approval gone the same behaviour now carries the same job for the
 * action that replaced it: a removed row confirms itself, then leaves to make
 * room. The timings are hers and are unchanged.
 */
export const ROW_SETTLE_MS = 650;

/**
 * THE FADE/COLLAPSE ITSELF (ticket 8cbe57b). Mirrored by this file's own
 * `duration-300` Tailwind class on the leaving row -- if one changes, change
 * the other. jsdom has no layout and cannot verify the visual fade; what
 * this file's tests assert is the `data-leaving` attribute this is keyed
 * off of, and the row's actual removal once this elapses. The fade itself
 * needs a human's eye on a real browser.
 */
export const ROW_LEAVE_MS = 300;

/**
 * HOW LONG A JUST-LANDED ROW KEEPS ITS HIGHLIGHT before settling in as an
 * ordinary row.
 *
 * Nicole explicitly liked this in the `120b610` prototype, which is the only
 * reason it is here, and the value is the prototype's own. It is NOT an
 * announcement -- the distinction she drew is between the app telling her
 * something she has to dismiss ("5 more just landed", "pretty unsettling")
 * and the rows simply being visibly new for a moment on the screen she is
 * already looking at. Nothing pops up, nothing has to be acknowledged, and
 * the highlight decays on its own.
 */
export const LANDED_HIGHLIGHT_MS = 1800;

export function EmailToolsSection({
  onApplicationsChanged,
  onOpenRecruiterOutreach,
}: {
  /**
   * Fired whenever this scan changed the set of applications the dashboard is
   * showing -- a creation, a status change, or a removal (ticket f2cee54).
   * REQUIRED on purpose: f2cee54's root cause was this component being
   * rendered with no props at all, and a required prop turns that exact
   * mistake into a compile error. See this file's header.
   */
  onApplicationsChanged: () => void;
  /**
   * Opens the recruiter-outreach pane (ticket 733aaa1, epic 7cb2f02). The
   * `recruiterOutreachOpen` state and the pane's own render site stay in
   * DashboardPage.tsx -- this component only renders the trigger and calls
   * back up, the same shape `onApplicationsChanged` already uses. REQUIRED
   * for the same reason that one is: a silently-missing handler here is
   * exactly how f2cee54 happened.
   */
  onOpenRecruiterOutreach: () => void;
}) {
  // ---- The scan: both halves, one button (ticket 904e7bc) ----

  const [importPhase, setImportPhase] = useState<ImportPhase>("idle");
  const [importErrorMessage, setImportErrorMessage] = useState<string | null>(null);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  /**
   * WHAT THIS PRESS CREATED, keyed by application id, plus an explicit
   * insertion order (JS does not guarantee a plain object's key order is
   * stable the way an array is).
   *
   * Accumulated ACROSS steps, unlike everything in `ScanProgress`, because
   * `createdApplications` is request-scoped: each response reports only what
   * that request wrote, so a client that replaced instead of appending would
   * show an empty list the moment a resume created nothing. In practice the
   * create phase runs once, when the walk completes (762db9a's review fix --
   * creating every step lost a job title across a step boundary), so this is
   * normally one batch; it accumulates anyway because the wire's contract,
   * not this component's guess about scheduling, is what it has to honour.
   */
  const [createdById, setCreatedById] = useState<
    Record<string, EmailImportCreatedApplicationResponse>
  >({});
  const [createdOrder, setCreatedOrder] = useState<string[]>([]);
  /**
   * HOW MANY THIS PRESS CREATED, counted separately from `createdOrder.length`
   * and NEVER DECREMENTED when she removes one.
   *
   * The headline is a REPORT of what the scan did, and 633c31a exists because
   * she could not tell an import that did a lot from one that did nothing. A
   * count that ticks down as she tidies up destroys exactly that: having
   * removed three of twenty-three she would read "20 applications added",
   * which is not true of anything. So the number states what happened and the
   * LIST states what is still there -- history above, present below. (The
   * prototype's count did decrement, but it had one number and no report at
   * all; the decrement was an artefact of that, not something she asked for.)
   */
  const [createdTotal, setCreatedTotal] = useState(0);
  const [removals, setRemovals] = useState<Record<string, RemovalState>>({});
  /** Rows that landed on the most recent step, highlighted for
   * LANDED_HIGHLIGHT_MS and then not. */
  const [justLandedIds, setJustLandedIds] = useState<Set<string>>(new Set());
  /** Rows mid-departure after a successful removal -- a row's id is in here
   * for exactly ROW_LEAVE_MS, between the moment it starts fading and the
   * moment it leaves `createdOrder` for good. */
  const [leavingRowIds, setLeavingRowIds] = useState<Set<string>>(new Set());
  /** Per-choice state (ticket 904e7bc). Keyed by the message row id the
   * server reports, the same handle the pick endpoint takes. */
  const [choiceDecisions, setChoiceDecisions] = useState<Record<string, ChoiceDecision>>({});
  /**
   * The "None of these -- add it as a new application" escape's own outcome
   * (ticket 904e7bc), keyed by message id. This is ALL that is left of the
   * old per-row `decisions` map: the approval gate it existed for is gone,
   * and what remains is a create SHE asked for from an ambiguous status
   * email, which is the opposite of a gate on a create the scan wanted to
   * make.
   */
  const [choiceAdds, setChoiceAdds] = useState<Record<string, ChoiceAdd>>({});
  /**
   * THE PENDING COUNT (ticket 8cbe57b) -- "Update from email (39)". `null`
   * before the first successful read, which renders as no parenthetical at
   * all (the same as a confirmed zero) rather than a wrong number; see
   * pendingCountLabel below for where that distinction is actually drawn.
   *
   * SURVIVES resetImportState ON PURPOSE. Her whole point was that this
   * number has to outlast Done and a reload -- clearing it when the visible
   * scan state clears would defeat it the moment she used the button that
   * exists to let her defer, which is exactly the case this number is for.
   */
  const [pendingCount, setPendingCount] = useState<number | null>(null);

  /**
   * GUARDS THE STEPPING LOOP against two things happening after an await:
   * the user clicking "Done" (which must stop a loop already in flight,
   * not just hide its eventual result), and the user clicking "Import"
   * again before a previous loop noticed it should stop. Bumped every time
   * either happens; the loop checks it after every await and bails
   * silently the moment it no longer matches, same posture as
   * DashboardPage's own existing poll loops use a ref for this reason.
   */
  const scanGenerationRef = useRef(0);

  /** Pending `setTimeout` handles for rows currently leaving, keyed by row id
   * so resetImportState and unmount can cancel them -- a timer that fires
   * after Done (or after the whole section has unmounted) must not resurrect
   * state nobody is looking at anymore. */
  const departureTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  /** The same, for the landed highlight. One timer, not one per row: a batch
   * lands together and stops being new together. */
  const landedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /**
   * GUARDS `pendingCount` AGAINST A STALE SERVER READ OVERWRITING A NEWER
   * LOCAL DECREMENT (adversarial review fix, ticket 8cbe57b). Same idiom as
   * `scanGenerationRef` above, applied to the same kind of race: resolving a
   * status choice while a `refreshPendingCount` call is in flight decrements
   * the count locally (she just made that decision; it is not provisional),
   * and without this guard the in-flight read -- which asked the question
   * BEFORE she decided -- could land afterward and overwrite her decrement
   * with the older number, ticking the button's count back UP right after
   * she acted.
   *
   * Bumped by EVERY write to `pendingCount`, local or server-sourced,
   * before that write happens, and a read in flight only applies if the
   * generation it captured when it was DISPATCHED is still current when it
   * RESOLVES. This also orders two overlapping `refreshPendingCount` calls
   * correctly regardless of which happens to resolve first: whichever was
   * dispatched LATER is the one whose result survives, never the one that
   * merely answered first.
   */
  const pendingCountGenerationRef = useRef(0);

  /**
   * WHETHER ANY STEP OF THIS SCAN HAS REPORTED AN APPLIED STATUS CHANGE
   * (ticket 216a3b6's adversarial review, fix 2).
   *
   * A ref rather than read off `progress`, because the one place that needs it
   * is the stepping loop's FAILURE branch, which runs right after an await and
   * would otherwise be reading a `progress` value captured before the step it
   * is reacting to.
   *
   * WHY IT EXISTS AT ALL: the status pass runs on EVERY step, server-side,
   * with no asking -- but `applyStepResponse` only tells the dashboard about
   * status changes when the scan COMPLETES, to avoid one GET /applications per
   * 25 messages for a figure the server recomputes whole each time. A scan that
   * dies mid-walk therefore never reaches that notification, and the review
   * probed exactly that: "Status changed on Dropbox -- Product Manager" in the
   * report, sitting above a dashboard row still showing the old status. That
   * is `f2cee54`'s own bug class, reappearing in the failure path, so the
   * failure branch has to do the notification the completion branch never got
   * to.
   */
  const statusUpdatesSeenRef = useRef(false);

  /**
   * GUARDS ONE ROW'S REMOVAL against a resolved delete landing after it has
   * stopped being relevant -- the same idiom as `pendingCountGenerationRef`,
   * keyed by row.
   *
   * `resetImportState` CLEARS the map rather than bumping it, which
   * supersedes everything in flight at once: a missing entry can never match
   * a captured generation, so a delete answering after Done cannot re-add an
   * error for a row nobody is looking at. THE REQUEST ITSELF IS NOT
   * CANCELLED and must not be -- she asked for that application to be gone,
   * and closing the panel is not a reason to keep it.
   */
  const removalGenerationsRef = useRef<Map<string, number>>(new Map());

  function clearRowDepartures() {
    for (const timer of departureTimersRef.current.values()) clearTimeout(timer);
    departureTimersRef.current.clear();
    setLeavingRowIds(new Set());
  }

  function clearLandedHighlight() {
    if (landedTimerRef.current !== null) clearTimeout(landedTimerRef.current);
    landedTimerRef.current = null;
    setJustLandedIds(new Set());
  }

  function clearScanResults() {
    statusUpdatesSeenRef.current = false;
    setImportErrorMessage(null);
    setProgress(null);
    setCreatedById({});
    setCreatedOrder([]);
    setCreatedTotal(0);
    setRemovals({});
    setChoiceDecisions({});
    setChoiceAdds({});
    clearRowDepartures();
    clearLandedHighlight();
    // Supersedes every removal still in flight -- see the ref's comment.
    removalGenerationsRef.current.clear();
  }

  function resetImportState() {
    scanGenerationRef.current += 1;
    setImportPhase("idle");
    clearScanResults();
  }

  /**
   * ONE ROW'S SOFT DEPARTURE (ticket 8cbe57b, Nicole's phrase: "disappear
   * softly"). Two timers, not one, because a row that starts fading the
   * INSTANT it is marked removed never visibly fades at all -- there is no
   * prior frame at full opacity for a browser to transition from, so the
   * first (and only) paint would already be the end state. So: stay exactly
   * as rendered (full opacity, "Removed.") for ROW_SETTLE_MS -- long enough
   * to actually read it -- THEN start the fade/collapse (`leavingRowIds`,
   * which this file's CSS keys its `duration-300` transition on) for
   * ROW_LEAVE_MS, and only then leave `createdOrder` for good.
   *
   * Idempotent against being called twice for the same id.
   */
  function scheduleRowDeparture(id: string) {
    if (departureTimersRef.current.has(id)) return;
    const settleTimer = setTimeout(() => {
      setLeavingRowIds((previous) => {
        const next = new Set(previous);
        next.add(id);
        return next;
      });
      const leaveTimer = setTimeout(() => {
        departureTimersRef.current.delete(id);
        setCreatedOrder((previous) => previous.filter((rowId) => rowId !== id));
        setLeavingRowIds((previous) => {
          if (!previous.has(id)) return previous;
          const next = new Set(previous);
          next.delete(id);
          return next;
        });
      }, ROW_LEAVE_MS);
      departureTimersRef.current.set(id, leaveTimer);
    }, ROW_SETTLE_MS);
    departureTimersRef.current.set(id, settleTimer);
  }

  /**
   * Re-reads the global pending count from the server (ticket 8cbe57b).
   * Best-effort: a failed read leaves whatever was last known on screen
   * rather than blanking a number she was already looking at over a
   * transient failure of a feature this button does not depend on.
   *
   * THE GENERATION IS CLAIMED BEFORE THE AWAIT, not after -- claiming it
   * where the result lands would make the check compare the ref to itself
   * and never catch anything. Capturing it here is what lets a local
   * decrement made WHILE this request is in flight mark this exact response
   * stale by the time it resolves.
   */
  async function refreshPendingCount() {
    pendingCountGenerationRef.current += 1;
    const generation = pendingCountGenerationRef.current;
    const result = await getEmailImportPendingCount();
    if (pendingCountGenerationRef.current !== generation) return; // superseded
    if (result.ok) setPendingCount(result.pendingCount);
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only read of the pending count, and mount-only teardown of the stepping loop, the landed highlight and any in-flight row departures.
  useEffect(() => {
    void refreshPendingCount();
    return () => {
      // Stop any in-flight stepping loop from touching state after unmount.
      scanGenerationRef.current += 1;
      for (const timer of departureTimersRef.current.values()) clearTimeout(timer);
      departureTimersRef.current.clear();
      if (landedTimerRef.current !== null) clearTimeout(landedTimerRef.current);
      landedTimerRef.current = null;
    };
  }, []);

  /**
   * FOLD ONE STEP'S RESPONSE INTO THE SCREEN.
   *
   * Two different merge rules, deliberately, because the wire has two
   * different kinds of field on it. Everything in `ScanProgress` is
   * recomputed server-side from stored facts over the WHOLE scan on every
   * step, so the newest response IS the complete picture and is taken
   * wholesale. `createdApplications` is scoped to the REQUEST, so it is
   * appended -- see `createdById`'s own comment.
   */
  function applyStepResponse(data: {
    createdApplications: EmailImportCreatedApplicationResponse[];
    createdCount: number;
    uncertainRows: EmailImportUncertainCandidateResponse[];
    uncertainCount: number;
    alreadyTrackedCount: number;
    statusUnchangedCount: number;
    capped: boolean;
    complete: boolean;
    remaining: number;
    examinedCount: number;
    statusUpdates: EmailStatusUpdateResponse[];
    statusChoices: EmailStatusChoiceResponse[];
    dismissedCount: number;
  }) {
    if (data.createdApplications.length > 0) {
      setCreatedById((previous) => {
        const next = { ...previous };
        for (const row of data.createdApplications) next[row.applicationId] = row;
        return next;
      });
      setCreatedOrder((previous) => {
        const seen = new Set(previous);
        const added = data.createdApplications
          .map((row) => row.applicationId)
          .filter((id) => !seen.has(id));
        return added.length === 0 ? previous : [...previous, ...added];
      });
      setCreatedTotal((previous) => previous + data.createdCount);

      // THE BRIEF HIGHLIGHT SHE LIKED. One timer for the batch: these landed
      // together and stop being new together. Replacing (not merging) the
      // set is what makes a second batch's arrival highlight only itself.
      if (landedTimerRef.current !== null) clearTimeout(landedTimerRef.current);
      setJustLandedIds(new Set(data.createdApplications.map((row) => row.applicationId)));
      landedTimerRef.current = setTimeout(() => {
        landedTimerRef.current = null;
        setJustLandedIds(new Set());
      }, LANDED_HIGHLIGHT_MS);
    }

    setProgress({
      uncertainCount: data.uncertainCount,
      uncertainRows: data.uncertainRows,
      alreadyTrackedCount: data.alreadyTrackedCount,
      statusUnchangedCount: data.statusUnchangedCount,
      capped: data.capped,
      complete: data.complete,
      remaining: data.remaining,
      examinedCount: data.examinedCount,
      // REPLACED, NOT MERGED. The server recomputes these from stored facts
      // on every step over the whole scan, so the newest response is already
      // the complete picture -- accumulating would report one update twice
      // the moment a second step re-reported it, which is exactly the
      // double-count `status_applied_at` exists to make impossible
      // server-side.
      statusUpdates: data.statusUpdates,
      statusChoices: data.statusChoices,
      dismissedCount: data.dismissedCount,
    });

    if (data.statusUpdates.length > 0) statusUpdatesSeenRef.current = true;

    // THE DASHBOARD'S LIST HAS TO LEARN ABOUT THIS (ticket f2cee54). Both
    // halves of the scan change the applications below: the create phase
    // writes new rows, and the status phase moves existing ones. The status
    // check is gated on `complete` because `statusUpdates` is recomputed
    // whole on every step -- an incomplete step reporting the same two
    // updates as the last one has not changed anything since, and refetching
    // the list per step would be one GET /applications per 25 messages for
    // no new information. A creation is reported once, by the request that
    // made it, so it needs no such gate.
    if (data.createdCount > 0 || (data.complete && data.statusUpdates.length > 0)) {
      onApplicationsChanged();
    }
  }

  /**
   * THE MULTI-STEP WALK. A scan is many requests, not one (apps/api's own
   * module comment on this): this keeps calling `requestNextStep` --
   * `/email-import/scan` once, then `/email-import/scan/resume` with the
   * scanId the first call returned, over and over -- until a response says
   * `complete`. Nothing here blocks the rest of the dashboard: every
   * iteration is a plain `await` on a network call, so the event loop is
   * free between them exactly like any other fetch in this app.
   *
   * NOTHING IS CREATED UNTIL THE LAST STEP (ticket 762db9a's review fix: a
   * thread whose messages straddle a step boundary lost its job title when
   * each step created). So the honest in-flight state is "still reading, and
   * nothing has happened yet" -- not a trickle of rows. That is also what
   * the prototype Nicole approved showed: one batch arriving together.
   *
   * `scan_already_running` (409) is swallowed completely -- no error
   * banner, no state change beyond returning the button to a clickable
   * state. The two ways this fires are a user action, not a server
   * complaint: a double-click before React's own `disabled` commits, or
   * this loop's own next step racing a second click that slipped through.
   * Either way there is nothing to tell the user that "couldn't check your
   * inbox" wouldn't be a lie about.
   */
  async function runScanSteps(
    generation: number,
    requestNextStep: () => Promise<EmailImportScanResult>,
  ) {
    let nextRequest = requestNextStep;

    for (;;) {
      const result = await nextRequest();
      if (scanGenerationRef.current !== generation) return; // superseded

      if (!result.ok) {
        // THE WALK IS OVER, HOWEVER IT ENDED, and any status change an earlier
        // step already applied is real and unreported (review fix 2). Done
        // before the branch below so it covers the swallowed 409 too: that
        // path abandons the loop just as finally as an error does, so the
        // dashboard would be left just as stale.
        if (statusUpdatesSeenRef.current) onApplicationsChanged();

        if (result.code === "scan_already_running") {
          // `hasResults` is derived from `progress`/`createdOrder`, not from
          // `importPhase` -- so returning to "idle" here never hides results
          // a previous step already rendered.
          setImportPhase("idle");
          return;
        }
        setImportErrorMessage(
          result.code === "google_reauth_required"
            ? "Google access is no longer valid for this account, so Gmail can't be read."
            : scanFailureMessage(result.code),
        );
        setImportPhase(result.code === "google_reauth_required" ? "reconsent" : "error");
        return;
      }

      applyStepResponse(result.data);

      if (result.data.complete) {
        setImportPhase("idle");
        // A finished scan can have discovered candidates the pending count
        // read on mount knew nothing about (ticket 8cbe57b) -- re-read it
        // rather than leave the button under-reporting until the next
        // reload. Not awaited: nothing downstream of this return depends on
        // it, and the generation check above has already run for this step.
        void refreshPendingCount();
        return;
      }

      const { scanId } = result.data;
      nextRequest = () => resumeEmailImportScan(scanId);
    }
  }

  function handleStartImportScan() {
    scanGenerationRef.current += 1;
    const generation = scanGenerationRef.current;
    setImportPhase("scanning");
    clearScanResults();
    void runScanSteps(generation, () => startEmailImportScan());
  }

  /** Done: clears the whole import state and cancels a loop still in
   * flight (ticket e0eaaf8's control, unchanged; "never disabled" because
   * leaving mid-scan costs nothing -- the scan itself is resumable by id
   * server-side even though this screen forgets it). */
  function handleDoneWithImport() {
    resetImportState();
  }

  /**
   * THE ONE BUTTON (ticket 904e7bc).
   *
   * COLLAPSE ON A SECOND CLICK is carried over unchanged from the scaffold
   * rounds (ticket 260d8e7): once a settled result is on screen, the button
   * puts it away rather than paying for a second scan she did not ask for.
   *
   * Collapsing IS "Done" -- the same resetImportState, not a second kind of
   * hiding.
   *
   * A click during `reconsent` or `error` RETRIES rather than collapsing:
   * there is no result to put away, and "try again" is the only thing that
   * button can usefully mean in those states.
   */
  function handleUpdateFromEmailClick() {
    const showingResults = createdOrder.length > 0 || progress !== null;
    if (importPhase === "idle" && showingResults) {
      resetImportState();
      return;
    }
    handleStartImportScan();
  }

  /**
   * REMOVE ONE APPLICATION THE SCAN CREATED. ONE CLICK, NO DIALOG.
   *
   * This is the action the whole inversion rests on -- see this file's
   * header. It goes through the ordinary `DELETE /applications/:id`
   * (ticket 945e806), so the cascade, the `application_deleted_at` marker
   * and "the email is not re-offered on the next scan" all apply unchanged
   * and nothing bespoke exists for this path.
   *
   * THE DASHBOARD IS TOLD (ticket f2cee54's third case, the one its own
   * scope note asked about and nothing had wired): a removal changes the
   * list below just as surely as a creation does, and without this the row
   * would vanish from this panel and stay on her dashboard until a reload.
   */
  async function handleRemoveCreated(applicationId: string) {
    const current = removals[applicationId]?.kind ?? "idle";
    if (current === "removing" || current === "removed") return; // no un-remove.

    const generation = (removalGenerationsRef.current.get(applicationId) ?? 0) + 1;
    removalGenerationsRef.current.set(applicationId, generation);
    setRemovals((previous) => ({ ...previous, [applicationId]: { kind: "removing" } }));

    const result = await deleteApplication(applicationId);
    // Done, or a newer click, has superseded this. The delete itself still
    // stands -- see removalGenerationsRef.
    if (removalGenerationsRef.current.get(applicationId) !== generation) return;

    if (!result.ok && result.status !== 404) {
      setRemovals((previous) => ({
        ...previous,
        [applicationId]: { kind: "error", message: removalFailureMessage(result.status) },
      }));
      return;
    }

    setRemovals((previous) => ({ ...previous, [applicationId]: { kind: "removed" } }));
    scheduleRowDeparture(applicationId);
    onApplicationsChanged();
  }

  async function handlePickStatusChoice(messageId: string, applicationId: string) {
    const current = choiceDecisions[messageId]?.kind ?? "pending";
    // No un-pick: the pick writes a status event server-side and there is no
    // endpoint that takes one back.
    if (current === "picking" || current === "picked" || current === "picked_already") return;

    setChoiceDecisions((previous) => ({ ...previous, [messageId]: { kind: "picking" } }));
    const result = await pickEmailStatusUpdate(messageId, applicationId);

    if (!result.ok) {
      setChoiceDecisions((previous) => ({
        ...previous,
        [messageId]: { kind: "error", message: pickFailureMessage(result.code) },
      }));
      return;
    }

    setChoiceDecisions((previous) => ({
      ...previous,
      [messageId]: result.updated
        ? { kind: "picked", company: result.company, role: result.role, status: result.status }
        : { kind: "picked_already" },
    }));

    // THE LIST BELOW MOVED (ticket f2cee54's second case). A pick applies a
    // real status change to a real application; without this the dashboard
    // row keeps its old status until a reload, which is the same defect as
    // the created rows never appearing.
    if (result.updated) onApplicationsChanged();

    // THE PENDING COUNT MUST DROP HERE TOO (adversarial review fix, ticket
    // 8cbe57b). The server's count includes `statusChoices`, and picking
    // (`updated: true`) or being told it is already resolved
    // (`updated: false`/`already_applied`) both mean this message's
    // `status_applied_at` is now set, which is exactly what removes it from
    // `statusChoices` server-side. Before this fix she could resolve every
    // ambiguous choice on screen and the button would still read its
    // original count until her next reload or scan.
    pendingCountGenerationRef.current += 1;
    setPendingCount((previous) => (previous === null ? previous : Math.max(0, previous - 1)));
  }

  /**
   * "NONE OF THESE -- ADD IT AS A NEW APPLICATION" (ticket 904e7bc).
   *
   * The one remaining call to the approve endpoint, and NOT the approval
   * gate this ticket removes: the scan did not want to create this, she does.
   * See this file's header, "WHAT SURVIVES THE INVERSION".
   */
  async function handleAddFromChoice(messageId: string) {
    const current = choiceAdds[messageId]?.kind;
    if (current === "adding" || current === "added" || current === "already") return;

    setChoiceAdds((previous) => ({ ...previous, [messageId]: { kind: "adding" } }));
    const result = await approveEmailImportCandidate(messageId);

    if (!result.ok) {
      if (result.code === "scan_already_running") {
        // Swallowed here too, same reasoning as the scan loop: a race, not a
        // user-facing failure. The button simply becomes clickable again.
        setChoiceAdds((previous) => {
          const next = { ...previous };
          delete next[messageId];
          return next;
        });
        return;
      }
      setChoiceAdds((previous) => ({
        ...previous,
        [messageId]: { kind: "error", message: approveFailureMessage(result.code) },
      }));
      return;
    }

    if (!result.created) {
      // `already_tracked` / `already_approved`: the server refused to create
      // because the application is already there. Settled, and told the truth
      // about -- see ChoiceAdd. NO refresh: nothing changed, so there is
      // nothing for the list below to learn.
      setChoiceAdds((previous) => ({
        ...previous,
        [messageId]: { kind: "already", reason: result.reason },
      }));
      // The count still drops: this message is decided either way, which is
      // exactly what removes it from the server's own pending set.
      pendingCountGenerationRef.current += 1;
      setPendingCount((previous) => (previous === null ? previous : Math.max(0, previous - 1)));
      return;
    }

    setChoiceAdds((previous) => ({ ...previous, [messageId]: { kind: "added" } }));
    // Same reason as everywhere else in this file: something she can go look
    // at now exists, so the list below has to know (ticket f2cee54).
    onApplicationsChanged();
    pendingCountGenerationRef.current += 1;
    setPendingCount((previous) => (previous === null ? previous : Math.max(0, previous - 1)));
  }

  const scanning = importPhase === "scanning";
  const hasResults = createdOrder.length > 0 || progress !== null;
  /**
   * THE BUTTON'S PARENTHETICAL (ticket 8cbe57b), Nicole's own format:
   * "Update from email (39)". Empty string -- not "(0)" -- for both a
   * confirmed zero and an unread count (`null`, before the mount fetch
   * resolves or if it failed): neither is a number worth printing, and the
   * acceptance criterion is explicit that zero reads as no parenthetical at
   * all, not as a different number from "unknown".
   */
  const pendingCountLabel = pendingCount !== null && pendingCount > 0 ? ` (${pendingCount})` : "";
  /**
   * THE REPORT ITSELF: only once the walk has STOPPED, so no count it names
   * can be a half-walked one, and nothing claims "0 added" about a scan that
   * has not reached its create phase yet. A scan still stepping shows its own
   * in-flight line instead.
   */
  const settled = !scanning && progress !== null ? progress : null;
  /**
   * ...AND WHETHER THE WALK STOPPED BECAUSE IT FINISHED OR BECAUSE IT BROKE
   * (ticket 216a3b6's adversarial review, fix 2).
   *
   * The review probed a mid-walk failure and found the report presenting as a
   * settled account of the scan: "No applications added." reading as "it
   * looked and there was nothing" when the truth is "it never reached its
   * create phase", under an error message saying the opposite. The populations
   * the report names are all still TRUE -- the verdicts are persisted step by
   * step and the status pass runs every step -- so hiding them would throw
   * away the oversight this report exists to provide, including status changes
   * that really were applied. What has to change is the CLAIM, not the data:
   * the report says it is partial, and its headline stops concluding.
   */
  const reportIsPartial = importPhase === "error" || importPhase === "reconsent";
  const statusChoices = progress?.statusChoices ?? [];
  /** The rows still on screen -- a removed row leaves, and its removal is
   * not an argument for the action line that tells her she can remove. */
  const visibleCreatedCount = createdOrder.length;

  /**
   * TICKET 085ff79: WHICH NEWS LEADS.
   *
   * "If anything was created, creations lead. Otherwise statuses lead."
   * Crude on purpose -- her own reasoning, not a scoring function: after the
   * first import, creations are rare (her own run: zero against 144 existing
   * applications) while status changes keep arriving for months, so leading
   * with "No applications added." ahead of a real status change puts the
   * least informative line first. `createdTotal` is the same non-decrementing
   * count the headline itself reads (ruled correct, untouched here) -- this
   * is an ORDER decision, not a new count.
   *
   * Does not apply to the partial-scan headline (`reportIsPartial`): that
   * case never says "No applications added." in the first place, so there is
   * no ordering question for this ticket to answer.
   */
  const statusesLine =
    settled !== null && settled.statusUpdates.length > 0 ? (
      <li data-testid="gmail-import-report-line" data-population="statuses">
        {settled.statusUpdates.length > NAME_UPDATED_APPLICATIONS_UP_TO ? (
          <details data-testid="gmail-import-status-updates">
            <summary className="cursor-pointer">
              {settled.statusUpdates.length} statuses changed.
            </summary>
            <ul className="mt-1 flex flex-col gap-0.5 pl-4">
              {settled.statusUpdates.map((update) => (
                <li
                  key={update.messageId}
                  data-testid="gmail-import-status-update-item"
                  data-application-id={update.applicationId}
                >
                  {applicationLabel(update.company, update.role)} is now{" "}
                  {importStatusLabel(update.status)}.
                </li>
              ))}
            </ul>
          </details>
        ) : (
          `${namedStatusChangeFragment(settled.statusUpdates)}.`
        )}
      </li>
    ) : null;
  const leadWithStatuses = !reportIsPartial && createdTotal === 0 && statusesLine !== null;

  return (
    <div data-testid="email-tools-section" className="flex flex-col gap-4">
      {/*
        ONE BUTTON -- about the SCAN, not the row (see this file's header
        comment, extended by ticket 733aaa1). The helper text Nicole approved
        verbatim (ticket 904e7bc) used to render permanently underneath it;
        ticket 9f87110 moved it into a hover/focus tooltip instead -- her own
        words: "i envisioned it being a hover helper, instead of in the
        dashboard. just for declutter". The copy itself is unchanged and
        still hers -- see this file's header for the full decision on the
        button and its label.

        Ticket 733aaa1 (epic 7cb2f02): this is now a two-button ROW, not a
        one-button column -- `flex-col` became `flex flex-wrap`. Nicole's
        own placement request ("right to the right of the other one
        involving email updates") for the recruiter-outreach entry point,
        which used to live as a text link in DashboardPage's header links
        column (ticket faa49d9) and is now the second Button here. jsdom
        evaluates no media query and measures nothing, so `flex-wrap` is
        asserted by class name in the test, not by a measured width at
        320px -- see DashboardPage.test.tsx's recruiter-outreach-entry
        tests.
      */}
      <div className="flex flex-wrap items-start gap-2">
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="gmail-email-update-button"
                disabled={scanning}
                onClick={handleUpdateFromEmailClick}
              >
                {scanning && (
                  <span
                    aria-hidden="true"
                    data-testid="gmail-import-spinner"
                    className="mr-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
                  />
                )}
                {scanning ? "Checking your email..." : `Update from email${pendingCountLabel}`}
              </Button>
            </TooltipTrigger>
            {/*
              Radix wires `aria-describedby` onto the trigger button itself
              (pointing at this content's id) whenever the tooltip is open --
              by hover OR by keyboard focus, with no extra plumbing here. The
              paragraph only exists in the DOM while open, which is also
              exactly what satisfies "gone from the default render" literally,
              not just visually.
            */}
            <TooltipContent data-testid="gmail-email-update-helper">
              We'll look through your recent email for job applications you've made and any updates
              on ones you're already tracking.
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
        {/*
          Ticket 733aaa1 (epic 7cb2f02), moved here from DashboardPage's
          header links column at Nicole's request. Label is byte-identical
          to the one she approved on faa49d9 -- she did not ask for new
          copy. `recruiterOutreachOpen` and the pane's own render site stay
          in DashboardPage.tsx; this only calls back up to open it.
        */}
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="recruiter-outreach-entry"
          onClick={onOpenRecruiterOutreach}
        >
          Find and email old recruiters
        </Button>
      </div>

      {/* The FIRST step is still in flight and nothing has arrived yet --
          the only state with no results to show underneath it. */}
      {scanning && !hasResults ? (
        <p
          className="flex items-center gap-2 text-sm font-medium"
          data-testid="gmail-import-scanning"
          // biome-ignore lint/a11y/useSemanticElements: async-status live region, same posture as the other in-flight states in this file.
          role="status"
        >
          <span
            aria-hidden="true"
            className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
          />
          Scanning your inbox for applications...
        </p>
      ) : null}

      {/* Still stepping, with a step already answered. NOTHING HAS BEEN
          CREATED YET and this says so rather than implying a trickle: the
          create phase runs when the walk finishes (ticket 762db9a). */}
      {scanning && hasResults ? (
        <p
          className="flex items-center gap-2 text-sm text-muted-foreground"
          data-testid="gmail-import-progress"
          // biome-ignore lint/a11y/useSemanticElements: async-status live region, same posture as the other in-flight states in this file.
          role="status"
        >
          <span
            aria-hidden="true"
            className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
          />
          Still checking your inbox -- {progress?.examinedCount ?? 0} email
          {progress?.examinedCount === 1 ? "" : "s"} read so far, nothing added yet.
        </p>
      ) : null}

      {/*
        "THERE IS MORE MAIL THAN ONE PASS COULD CHECK" -- carried over from
        ticket 0022243, and RE-KEYED by 216a3b6's adversarial review (fix 3)
        from the settled report to the in-flight state, because it was only
        ever true here.

        `capped` means Gmail handed back a listing page with a continuation
        token, and `isEmailImportScanComplete` requires that token to be NULL
        -- so `complete && capped` CANNOT OCCUR on the real wire. Rendering
        the note off the settled report therefore left exactly one state it
        could appear in: after a mid-walk failure, where "keep this open and
        it'll keep going" is the opposite of the truth. (The test that
        exercised it pinned a `{complete: true, capped: true}` fixture the
        server cannot produce, which is how the inversion survived review of
        this file in the first place.)

        Here it is simply true: the walk is still running and it will keep
        going.
      */}
      {scanning && progress?.capped === true ? (
        <p className="text-sm text-muted-foreground" data-testid="gmail-import-capped-note">
          There's more mail in this window than one pass could check -- keep this open and it'll
          keep going.
        </p>
      ) : null}

      {importPhase === "reconsent" ? (
        <div
          className="flex flex-col items-start gap-1 text-sm"
          data-testid="gmail-import-reconsent"
          role="alert"
        >
          <p className="text-destructive">
            {importErrorMessage ?? "Google access is no longer valid for this account."} Reconnect
            to keep importing.
          </p>
          <a
            href={googleSignInUrl()}
            data-testid="gmail-import-reconsent-link"
            className="font-medium underline-offset-4 hover:text-foreground hover:underline"
          >
            Reconnect Google
          </a>
        </div>
      ) : null}

      {importPhase === "error" ? (
        <p className="text-sm text-destructive" data-testid="gmail-import-error" role="alert">
          {importErrorMessage}
        </p>
      ) : null}

      {/*
        ==================================================================
        THE REPORT (tickets 633c31a, a3c9527, 9eed4e5)
        ==================================================================

        What the scan actually did, readable at a glance, in the panel she
        just pressed a button in. NOT a banner and NOT a toast -- see this
        file's header on "no announcement".

        It either EXISTS or it does not, which is the whole point: a scan
        that created nothing says "No applications added." in words, and a
        scan that never ran renders none of this at all. Those were
        indistinguishable before, and that was the defect Nicole reported
        after four hours of importing.
      */}
      {settled !== null ? (
        <div
          data-testid="gmail-import-report"
          data-outcome={
            reportIsPartial
              ? "partial"
              : reportOutcome(createdTotal, settled.statusUpdates.length, settled.uncertainCount)
          }
          data-partial={reportIsPartial ? "true" : undefined}
          className="flex flex-col gap-2"
        >
          {/*
            LEADING WITH THE STATUS LINE (ticket 085ff79): rendered here,
            ABOVE the headline, only when nothing was created this run and
            there is a status change to lead with -- otherwise this is empty
            and the headline below leads as it always has.
          */}
          {leadWithStatuses ? (
            <ul className="flex flex-col gap-1 text-sm text-muted-foreground">{statusesLine}</ul>
          ) : null}

          {/*
            THE COUNT LINE ENDS AT THE COUNT. Nicole: "Don't want to make the
            app too apologetic." No hedge, no "we think", no apology for
            whatever it got wrong -- the removal below is the answer to that,
            not a sentence.
          */}
          <p className="text-sm font-medium" data-testid="gmail-import-report-headline">
            {reportIsPartial
              ? // NOT a conclusion, because the scan did not reach one. "No
                // applications added." is literally true of a walk that died
                // before its create phase and still reads as "it looked and
                // there was nothing" -- the one reading that is false. This
                // says what happened and leaves the error line above it to say
                // what to do about it.
                "The scan stopped partway. This is only what it got to."
              : createdTotal > 0
                ? `${createdTotal} ${plural(createdTotal, "application")} added.`
                : "No applications added."}
          </p>

          {/*
            "REMOVE ANYTHING YOU DON'T WANT TRACKED" -- her wording, and the
            reason it is not "remove anything we got wrong": a row can be
            perfectly correct and still unwanted, and why she is removing one
            is not this app's business. Shown only while there is something
            to remove.
          */}
          {visibleCreatedCount > 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="gmail-import-report-action">
              Remove anything you don't want tracked.
            </p>
          ) : null}

          <ul
            className="flex flex-col gap-1 text-sm text-muted-foreground"
            data-testid="gmail-import-report-lines"
          >
            {/*
              STATUSES, AND WHICH APPLICATIONS THEY TOUCHED. She said she
              "didnt monitor the statuses section" because she did not know
              to, so this is in the report rather than somewhere she has to
              look. Named outright up to NAME_UPDATED_APPLICATIONS_UP_TO;
              beyond that, counted at a glance with the names one click away
              -- her own "idk what to do if many are updated, that might make
              a mess", answered without losing the names entirely.
            */}
            {/* Already rendered above the headline when `leadWithStatuses` --
                see that block's comment. Same element, one position. */}
            {leadWithStatuses ? null : statusesLine}

            {/* Still waiting on her, and the only thing here that is. Named
                in the report so a question does not sit unnoticed below a
                long list of created rows. */}
            {statusChoices.length > 0 ? (
              <li data-testid="gmail-import-report-line" data-population="choices">
                {statusChoices.length} {plural(statusChoices.length, "email")} need
                {statusChoices.length === 1 ? "s" : ""} you to pick which application{" "}
                {statusChoices.length === 1 ? "it's" : "they're"} about.
              </li>
            ) : null}

            {/*
              ALREADY TRACKED (ticket a3c9527). On the wire since 0022243 and
              read by nothing in apps/web until now, which is why a re-scan
              that recognised every single email reported "Found 0 possible
              applications" -- a perfect result rendered as a broken one.
            */}
            {settled.alreadyTrackedCount > 0 ? (
              <li data-testid="gmail-import-report-line" data-population="already-tracked">
                {settled.alreadyTrackedCount} already on your list.
              </li>
            ) : null}

            {/* A status email that matched an application whose status could
                not legally move (out of a terminal status, say). Silent
                before this -- flagged by 762db9a's review. */}
            {settled.statusUnchangedCount > 0 ? (
              <li data-testid="gmail-import-report-line" data-population="status-unchanged">
                {settled.statusUnchangedCount} status{" "}
                {plural(settled.statusUnchangedCount, "email")} changed nothing.
              </li>
            ) : null}

            {/*
              THE UNCERTAIN POPULATION -- classified, counted, and
              deliberately NOT created (ticket 762db9a). A list she can open
              if she wants, which is exactly what the epic specified: the app
              acts on what it believes, and these are the ones it does not.
            */}
            {settled.uncertainCount > 0 ? (
              <li data-testid="gmail-import-report-line" data-population="uncertain">
                <details data-testid="gmail-import-uncertain">
                  <summary className="cursor-pointer">
                    {settled.uncertainCount} {plural(settled.uncertainCount, "email")}{" "}
                    {settled.uncertainCount === 1 ? "wasn't" : "weren't"} clear enough to add.
                  </summary>
                  <ul className="mt-1 flex flex-col gap-0.5 pl-4">
                    {settled.uncertainRows.map((row) => (
                      <li key={row.id} data-testid="gmail-import-uncertain-item">
                        <span data-role-unknown={row.role === null ? "true" : undefined}>
                          {uncertainLabel(row.company, row.role)}
                        </span>{" "}
                        &middot; {row.sender}
                      </li>
                    ))}
                  </ul>
                </details>
              </li>
            ) : null}

            {/* Ticket c62e5f7's rows, set aside under the old flow and still
                counted by the button's parenthetical. Nothing on this screen
                can un-skip one any more -- this keeps the count accountable
                to a number she can see, which is the whole reason the line
                exists. */}
            {settled.dismissedCount > 0 ? (
              <li data-testid="gmail-import-report-line" data-population="skipped">
                {settled.dismissedCount} you skipped earlier{" "}
                {settled.dismissedCount === 1 ? "isn't" : "aren't"} shown.
              </li>
            ) : null}

            {/*
              HOW MANY EMAILS WERE READ -- the distinction Nicole could not
              make at all. "Nothing to do" and "nothing happened" look
              identical without this number, and she spent four hours unable
              to tell them apart. LAST, because it is the denominator for
              everything above it rather than news of its own.
            */}
            <li data-testid="gmail-import-report-line" data-population="examined">
              {settled.examinedCount === 0
                ? "No emails to read in this window."
                : `${settled.examinedCount} ${plural(settled.examinedCount, "email")} read.`}
            </li>
          </ul>
        </div>
      ) : null}

      {/*
        ==================================================================
        WHAT THE SCAN CREATED, AND THE ONE CLICK THAT REMOVES IT
        ==================================================================

        The output of an inverted import. No Approve button, no Reject
        button, no per-row decision -- these already exist in her tracker,
        and the only thing left to decide is whether she wants to keep them.
      */}
      {createdOrder.length > 0 ? (
        <ul className="flex flex-col gap-2" data-testid="gmail-import-created-list">
          {createdOrder.map((applicationId) => {
            const item = createdById[applicationId];
            if (!item) return null;
            const removal = removals[applicationId] ?? { kind: "idle" };
            const justLanded = justLandedIds.has(applicationId);
            const isLeaving = leavingRowIds.has(applicationId);

            return (
              <li
                key={applicationId}
                data-testid="gmail-import-created-item"
                data-application-id={applicationId}
                data-removal={removal.kind}
                data-landed={justLanded ? "true" : undefined}
                data-leaving={isLeaving ? "true" : undefined}
                className={cn(
                  "flex items-start justify-between gap-3 rounded-md border p-3 text-sm transition-all duration-300 ease-out",
                  // The brief highlight Nicole liked in the prototype. Decays
                  // on its own after LANDED_HIGHLIGHT_MS; nothing to dismiss.
                  justLanded ? "border-emerald-600/60 bg-emerald-600/10" : "border-border/60",
                  // The fade+collapse jsdom cannot see (no layout, no real
                  // transitionend) but a human on a real browser can --
                  // ROW_LEAVE_MS is this file's own promise to match
                  // `duration-300` above.
                  isLeaving && "m-0 max-h-0 overflow-hidden border-0 p-0 opacity-0",
                )}
              >
                <div className="flex flex-col gap-0.5">
                  {/*
                    Ticket a4a782c: an application's role can be UNKNOWN --
                    the classifier was sure of the application and the
                    employer and the email named no title. Shown in words, so
                    the row does not read as "Acme -- " with a value that
                    failed to load. Retitling one is ticket 20429b6, not this.
                  */}
                  <p
                    className="font-medium"
                    data-role-unknown={item.role === null ? "true" : undefined}
                  >
                    {item.company} -- {roleLabel(item.role)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Added as {importStatusLabel(item.status)} &middot; no job posting found, so it
                    can't be scored or tailored yet.
                  </p>
                  {removal.kind === "removed" ? (
                    <p
                      className="text-xs font-medium text-muted-foreground"
                      data-testid="gmail-import-created-status"
                      data-status="removed"
                    >
                      Removed.
                    </p>
                  ) : removal.kind === "error" ? (
                    <p
                      className="text-xs font-medium text-destructive"
                      data-testid="gmail-import-created-status"
                      data-status="error"
                    >
                      {removal.message}
                    </p>
                  ) : null}
                </div>
                {removal.kind === "removed" ? null : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="gmail-import-remove-button"
                    disabled={removal.kind === "removing"}
                    onClick={() => {
                      void handleRemoveCreated(applicationId);
                    }}
                  >
                    {removal.kind === "removing" ? "Removing..." : "Remove"}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}

      {/*
        AMBIGUOUS STATUS EMAILS (ticket 904e7bc) -- "press -> list -> decide
        -> Done", the pattern Nicole already accepted, applied to the one
        question the system genuinely cannot answer: WHICH of several
        applications at this employer is this email about.

        NOTHING HAS HAPPENED TO ANY OF THESE, and the copy says so in those
        words. THIS IS NOT THE APPROVAL GATE TICKET 216a3b6 REMOVED: a choice
        is not a candidate. The gate asked her to confirm a change the system
        was always going to make; this asks her for knowledge the system does
        not have -- which of several applications at one employer the email is
        about. The report above names this population so a question cannot sit
        unnoticed below a long list of created rows.
      */}
      {statusChoices.length > 0 ? (
        <div data-testid="gmail-status-choices" className="flex flex-col gap-2">
          <p className="text-sm text-muted-foreground" data-testid="gmail-status-choices-summary">
            {statusChoices.length} email{statusChoices.length === 1 ? "" : "s"} could be about more
            than one of your applications, so nothing was changed. Which{" "}
            {statusChoices.length === 1 ? "is it" : "are they"} about?
          </p>
          <ul className="flex flex-col gap-2">
            {statusChoices.map((choice) => {
              const decision = choiceDecisions[choice.messageId] ?? { kind: "pending" };
              // "Add it as a new application" goes through the ORDINARY approve
              // path and therefore lands in `choiceAdds`, not here -- so both
              // maps have to be consulted to know whether this choice is
              // finished. Without the second half the buttons would stay live
              // after she had already added a new row, and a candidate click
              // would then get a bare "isn't available anymore" from a server
              // that is right and unhelpful.
              const add = choiceAdds[choice.messageId];
              const settled =
                decision.kind === "picked" ||
                decision.kind === "picked_already" ||
                add?.kind === "added" ||
                add?.kind === "already";
              const busy = decision.kind === "picking" || add?.kind === "adding";
              return (
                <li
                  key={choice.messageId}
                  data-testid="gmail-status-choice"
                  data-decision={decision.kind}
                  className={cn(
                    "rounded-md border p-3 text-sm transition-colors",
                    settled && "border-emerald-600/60 bg-emerald-600/10",
                  )}
                >
                  <p className="font-medium">
                    {applicationLabel(choice.company, choice.role)} &mdash;{" "}
                    {importStatusLabel(choice.status).toLowerCase()}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Email from {choice.sender} · {new Date(choice.receivedAt).toLocaleDateString()}
                  </p>
                  {decision.kind === "picked" ? (
                    <p
                      className="text-xs font-medium text-emerald-700 dark:text-emerald-400"
                      data-testid="gmail-status-choice-result"
                      data-status="updated"
                    >
                      {applicationLabel(decision.company, decision.role)} is now{" "}
                      {importStatusLabel(decision.status)}.
                    </p>
                  ) : decision.kind === "picked_already" ? (
                    <p
                      className="text-xs font-medium text-muted-foreground"
                      data-testid="gmail-status-choice-result"
                      data-status="already"
                    >
                      Already applied.
                    </p>
                  ) : decision.kind === "error" ? (
                    <p
                      className="text-xs font-medium text-destructive"
                      data-testid="gmail-status-choice-result"
                      data-status="error"
                    >
                      {decision.message}
                    </p>
                  ) : busy ? (
                    <p className="text-xs text-muted-foreground">Updating...</p>
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      Nothing has changed yet. Pick the one it's about:
                    </p>
                  )}
                  {settled ? null : (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {choice.candidates.map((candidate) => (
                        <Button
                          key={candidate.applicationId}
                          type="button"
                          size="sm"
                          variant="outline"
                          data-testid="gmail-status-choice-candidate-button"
                          data-application-id={candidate.applicationId}
                          disabled={busy}
                          onClick={() => {
                            void handlePickStatusChoice(choice.messageId, candidate.applicationId);
                          }}
                        >
                          {applicationLabel(candidate.company, candidate.role)}
                          {candidate.currentStatus === null
                            ? ""
                            : ` (${importStatusLabel(candidate.currentStatus)})`}
                        </Button>
                      ))}
                      {/*
                        THE ESCAPE, and it is not a convenience. The candidate
                        list is every application she has at this employer, and
                        for an email naming no job title (42 of the 53
                        unresolved messages on her real import) the right answer
                        is often "none of these -- it is one I never tracked".
                        Before this ticket such an email CREATED a row, so
                        without this the change would have removed her only way
                        to get one, which is the silent-merge direction ticket
                        a4a782c forbids. It reuses the ordinary approve
                        endpoint: the message has created nothing, so it is
                        still an approvable candidate -- and it is a create
                        SHE asked for, which is why ticket 216a3b6's removal
                        of the approval gate left it standing.
                      */}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid="gmail-status-choice-new-button"
                        disabled={busy}
                        onClick={() => {
                          void handleAddFromChoice(choice.messageId);
                        }}
                      >
                        None of these &mdash; add it as a new application
                      </Button>
                    </div>
                  )}
                  {/* The escape's own outcome. Its own line because the
                      escape goes through the approve endpoint, so its
                      success and its failure arrive in `choiceAdds` rather
                      than in `choiceDecisions` -- and a failure with nowhere
                      to render would be a button that silently did nothing.
                      THREE OUTCOMES, NOT TWO: `already` is the server saying
                      the application is already there, which is `ok: true`
                      and is NOT a create. See ChoiceAdd. */}
                  {add?.kind === "added" ? (
                    <p
                      className="text-xs font-medium text-emerald-700 dark:text-emerald-400"
                      data-testid="gmail-status-choice-added"
                      data-status="added"
                    >
                      Added as a new application.
                    </p>
                  ) : add?.kind === "already" ? (
                    <p
                      className="text-xs font-medium text-muted-foreground"
                      data-testid="gmail-status-choice-added"
                      data-status="already"
                    >
                      {add.reason === "already_tracked"
                        ? "Already tracked -- this one's already on your list."
                        : "Already added."}
                    </p>
                  ) : add?.kind === "error" ? (
                    <p
                      className="text-xs font-medium text-destructive"
                      data-testid="gmail-status-choice-added"
                      data-status="error"
                    >
                      {add.message}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {/* Done: puts the result away. Unchanged from ticket e0eaaf8 -- it
          decides nothing and writes nothing, which is why it is safe to
          press at any point, mid-scan included. */}
      {hasResults ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          data-testid="gmail-import-done-button"
          onClick={handleDoneWithImport}
        >
          Done
        </Button>
      ) : null}
    </div>
  );
}
