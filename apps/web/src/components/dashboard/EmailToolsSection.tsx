import {
  type ApplicationStatus,
  type EmailImportCandidateResponse,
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
  getEmailImportPendingCount,
  googleSignInUrl,
  pickEmailStatusUpdate,
  resumeEmailImportScan,
  setEmailImportCandidateDismissed,
  startEmailImportScan,
} from "@/lib/api";
import { roleLabel } from "@/lib/unknownRole";
import { cn } from "@/lib/utils";

/**
 * ONE BUTTON: "Update from email" (ticket 904e7bc, Nicole's decision of
 * 2026-12-22, superseding the two-button design).
 *
 * This file used to carry two buttons -- a real email IMPORT (ticket 0022243)
 * and a fixture STATUS CHECK whose backend did not exist. 904e7bc built the
 * backend and Nicole collapsed the two into one:
 *
 *   > Update from email
 *   > We'll look through your recent email for job applications you've made
 *   > and any updates on ones you're already tracking.
 *
 * (Her approved copy, verbatim, and rendered verbatim below. She chose
 * "Update from email" over "Catch up from email" and "Sync with email".)
 *
 * ==========================================================================
 * WHY ONE BUTTON IS A BETTER DESIGN AND NOT JUST A TIDIER ONE
 * ==========================================================================
 *
 * She spotted the ordering dependency first -- "hopefully somebody does the
 * import work before they do the status update work", because running status
 * first means fewer applications exist and more status emails match nothing.
 * The resolution dissolves the problem instead of solving it: BOTH halves read
 * the same emails. One scan fetches and classifies each message in the window
 * exactly once; what differs is only what happens to the verdict. An email
 * about an application we do not have creates one; an email about one we DO
 * have moves its status. So one pass does both, in the right order, and two
 * buttons would have meant two sets of Gmail fetches and -- at the window
 * boundary -- the risk of paying to classify one message twice.
 *
 * ==========================================================================
 * WHAT THIS COMPONENT RENDERS, AND WHAT IT DOES NOT DECIDE
 * ==========================================================================
 *
 * Four things can come back from a scan, and each has exactly one shape here:
 *
 *  1. STATUS UPDATES ALREADY APPLIED (`statusUpdates`) -- named in the result
 *     line, up to NAME_UPDATED_APPLICATIONS_UP_TO of them, counted beyond it.
 *     These were applied by the server, with no asking, because each matched
 *     exactly one application. Nothing here can approve or undo one.
 *  2. AMBIGUOUS STATUS EMAILS (`statusChoices`) -- a short list of candidate
 *     applications and NOTHING has happened to any of them. She picks; the
 *     pick endpoint applies it. "Approving a change she was always going to
 *     approve is pure friction; approving a CHOICE BETWEEN CANDIDATES is her
 *     supplying knowledge the system does not have."
 *  3. APPLICATIONS TO CREATE (`rows`) -- the import half, unchanged from
 *     ticket 0022243 down to the last data-testid.
 *  4. NOTHING (`no changes`) -- the normal outcome, said plainly.
 *
 * The component chooses no policy of its own. Whether a status change was
 * automatic or ambiguous, whether a transition was legal, and which
 * applications a given email could be about are all decided by apps/api and
 * arrive decided -- see apps/api/src/email/import/status-updates.ts.
 *
 * ==========================================================================
 * APPROVED ROWS LEAVE; SKIPPED ROWS DO NOT (TICKET 8CBE57B)
 * ==========================================================================
 *
 * Nicole, after hand-approving 42 real rows in one sitting: "Maybe they
 * could disappear softly after you approve to make more room... by the end
 * of this, its a massive amount of screen real estate." This REVERSES
 * ticket e0eaaf8's deliberate "the list stays visible after approving, so
 * she can see what she did" -- right at three fake rows, wrong at her real
 * scale, where the thing it protected (seeing what she'd just done) is now
 * a wall between her and the rows she has not decided yet.
 *
 * REJECTING IS DIFFERENT, AND STAYS DIFFERENT, BY HER OWN WORD: "no dont
 * make the skipped ones disappear. they can be left until the user wants to
 * decide." In her model, skipping is not a decision -- it is deferral, "not
 * now" rather than "no" -- so a skipped row keeps its place in the list,
 * marked, so she can come back to it.
 *
 * AND SINCE TICKET C62E5F7 IT IS WRITTEN DOWN. It was not, and that made the
 * paragraph above false in practice: a skip was React state and nothing more,
 * `resetImportState()` cleared it from three call sites INCLUDING the Done
 * button, and the next scan therefore offered every skipped row again as a
 * fresh unmarked candidate. "They can be left until the user wants to decide"
 * shipped as "until she presses Done". So Reject now calls
 * POST .../candidates/:id/dismiss, and un-rejecting calls DELETE on the same
 * path -- both halves, because this control has always been a toggle and a
 * one-way write would leave the screen saying "pending" about a row the
 * server had set aside.
 *
 * THE PENDING COUNT ON THE BUTTON is her own answer to what e0eaaf8's
 * stay-visible behaviour protected: once an approved row is gone, the count
 * is how she knows there is more to do. It has to survive pressing Done and
 * a full page reload with no scan in memory -- "if they do hit done or
 * leave before sorting" -- so it is NOT derived from `rowOrder` (which is
 * empty on a fresh mount); it is read from
 * GET /email-import/pending-count, a new endpoint this ticket added because
 * no existing scan response carries a count scoped any wider than one
 * scan's own messages. See getEmailImportPendingCount (lib/api.ts) and
 * countPendingEmailImportDecisions (apps/api/src/email/import/scan.ts) for
 * the full reasoning, including why it counts a skipped row too -- which
 * used to be true by accident (a skip wrote nothing, so the server could not
 * tell "set aside" from "never looked at") and is now a stated decision:
 * skipping is deferral, so a dismissed row is work she still owes and keeps
 * counting. THE COUNT THEREFORE DOES NOT MOVE WHEN SHE SKIPS, and that is
 * why handleRejectRow touches it in neither direction.
 *
 * ==========================================================================
 * WHY THE GATE (GMAIL_EMAIL_TOOLS_UI_ENABLED, lib/features.ts) STILL STANDS
 * ==========================================================================
 *
 * Its documented retirement condition ("retire this flag for real once
 * 904e7bc ships the status-check button's real backend") is now MET: there is
 * no fixture left behind this gate. It is kept anyway, and that is a
 * deliberate decision rather than an oversight -- flipping it does not merely
 * tidy a flag, it SHIPS this whole section to every real user, and that is
 * Nicole's call to make and not this ticket's. The flag's justification has
 * changed from "this hides an unfinished feature" to "this is the switch that
 * launches a finished one", and it should be retired by whoever decides to
 * launch it.
 *
 * The second gate, `lastSearchRun !== null`, is unchanged and is not this
 * component's concern -- see DashboardPage.tsx's own comment at the call
 * site.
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
 */
