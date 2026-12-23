import {
  type ApplicationStatus,
  type EmailImportCandidateResponse,
  type EmailStatusChoiceResponse,
  type EmailStatusUpdateResponse,
  NAME_UPDATED_APPLICATIONS_UP_TO,
} from "@friendly-job-finder/shared";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  type EmailImportFailureCode,
  type EmailImportScanResult,
  approveEmailImportCandidate,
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
 * deliberate, not an oversight: rejecting never calls the network (there is
 * no reject/skip endpoint -- a reject is purely "don't show me this as
 * pending anymore," client-side only), so it can be freely toggled back to
 * "pending". Approving calls POST .../approve, which creates a real
 * application server-side with no corresponding delete -- un-approve is
 * ticket 1957c32, explicitly deferred by Nicole and out of THIS ticket's
 * scope. So once a row reaches "approving" or "approved", clicking Approve
 * again must do nothing: there is no undo to wire up, not even a fake one.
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

export function EmailToolsSection() {
  // ---- The scan: both halves, one button (ticket 904e7bc) ----

  const [importPhase, setImportPhase] = useState<ImportPhase>("idle");
  const [importErrorMessage, setImportErrorMessage] = useState<string | null>(null);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [candidatesById, setCandidatesById] = useState<
    Record<string, EmailImportCandidateResponse>
  >({});
  // Insertion order, distinct from `candidatesById`'s own key order (which
  // JS doesn't guarantee is stable the way an explicit array is) -- and
  // never pruned mid-session, including for a row that stops coming back
  // in later steps' `rows` because it's now approved/already-tracked. The
  // settled rule is "the list stays visible" -- a row leaving the server's
  // own `rows` array the moment it's approved must not make it vanish from
  // this screen.
  const [rowOrder, setRowOrder] = useState<string[]>([]);
  const [decisions, setDecisions] = useState<Record<string, RowDecision>>({});
  /** Per-choice state (ticket 904e7bc). Keyed by the message row id the
   * server reports, the same handle the pick endpoint takes. */
  const [choiceDecisions, setChoiceDecisions] = useState<Record<string, ChoiceDecision>>({});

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

  function resetImportState() {
    scanGenerationRef.current += 1;
    setImportPhase("idle");
    setImportErrorMessage(null);
    setProgress(null);
    setCandidatesById({});
    setRowOrder([]);
    setDecisions({});
    setChoiceDecisions({});
  }

  useEffect(() => {
    return () => {
      // Stop any in-flight stepping loop from touching state after unmount.
      scanGenerationRef.current += 1;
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

    setChoiceDecisions((previous) => {
      if (!result.ok) {
        return {
          ...previous,
          [messageId]: { kind: "error", message: pickFailureMessage(result.code) },
        };
      }
      if (!result.updated) {
        return { ...previous, [messageId]: { kind: "picked_already" } };
      }
      return {
        ...previous,
        [messageId]: {
          kind: "picked",
          company: result.company,
          role: result.role,
          status: result.status,
        },
      };
    });
  }

  async function handleApproveRow(id: string) {
    const current = decisions[id]?.kind ?? "pending";
    if (current === "approving" || current === "approved") return; // no un-approve; see RowDecision's doc comment.

    setDecisions((previous) => ({ ...previous, [id]: { kind: "approving" } }));
    const result = await approveEmailImportCandidate(id);

    setDecisions((previous) => {
      if (!result.ok) {
        if (result.code === "scan_already_running") {
          // Swallowed here too, same reasoning as the scan loop: a race,
          // not a user-facing failure. The row just goes back to pending
          // so the click can be retried.
          return { ...previous, [id]: { kind: "pending" } };
        }
        return {
          ...previous,
          [id]: { kind: "error", message: approveFailureMessage(result.code) },
        };
      }
      if (result.created) {
        return {
          ...previous,
          [id]: { kind: "approved", outcome: "created", status: result.status },
        };
      }
      return { ...previous, [id]: { kind: "approved", outcome: result.reason } };
    });
  }

  function handleRejectRow(id: string) {
    setDecisions((previous) => {
      const decision = previous[id];
      if (decision?.kind === "approving" || decision?.kind === "approved") return previous; // no un-approve.
      return {
        ...previous,
        [id]: decision?.kind === "rejected" ? { kind: "pending" } : { kind: "rejected" },
      };
    });
  }

  const scanning = importPhase === "scanning";
  const hasFoundAnything = rowOrder.length > 0 || progress !== null;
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
        ONE BUTTON, and the helper text Nicole approved verbatim underneath it
        (ticket 904e7bc). The copy is the deliverable here as much as the
        behaviour is -- see this file's header for the full decision.
      */}
      <div className="flex flex-col items-start gap-1">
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
          {scanning ? "Checking your email..." : "Update from email"}
        </Button>
        <p className="text-sm text-muted-foreground" data-testid="gmail-email-update-helper">
          We'll look through your recent email for job applications you've made and any updates on
          ones you're already tracking.
        </p>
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

              return (
                <li
                  key={id}
                  data-testid="gmail-import-found-item"
                  data-decision={dataDecision}
                  className={cn(
                    "rounded-md border p-3 text-sm transition-colors",
                    isApproved && "border-emerald-600/60 bg-emerald-600/10",
                    isRejected && "border-border/50 bg-muted/40 opacity-60",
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