const IMPORT_STATUS_LABELS: Record<ApplicationStatus, string> = {
  backlog: "Backlog",
  needs_action: "Needs action",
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
 * a blank (ticket a4a782c). One helper so the result line, the choice list
 * and the create list all name an application the same way. */
function applicationLabel(company: string, role: string | null): string {
  return `${company} -- ${roleLabel(role)}`;
}

/**
 * THE NAMES OF THE UPDATED APPLICATIONS, as one readable fragment -- or a
 * COUNT once there are more than NAME_UPDATED_APPLICATIONS_UP_TO of them.
 *
 * This is Nicole's feedback item 7 (060931e), answered: "lets be specific
 * about which job application is updated when we checked for status updates
 * instead of just saying we updated 1 application. Idk what to do if many are
 * updated, that might make a mess."
 *
 * So: name them when few, count them when many. The threshold is THREE and
 * lives in packages/shared (mirroring apps/api's own constant, where the
 * reasoning is written out) rather than as a literal here -- the number is a
 * product decision about how one line reads, not a rendering detail.
 *
 * The response always carries every name; this function is the only place
 * that decides how many of them to say.
 */
function updatedApplicationsFragment(updates: readonly EmailStatusUpdateResponse[]): string {
  if (updates.length > NAME_UPDATED_APPLICATIONS_UP_TO) {
    return `updated ${updates.length} applications`;
  }
  const names = updates.map((update) => applicationLabel(update.company, update.role));
  if (names.length === 1) return `updated ${names[0]}`;
  // "A, B and C" -- an Oxford-comma-free list, because the names themselves
  // contain commas often enough ("Engineer, Senior") that one more would read
  // as part of a title.
  return `updated ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The three shapes the one-line result can take. Kept as the SAME three
 * values the previous (fixture) status line published through
 * `data-outcome`, because they are the honest vocabulary for this feature and
 * the tests, the copy and Nicole's own reading of it are all built on them. */
type CheckOutcomeKind = "no_changes" | "updated" | "unsure";

interface CheckOutcome {
  kind: CheckOutcomeKind;
  text: string;
}

/**
 * WHAT THE SCAN DID, IN ONE LINE, modelled on the search's own
 * ("Manual search - Dec 16, 2:16 PM - Found 16 new") because it answers the
 * same question and should not invent a second vocabulary for it.
 *
 * "NO CHANGES IS NORMAL" IS THE WHOLE POSTURE HERE, and it survives from the
 * scaffold rounds unchanged: this feature will legitimately find nothing most
 * of the time, and a tracker that silently changes nothing is
 * indistinguishable from a broken one. So "no changes" is stated plainly, and
 * the honest uncertain count is stated with it rather than hidden.
 *
 * ORDER MATTERS. Updates win over the uncertain count: something DID happen,
 * and leading with what could not be read would bury it. An uncertain count
 * with no updates is `unsure` -- still "no changes", with the reason.
 *
 * `statusChoices` deliberately do NOT make this line read as "updated".
 * Nothing has happened to them; the line stays honest and the choices render
 * underneath it as the question they are.
 */
function readableCheckOutcome(
  updates: readonly EmailStatusUpdateResponse[],
  uncertainCount: number,
): CheckOutcome {
  if (updates.length > 0) {
    return { kind: "updated", text: updatedApplicationsFragment(updates) };
  }
  if (uncertainCount > 0) {
    return {
      kind: "unsure",
      text: `no changes (${uncertainCount} email${uncertainCount === 1 ? "" : "s"} couldn't be matched confidently)`,
    };
  }
  return { kind: "no_changes", text: "no changes" };
}

/**
 * ONE ROW'S LOCAL DECISION STATE.
 *
 * "approved" and "rejected" are NOT symmetric, and that asymmetry is
 * deliberate, not an oversight. BOTH now call the network (ticket c62e5f7
 * gave the skip a server write; it used to be local state, which is exactly
 * why a skip did not survive the Done button) -- what differs is
 * REVERSIBILITY. Rejecting is deferral and has an endpoint that undoes it, so
 * it can be freely toggled back to "pending". Approving creates a real
 * application with no corresponding delete on this screen -- un-approve is
 * ticket 1957c32, explicitly deferred by Nicole. So once a row reaches
 * "approving" or "approved", clicking Approve again must do nothing: there is
 * no undo to wire up, not even a fake one.
 *
 * THE OPTIMISM IS ALSO ASYMMETRIC, for the same reason. An approval shows
 * "Adding..." and waits, because it is about to create something and may
 * fail in ways she has to know about. A skip renders "Skipped." IMMEDIATELY
 * and reconciles afterwards: it creates nothing, it is undoable, and a
 * deferral that took a round trip to appear would make the cheapest action on
 * the screen feel like the most expensive one. A failed write reverts the row
 * and says so.
 * (The old scaffold's toggle-approve-off behaviour does not survive this
 * ticket for exactly that reason -- it was explicitly flagged in the
 * scaffold's own comment as "not a settled claim the real feature can
 * un-add," and the real feature can't.)
 */
type RowDecision =
  | { kind: "pending" }
  | { kind: "rejected" }
  | { kind: "approving" }
  | { kind: "approved"; outcome: "created"; status: ApplicationStatus }
  | { kind: "approved"; outcome: "already_tracked" | "already_approved" }
  | { kind: "error"; message: string };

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
 * The skip's own failure copy (ticket c62e5f7). `not_dismissable` is the one
 * code worth its own sentence: it means the row was decided elsewhere (an
 * approval from another tab, or the application it created being deleted)
 * while this screen still showed it as undecided, so "try again" would be
 * wrong advice -- a reload is what shows her the truth.
 */
function dismissFailureMessage(code: string): string {
  switch (code as EmailImportFailureCode) {
    case "not_dismissable":
      return "This one has already been decided somewhere else -- reload to see where it ended up.";
    case "candidate_not_found":
      return "This email isn't available to skip anymore.";
    default:
      return "Couldn't save that skip just now. Try again.";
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

interface ScanProgress {
  uncertainCount: number;
  capped: boolean;
  complete: boolean;
  remaining: number;
  examinedCount: number;
  /** Ticket 904e7bc. Replaced wholesale by each step's response rather than
   * accumulated: the server rebuilds the full picture on every step from
   * stored facts, so the latest response IS the whole answer, and merging
   * would double-count an update that two steps both report. */
  statusUpdates: EmailStatusUpdateResponse[];
  statusChoices: EmailStatusChoiceResponse[];
  /** Ticket c62e5f7's fable review: how many offered-but-skipped candidates
   * this scan recognised and left out of `rows` -- already on the wire
   * (apps/api's store never puts a dismissed row in `rows`), just never
   * rendered. Same "replaced, not merged" reasoning as the two fields
   * above: the server recomputes it from stored facts on every step. */
  dismissedCount: number;
}

type ImportPhase = "idle" | "scanning" | "reconsent" | "error";

/** ONE STATUS CHOICE'S LOCAL STATE (ticket 904e7bc). Mirrors RowDecision's
 * asymmetry for the same reason: picking calls the network and there is no
 * un-pick, so a picked choice is final on this screen. */
type ChoiceDecision =
  | { kind: "pending" }
  | { kind: "picking" }
  | { kind: "picked"; company: string; role: string | null; status: ApplicationStatus }
  | { kind: "picked_already" }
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
 * HOW LONG AN APPROVED ROW STAYS, FULLY VISIBLE, BEFORE IT STARTS TO FADE
 * (ticket 8cbe57b). Long enough to actually read "Added as Applied" -- this
 * is not a cosmetic nicety, it is why this is two timers and not one; see
 * scheduleRowDeparture's own comment.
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

export function EmailToolsSection() {
  // ---- The scan: both halves, one button (ticket 904e7bc) ----

  const [importPhase, setImportPhase] = useState<ImportPhase>("idle");
  const [importErrorMessage, setImportErrorMessage] = useState<string | null>(null);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [candidatesById, setCandidatesById] = useState<
    Record<string, EmailImportCandidateResponse>
  >({});
  // Insertion order, distinct from `candidatesById`'s own key order (which
  // JS doesn't guarantee is stable the way an explicit array is). A row
  // stopping to come back in a later step's `rows` because it's now
  // approved/already-tracked must not make it vanish from here on its
  // own -- removal from THIS array is this file's own decision, made in
  // scheduleRowDeparture, not an accident of the server no longer
  // mentioning it.
  //
  // UNTIL TICKET 8CBE57B, nothing ever removed an id from this array -- "the
  // list stays visible" was the settled rule (e0eaaf8). It no longer is, for
  // approved rows: see this file's module comment, "APPROVED ROWS LEAVE;
  // SKIPPED ROWS DO NOT". A skipped (rejected) row is still never removed.
  const [rowOrder, setRowOrder] = useState<string[]>([]);
  const [decisions, setDecisions] = useState<Record<string, RowDecision>>({});
  /** Per-choice state (ticket 904e7bc). Keyed by the message row id the
   * server reports, the same handle the pick endpoint takes. */
  const [choiceDecisions, setChoiceDecisions] = useState<Record<string, ChoiceDecision>>({});
  /** Approved rows mid-departure (ticket 8cbe57b) -- see scheduleRowDeparture.
   * A row's id is in here for exactly ROW_LEAVE_MS, between the moment it
   * starts fading and the moment it leaves `rowOrder` for good. */
  const [leavingRowIds, setLeavingRowIds] = useState<Set<string>>(new Set());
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

  /** Pending `setTimeout` handles for rows currently leaving (ticket
   * 8cbe57b), keyed by row id so resetImportState and unmount can cancel
   * them -- a timer that fires after Done (or after the whole section has
   * unmounted) must not resurrect state nobody is looking at anymore. */
  const departureTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  /**
   * GUARDS `pendingCount` AGAINST A STALE SERVER READ OVERWRITING A NEWER
   * LOCAL DECREMENT (adversarial review fix, ticket 8cbe57b). Same idiom as
   * `scanGenerationRef` above, applied to the same kind of race: approving a
   * row while a `refreshPendingCount` call is in flight decrements the
   * count locally (she just made that decision; it is not provisional), and
   * without this guard the in-flight read -- which asked the question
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
   * ONE SKIP WRITE IN FLIGHT PER ROW, IN CLICK ORDER (ticket c62e5f7).
   *
   * The Reject button is a toggle and the toggle now writes, so two fast
   * clicks on one row are two opposite writes to the same `dismissed_at`.
   * Both endpoints are idempotent, which makes each write SAFE -- but
   * idempotence says nothing about ORDER, and nothing stops a POST and a
   * DELETE issued in that sequence from reaching the server in the other one.
   * The result would be the quiet divergence this whole ticket exists to
   * remove: the screen saying "pending" about a row the server has set aside,
   * so it never appears again, or saying "Skipped." about one the server
   * still offers.
   *
   * So each row's writes are chained: the next one is not SENT until the
   * previous one has answered. Per row rather than globally, so skipping ten
   * rows quickly still issues ten concurrent requests -- it is only the same
   * row's own history that has to be sequential.
   *
   * Rejections are swallowed into the chain (`.catch`) because the chain's
   * only job is ordering; the failure itself is handled by the handler that
   * owns the request, which is also the only thing that touches state.
   */
  const dismissChainRef = useRef<Map<string, Promise<void>>>(new Map());

  /**
   * GUARDS ONE ROW'S DECISION STATE against a resolved skip-write landing
   * after it has stopped being relevant -- the same idiom as
   * `pendingCountGenerationRef`, keyed by row.
   *
   * Bumped before each write is queued, so only the LATEST click for a row
   * may write state. `resetImportState` CLEARS the map rather than bumping
   * it, which supersedes everything in flight at once: a missing entry can
   * never match a captured generation, so a write answering after Done
   * cannot re-add an error for a row nobody is looking at.
   */
  const dismissGenerationsRef = useRef<Map<string, number>>(new Map());

  function clearRowDepartures() {
    for (const timer of departureTimersRef.current.values()) clearTimeout(timer);
    departureTimersRef.current.clear();
    setLeavingRowIds(new Set());
  }

  function resetImportState() {
    scanGenerationRef.current += 1;
    setImportPhase("idle");
    setImportErrorMessage(null);
    setProgress(null);
    setCandidatesById({});
    setRowOrder([]);
    setDecisions({});
    setChoiceDecisions({});
    clearRowDepartures();
    // Supersedes every skip write still in flight -- see the ref's comment.
    // The WRITES THEMSELVES ARE NOT CANCELLED, and must not be: the whole
    // point of this ticket is that a skip outlives this screen's state, so a
    // dismissal already on its way to the server is exactly what Done is
    // supposed to leave behind.
    dismissGenerationsRef.current.clear();
  }

  /**
   * ONE ROW'S SOFT DEPARTURE (ticket 8cbe57b, Nicole's phrase: "disappear
   * softly"). Two timers, not one, because a row that starts fading the
   * INSTANT it is marked approved never visibly fades at all -- there is no
   * prior frame at full opacity for a browser to transition from, so the
   * first (and only) paint would already be the end state. So: stay exactly
   * as rendered today (full opacity, "Added as Applied", the badge) for
   * ROW_SETTLE_MS -- long enough to actually read it -- THEN start the
   * fade/collapse (`leavingRowIds`, which this file's CSS keys its
   * `duration-300` transition on) for ROW_LEAVE_MS, and only then leave
   * `rowOrder` for good.
   *
   * Idempotent against being called twice for the same id (it is only ever
   * called once per id in practice, from handleApproveRow's single success
   * path, but a guard here is cheaper than relitigating that invariant
   * every time this file changes).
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
        setRowOrder((previous) => previous.filter((rowId) => rowId !== id));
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
   * were the result land would make the check compare the ref to itself
   * and never catch anything. Capturing it here is what lets a local
   * decrement (handleApproveRow bumps the same ref) made WHILE this request
   * is in flight mark this exact response stale by the time it resolves.
   */
  async function refreshPendingCount() {
    pendingCountGenerationRef.current += 1;
    const generation = pendingCountGenerationRef.current;
    const result = await getEmailImportPendingCount();
    if (pendingCountGenerationRef.current !== generation) return; // superseded
    if (result.ok) setPendingCount(result.pendingCount);
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: mount-only read of the pending count, and mount-only teardown of the stepping loop and any in-flight row departures.
  useEffect(() => {
    void refreshPendingCount();
    return () => {
      // Stop any in-flight stepping loop from touching state after unmount.
      scanGenerationRef.current += 1;
      clearRowDepartures();
    };
  }, []);

  function applyStepResponse(data: {
    rows: EmailImportCandidateResponse[];
    uncertainCount: number;
    capped: boolean;
    complete: boolean;
    remaining: number;
    examinedCount: number;
    statusUpdates: EmailStatusUpdateResponse[];
    statusChoices: EmailStatusChoiceResponse[];
    dismissedCount: number;
  }) {
    if (data.rows.length > 0) {
      setCandidatesById((previous) => {
        const next = { ...previous };
        for (const row of data.rows) next[row.id] = row;
        return next;
      });
      setRowOrder((previous) => {
        const seen = new Set(previous);
        const added = data.rows.map((row) => row.id).filter((id) => !seen.has(id));
        return added.length === 0 ? previous : [...previous, ...added];
      });
    }
    setProgress({
      uncertainCount: data.uncertainCount,
      capped: data.capped,
      complete: data.complete,
      remaining: data.remaining,
      examinedCount: data.examinedCount,
      // REPLACED, NOT MERGED. The server recomputes both of these from stored
      // facts on every step over the whole scan, so the newest response is
      // already the complete picture -- accumulating would report one update
      // twice the moment a second step re-reported it, which is exactly the
      // double-count `status_applied_at` exists to make impossible
      // server-side.
      statusUpdates: data.statusUpdates,
      statusChoices: data.statusChoices,
      dismissedCount: data.dismissedCount,
    });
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
   * `scan_already_running` (409) is swallowed completely -- no error
   * banner, no state change beyond returning the button to a clickable
   * state. The two ways this fires are a user action, not a server
   * complaint: a double-click before React's own `disabled` commits (the
   * dispatch ticket's own example), or this loop's own next step racing a
   * second click that slipped through. Either way there is nothing to
   * tell the user that "couldn't check your inbox" wouldn't be a lie
   * about.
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
        if (result.code === "scan_already_running") {
          // `hasFoundAnything` is derived from `progress`/`rowOrder`, not
          // from `importPhase` -- so returning to "idle" here never hides
          // results a previous step already rendered.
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
    setImportErrorMessage(null);
    setProgress(null);
    setCandidatesById({});
    setRowOrder([]);
    setDecisions({});
    setChoiceDecisions({});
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
   * rounds (ticket 260d8e7) and is the reason this is not simply
   * `handleStartImportScan`: once a settled result is on screen, the button
   * puts it away rather than paying for a second scan she did not ask for.
   *
   * Collapsing IS "Done" -- the same resetImportState, not a second kind of
   * hiding. The scaffold needed `collapsed` as a phase distinct from `idle`
   * only because it had a fixed rotation that a collapse must not advance;
   * with a real scan there is no rotation to desync, so a click from a
   * collapsed state is simply a fresh scan, which is what it always meant.
   *
   * A click during `reconsent` or `error` RETRIES rather than collapsing:
   * there is no result to put away, and "try again" is the only thing that
   * button can usefully mean in those states.
   */
  function handleUpdateFromEmailClick() {
    // `hasFoundAnything` itself is derived further down, after the handlers;
    // spelled out here rather than hoisting the whole derivation past them,
    // and kept as one expression so there is no second definition of "there
    // is something on screen".
    const showingResults = rowOrder.length > 0 || progress !== null;
    if (importPhase === "idle" && showingResults) {
      resetImportState();
      return;
    }
    handleStartImportScan();
  }

  async function handlePickStatusChoice(messageId: string, applicationId: string) {
    const current = choiceDecisions[messageId]?.kind ?? "pending";
    // No un-pick, for exactly RowDecision's reason: the pick writes a status
    // event server-side and there is no endpoint that takes one back.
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

    // THE PENDING COUNT MUST DROP HERE TOO (adversarial review fix, ticket
    // 8cbe57b). The server's count is `rows.length + statusChoices.length`,
    // and picking (`updated: true`) or being told it is already resolved
    // (`updated: false`/`already_applied`) both mean this message's
    // `status_applied_at` is now set, which is exactly what removes it from
    // `statusChoices` server-side. Before this fix she could resolve every
    // ambiguous choice on screen and the button would still read its
    // original count until her next reload or scan. Same generation guard
    // as handleApproveRow's own decrement, and for the identical reason: a
    // `refreshPendingCount` read dispatched before this pick must not land
    // afterward and undo it.
    pendingCountGenerationRef.current += 1;
    setPendingCount((previous) => (previous === null ? previous : Math.max(0, previous - 1)));
  }

  async function handleApproveRow(id: string) {
    const current = decisions[id]?.kind ?? "pending";
    if (current === "approving" || current === "approved") return; // no un-approve; see RowDecision's doc comment.

    setDecisions((previous) => ({ ...previous, [id]: { kind: "approving" } }));
    const result = await approveEmailImportCandidate(id);

    if (!result.ok) {
      if (result.code === "scan_already_running") {
        // Swallowed here too, same reasoning as the scan loop: a race, not
        // a user-facing failure. The row just goes back to pending so the
        // click can be retried.
        setDecisions((previous) => ({ ...previous, [id]: { kind: "pending" } }));
        return;
      }
      setDecisions((previous) => ({
        ...previous,
        [id]: { kind: "error", message: approveFailureMessage(result.code) },
      }));
      return;
    }

    if (result.created) {
      setDecisions((previous) => ({
        ...previous,
        [id]: { kind: "approved", outcome: "created", status: result.status },
      }));
    } else {
      setDecisions((previous) => ({
        ...previous,
        [id]: { kind: "approved", outcome: result.reason },
      }));
    }

    // THE ROW LEAVES (ticket 8cbe57b: "disappear softly after you
    // approve"), whichever success outcome this was -- created, already
    // tracked, or already approved all read the same to her: this one is
    // handled, so it stops taking up room. Rejecting does NOT do this; see
    // handleRejectRow and this file's module comment.
    scheduleRowDeparture(id);
    // Decremented locally rather than re-read from the server: the decision
    // that removes this row from "pending" just happened on THIS request,
    // and a round trip to confirm what this response already proved would
    // only buy a chance to show a stale number in between. Floored at 0
    // rather than trusting the arithmetic blindly -- `pendingCount` can be
    // `null` (never successfully read) or, in principle, stale relative to
    // a second device's approvals; this call is never the one that invents
    // a negative number on screen.
    //
    // BUMPS pendingCountGenerationRef (adversarial review fix, ticket
    // 8cbe57b): this decrement is a real decision that just happened and
    // must win over anything already in flight -- a `refreshPendingCount`
    // read that was dispatched before this moment answers a question asked
    // before she acted, and must not land afterward and overwrite this
    // with the older number.
    pendingCountGenerationRef.current += 1;
    setPendingCount((previous) => (previous === null ? previous : Math.max(0, previous - 1)));
  }

  /**
   * SKIP ONE ROW, OR PUT IT BACK (ticket c62e5f7).
   *
   * OPTIMISTIC, DELIBERATELY. "Skipped." appears on the click, before the
   * write is answered, because the alternative -- an "Adding..."-style
   * in-flight state on the cheapest, fully undoable action on the screen --
   * would make deferring feel more expensive than deciding. A failed write
   * reverts to an error on the row, so she is never left believing a skip was
   * saved when it was not.
   *
   * THE COUNT IS NOT TOUCHED, in either direction, and that is this ticket's
   * answered design question rather than an omission: a dismissed row STILL
   * COUNTS as pending, because skipping is deferral and the work is still
   * hers. See countPendingEmailImportDecisions in apps/api.
   */
  function handleRejectRow(id: string) {
    const current = decisions[id]?.kind ?? "pending";
    if (current === "approving" || current === "approved") return; // no un-approve.
    const dismissed = current !== "rejected";

    setDecisions((previous) => ({
      ...previous,
      [id]: dismissed ? { kind: "rejected" } : { kind: "pending" },
    }));

    const generation = (dismissGenerationsRef.current.get(id) ?? 0) + 1;
    dismissGenerationsRef.current.set(id, generation);

    const queued = (dismissChainRef.current.get(id) ?? Promise.resolve()).then(async () => {
      const result = await setEmailImportCandidateDismissed(id, dismissed);
      // A later click on this row (or Done) has superseded this write. Its
      // effect on the server still stands -- the chain made sure the newer
      // write goes out after it -- but it has no business touching state.
      if (dismissGenerationsRef.current.get(id) !== generation) return;
      if (!result.ok) {
        setDecisions((previous) => ({
          ...previous,
          [id]: { kind: "error", message: dismissFailureMessage(result.code) },
        }));
      }
    });
    dismissChainRef.current.set(
      id,
      queued.catch(() => {}),
    );
  }

  const scanning = importPhase === "scanning";
  const hasFoundAnything = rowOrder.length > 0 || progress !== null;
  /**
   * THE BUTTON'S PARENTHETICAL (ticket 8cbe57b), Nicole's own format:
   * "Update from email (39)". Empty string -- not "(0)" -- for both a
   * confirmed zero and an unread count (`null`, before the mount fetch
   * resolves or if it failed): neither is a number worth printing, and the
   * acceptance criterion is explicit that zero reads as no parenthetical at
   * all, not as a different number from "unknown".
   */
  const pendingCountLabel = pendingCount !== null && pendingCount > 0 ? ` (${pendingCount})` : "";
  /** The settled result line: only once the walk has STOPPED, so the count it
   * names cannot be a half-walked one. A scan still stepping shows its own
   * in-flight line further down instead. */
  const checkOutcome =
    !scanning && progress !== null
      ? readableCheckOutcome(progress.statusUpdates, progress.uncertainCount)
      : null;
  const statusChoices = progress?.statusChoices ?? [];

  return (
    <div data-testid="email-tools-section" className="flex flex-col gap-4">
      {/*
        ONE BUTTON. The helper text Nicole approved verbatim (ticket 904e7bc)
        used to render permanently underneath it; ticket 9f87110 moved it
        into a hover/focus tooltip instead -- her own words: "i envisioned it
        being a hover helper, instead of in the dashboard. just for
        declutter". The copy itself is unchanged and still hers -- see this
        file's header for the full decision on the button and its label.
      */}
      <div className="flex flex-col items-start gap-1">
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
      </div>

      {checkOutcome !== null ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="gmail-check-status-line"
          data-outcome={checkOutcome.kind}
        >
          Checked just now · {checkOutcome.text}
        </p>
      ) : null}

      {/* The FIRST step is still in flight and nothing has arrived yet --
          the only state with no results to show underneath it. */}
      {scanning && !hasFoundAnything ? (
        <p
          className="flex items-center gap-2 text-sm font-medium"
          data-testid="gmail-import-scanning"
          // biome-ignore lint/a11y/useSemanticElements: async-status live region, same posture as the check section above.
          role="status"
        >
          <span
            aria-hidden="true"
            className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
          />
          Scanning your inbox for applications...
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
        AMBIGUOUS STATUS EMAILS (ticket 904e7bc) -- "press -> list -> decide
        -> Done", the pattern Nicole already accepted, applied to the one
        question the system genuinely cannot answer: WHICH of several
        applications at this employer is this email about.

        NOTHING HAS HAPPENED TO ANY OF THESE, and the copy says so in those
        words. Rendered as its own block above the create list rather than
        inside it, because a choice is not a candidate: there is no Approve
        and no Reject here, only the applications themselves and an escape.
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
              // path and therefore lands in `decisions`, not here -- so both
              // maps have to be consulted to know whether this choice is
              // finished. Without the second half the buttons would stay live
              // after she had already added a new row, and a candidate click
              // would then get a bare "isn't available anymore" from a server
              // that is right and unhelpful.
              const rowDecision = decisions[choice.messageId];
              const settled =
                decision.kind === "picked" ||
                decision.kind === "picked_already" ||
                rowDecision?.kind === "approved";
              const busy = decision.kind === "picking" || rowDecision?.kind === "approving";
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
                        still an approvable candidate.
                      */}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid="gmail-status-choice-new-button"
                        disabled={busy}
                        onClick={() => {
                          void handleApproveRow(choice.messageId);
                        }}
                      >
                        None of these &mdash; add it as a new application
                      </Button>
                    </div>
                  )}
                  {/* The escape's own outcome. Its own line because the
                      escape goes through the approve endpoint, so its
                      success and its failure arrive in `decisions` rather
                      than in `choiceDecisions` -- and a failure with nowhere
                      to render would be a button that silently did nothing. */}
                  {rowDecision?.kind === "approved" ? (
                    <p
                      className="text-xs font-medium text-emerald-700 dark:text-emerald-400"
                      data-testid="gmail-status-choice-added"
                      data-status="added"
                    >
                      Added as a new application.
                    </p>
                  ) : rowDecision?.kind === "error" ? (
                    <p
                      className="text-xs font-medium text-destructive"
                      data-testid="gmail-status-choice-added"
                      data-status="error"
                    >
                      {rowDecision.message}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {/* RESULTS: visible from the moment the first step answers, even if
          more steps are still running in the background -- "do not block
          the dashboard" means triage can start before the whole mailbox
          has been walked, not only once it's finished. */}
      {hasFoundAnything ? (
        <div data-testid="gmail-import-found" className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground" data-testid="gmail-import-found-summary">
            Found {rowOrder.length} possible application
            {rowOrder.length === 1 ? "" : "s"} in your inbox.{" "}
            {progress ? (
              <>
                {progress.uncertainCount} other email
                {progress.uncertainCount === 1 ? "" : "s"} looked related but couldn't be matched
                confidently, so nothing was created for{" "}
                {progress.uncertainCount === 1 ? "it" : "them"}.
              </>
            ) : null}
            {/* Ticket c62e5f7's fable review: a skip stays counted as
                pending (comment #1's ruling, not re-litigated here), so
                without this sentence the "Update from email" button can
                read a pending count this panel's own numbers don't add up
                to -- "Found 0" with nothing on screen to say why. This
                makes the count accountable, not actionable: there is
                still no way to un-skip one from here, on purpose. */}
            {progress && progress.dismissedCount > 0 ? (
              <>
                {" "}
                {progress.dismissedCount} you skipped earlier{" "}
                {progress.dismissedCount === 1 ? "isn't" : "aren't"} shown.
              </>
            ) : null}
          </p>

          {/* Still stepping, with results already on screen -- the honest
              "there is more" state ticket 0022243's acceptance criteria
              asks for, for BOTH ongoing progress and a `capped` listing
              page. */}
          {scanning ? (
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
              {progress?.examinedCount === 1 ? "" : "s"} read so far.
            </p>
          ) : null}
          {progress?.capped ? (
            <p className="text-sm text-muted-foreground" data-testid="gmail-import-capped-note">
              There's more mail in this window than one pass could check -- keep this open and it'll
              keep going.
            </p>
          ) : null}

          <ul className="flex flex-col gap-2">
            {rowOrder.map((id) => {
              const item = candidatesById[id];
              if (!item) return null;
              const decision = decisions[id] ?? { kind: "pending" };
              const isApproved = decision.kind === "approved";
              const isRejected = decision.kind === "rejected";
              const isApproving = decision.kind === "approving";
              const dataDecision = isApproved
                ? "approved"
                : isRejected
                  ? "rejected"
                  : isApproving
                    ? "approving"
                    : decision.kind === "error"
                      ? "error"
                      : "pending";
              // THE SOFT DEPARTURE ITSELF (ticket 8cbe57b). `isLeaving` is
              // only ever true for an APPROVED row (scheduleRowDeparture is
              // only ever called from the approve success path) -- a
              // rejected/skipped row never gets here because Nicole's own
              // decision on this ticket is that skipping is deferral, not a
              // decision, and keeps its place in the list. It leaves the list
              // only by not being OFFERED by the next scan (ticket c62e5f7),
              // which is the server's doing and happens between sessions, not
              // under her cursor.
              const isLeaving = leavingRowIds.has(id);

              return (
                <li
                  key={id}
                  data-testid="gmail-import-found-item"
                  data-decision={dataDecision}
                  data-leaving={isLeaving ? "true" : undefined}
                  className={cn(
                    "rounded-md border p-3 text-sm transition-all duration-300 ease-out",
                    isApproved && "border-emerald-600/60 bg-emerald-600/10",
                    isRejected && "border-border/50 bg-muted/40 opacity-60",
                    // The fade+collapse jsdom cannot see (no layout, no real
                    // transitionend) but a human on a real browser can --
                    // ROW_LEAVE_MS is this file's own promise to match
                    // `duration-300` above.
                    isLeaving && "m-0 max-h-0 overflow-hidden border-0 p-0 opacity-0",
                  )}
                >
                  <div className="flex items-center gap-2">
                    {/*
                      Ticket a4a782c: a candidate's role can be UNKNOWN -- the
                      classifier was sure of the application and the employer
                      and the email named no title. Shown in words, so the row
                      she is about to approve does not read as "Acme -- " with
                      a value that failed to load.
                    */}
                    <p
                      className="font-medium"
                      data-role-unknown={item.role === null ? "true" : undefined}
                    >
                      {item.company} -- {roleLabel(item.role)}
                    </p>
                    {isApproved && decision.outcome === "created" ? (
                      // THE VISIBLE DISTINCTION c7015f7/ed55128 require: an
                      // imported application has no job posting (approving
                      // never attaches one -- see approveEmailImportCandidate
                      // in apps/api), so it can't be scored or tailored
                      // until one is found for it some other way. This is
                      // a fact about what THIS endpoint just did, not a
                      // test of `origin` -- ed55128's rule is that
                      // capability reads come from the application_postings
                      // join, never from origin, and that rule is honoured
                      // here by never reading origin at all for this
                      // decision.
                      <span
                        data-testid="gmail-import-badge"
                        className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-xs font-semibold text-secondary-foreground"
                      >
                        Imported
                      </span>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Email from {item.sender} · {new Date(item.receivedAt).toLocaleDateString()}
                  </p>
                  {decision.kind === "pending" || decision.kind === "rejected" ? (
                    decision.kind === "rejected" ? (
                      <p
                        className="text-xs font-medium text-muted-foreground"
                        data-testid="gmail-import-item-status"
                        data-status="skipped"
                      >
                        Skipped.
                      </p>
                    ) : (
                      <p className="text-xs text-muted-foreground">
                        Would be added as: {importStatusLabel(item.suggestedStatus)}
                      </p>
                    )
                  ) : isApproving ? (
                    <p className="text-xs text-muted-foreground">Adding...</p>
                  ) : isApproved && decision.outcome === "created" ? (
                    <>
                      <p
                        className="text-xs font-medium text-emerald-700 dark:text-emerald-400"
                        data-testid="gmail-import-item-status"
                        data-status="added"
                      >
                        Added as {importStatusLabel(decision.status)}.
                      </p>
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid="gmail-import-badge-caption"
                      >
                        No job posting found -- can't be scored or tailored yet.
                      </p>
                    </>
                  ) : isApproved ? (
                    <p
                      className="text-xs font-medium text-muted-foreground"
                      data-testid="gmail-import-item-status"
                      data-status="duplicate"
                    >
                      {decision.outcome === "already_tracked"
                        ? "Already tracked -- this one's already on your list."
                        : "Already added."}
                    </p>
                  ) : (
                    <p
                      className="text-xs font-medium text-destructive"
                      data-testid="gmail-import-item-status"
                      data-status="error"
                    >
                      {decision.kind === "error" ? decision.message : null}
                    </p>
                  )}
                  <div className="mt-2 flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={isApproved ? "default" : "outline"}
                      data-testid="gmail-import-approve-button"
                      aria-pressed={isApproved}
                      disabled={isApproving || isApproved}
                      onClick={() => {
                        void handleApproveRow(id);
                      }}
                    >
                      Approve
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={isRejected ? "default" : "outline"}
                      data-testid="gmail-import-reject-button"
                      aria-pressed={isRejected}
                      disabled={isApproving || isApproved}
                      onClick={() => handleRejectRow(id)}
                    >
                      Reject
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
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
        </div>
      ) : null}
    </div>
  );
}
