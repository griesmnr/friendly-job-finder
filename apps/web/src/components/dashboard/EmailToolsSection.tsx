import type { ApplicationStatus, EmailImportCandidateResponse } from "@friendly-job-finder/shared";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  type EmailImportFailureCode,
  type EmailImportScanResult,
  approveEmailImportCandidate,
  googleSignInUrl,
  resumeEmailImportScan,
  startEmailImportScan,
} from "@/lib/api";
import { roleLabel } from "@/lib/unknownRole";
import { cn } from "@/lib/utils";

/**
 * TICKET 0022243 -- this file renamed from GmailScaffoldSection.tsx and its
 * import half went from a hard-coded fixture to the real
 * apps/api/src/email/import/routes.ts endpoints. The status-check half
 * (CHECK_OUTCOMES etc. below) did NOT: 904e7bc, the ticket that would make
 * "Update job statuses from email" real, is explicitly out of this
 * ticket's scope, so that button is still exactly the scaffold ticket
 * bc73c22 built -- same fixed rotation, same setTimeout, same honest
 * "no_changes first" ordering. See that section's own comment further
 * down for the unchanged reasoning.
 *
 * ==========================================================================
 * WHY THE GATE (GMAIL_UI_SCAFFOLD_ENABLED, lib/features.ts) STAYS, RENAMED
 * ==========================================================================
 *
 * The ticket's instruction was explicit: don't leave a flag NAMED
 * "scaffold" gating a SHIPPED feature. Two ways to satisfy that were on
 * the table -- retire the flag outright, or keep a flag with an honest
 * name. Retiring it was rejected: this section still contains one
 * genuinely-unfinished sibling (the status-check button above), and
 * shipping that fixture to every real user the moment this ticket merges
 * would be worse than the thing the instruction is warning against. Two
 * independent flags (one per button) was also on the table and rejected as
 * unrequested scope growth -- nothing about the settled design calls for
 * the two buttons to be independently gated, and the dispatch ticket asks
 * for scope discipline, not a new axis of control Nicole never asked for.
 *
 * So: ONE flag remains, renamed GMAIL_EMAIL_TOOLS_UI_ENABLED (lib/features.ts),
 * gating this whole section exactly as GMAIL_UI_SCAFFOLD_ENABLED did --
 * still `false` as the committed default, with Nicole's working copy
 * flipping it to `true` so she sees the real import flow the moment this
 * lands (her note on the ticket). What changed is what the flag MEANS: not
 * "this is a UI preview with no backend," but "this section still carries
 * an unfinished sibling feature." Retire it for real once 904e7bc ships
 * the status-check button's real backend -- at that point every button
 * behind this gate is real and the gate has nothing left to justify it.
 *
 * The second gate, `lastSearchRun !== null`, is unchanged and is not this
 * component's concern -- see DashboardPage.tsx's own comment at the call
 * site.
 */

type CheckOutcome =
  | { kind: "no_changes" }
  | { kind: "updated"; company: string; role: string; newStatusLabel: string }
  | { kind: "unsure"; unmatchedCount: number };

/**
 * Fixed rotation, not random: a scaffold used for UX review has to be
 * deterministic so the same click always shows the same next state, and so
 * a test can assert on it. "no_changes" first on purpose -- 904e7bc says
 * plainly that is what the real check will find most of the time.
 */
const CHECK_OUTCOMES: readonly CheckOutcome[] = [
  { kind: "no_changes" },
  { kind: "updated", company: "Vercel", role: "Platform Engineer", newStatusLabel: "Heard back" },
  { kind: "unsure", unmatchedCount: 1 },
];

/** Purely cosmetic delay so the spinner state is actually visible to a human looking at this page. */
const FAKE_DELAY_MS = 700;

function readableCheckOutcome(outcome: CheckOutcome): string {
  switch (outcome.kind) {
    case "no_changes":
      return "no changes";
    case "updated":
      return "updated 1 application";
    case "unsure":
      return `no changes (${outcome.unmatchedCount} email${outcome.unmatchedCount === 1 ? "" : "s"} couldn't be matched confidently)`;
  }
}

/**
 * "collapsed" is its own phase, distinct from "idle", even though the two
 * render identically (buttons only, nothing else) -- see ticket 260d8e7's
 * full reasoning, carried over unchanged from the scaffold.
 */
type CheckPhase = "idle" | "checking" | "checked" | "collapsed";

/** Server-chosen status labels this section ever has to show -- today
 * exactly the two values apps/api's statusForCategory can return. Not the
 * full nine-status map DashboardPage's STATUS_META owns, on purpose: that
 * map is private to DashboardPage, and this section needs only these two. */
const IMPORT_STATUS_LABELS: Partial<Record<ApplicationStatus, string>> = {
  applied: "Applied",
  rejected: "Rejected",
};

function importStatusLabel(status: ApplicationStatus): string {
  return IMPORT_STATUS_LABELS[status] ?? status;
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
}

type ImportPhase = "idle" | "scanning" | "reconsent" | "error";

export function EmailToolsSection() {
  // ---- Status-check sub-section (previews ticket 904e7bc; UNCHANGED) ----
  const [checkPhase, setCheckPhase] = useState<CheckPhase>("idle");
  const [checkOutcomeIndex, setCheckOutcomeIndex] = useState<number | null>(null);
  const nextOutcomeIndexRef = useRef(0);
  const checkTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (checkTimerRef.current !== undefined) clearTimeout(checkTimerRef.current);
    };
  }, []);

  function runCheck() {
    if (checkTimerRef.current !== undefined) clearTimeout(checkTimerRef.current);
    setCheckPhase("checking");
    checkTimerRef.current = setTimeout(() => {
      const index = nextOutcomeIndexRef.current;
      nextOutcomeIndexRef.current = (index + 1) % CHECK_OUTCOMES.length;
      setCheckOutcomeIndex(index);
      setCheckPhase("checked");
    }, FAKE_DELAY_MS);
  }

  function handleCheckButtonClick() {
    if (checkPhase === "checked") {
      setCheckPhase("collapsed");
      return;
    }
    runCheck();
  }

  const currentOutcome = checkOutcomeIndex !== null ? CHECK_OUTCOMES[checkOutcomeIndex] : null;
  const checkStatusLine =
    checkPhase === "checked" && currentOutcome !== null
      ? `Checked just now · ${readableCheckOutcome(currentOutcome)}`
      : null;

  // ---- Email-import sub-section (ticket c7015f7 -- REAL as of 0022243) ----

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
    void runScanSteps(generation, () => startEmailImportScan());
  }

  /** Done: clears the whole import state and cancels a loop still in
   * flight (ticket e0eaaf8's control, unchanged; "never disabled" because
   * leaving mid-scan costs nothing -- the scan itself is resumable by id
   * server-side even though this screen forgets it). */
  function handleDoneWithImport() {
    resetImportState();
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

  return (
    <div data-testid="email-tools-section" className="flex flex-col gap-4">
      {/* The whole ask: just the two buttons, side by side, nothing explaining them. */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="gmail-import-scan-button"
          disabled={scanning}
          onClick={handleStartImportScan}
        >
          {scanning && (
            <span
              aria-hidden="true"
              data-testid="gmail-import-spinner"
              className="mr-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
            />
          )}
          {scanning ? "Scanning your inbox..." : "Import applications from email"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="gmail-manual-check-button"
          disabled={checkPhase === "checking"}
          onClick={handleCheckButtonClick}
        >
          {checkPhase === "checking" && (
            <span
              aria-hidden="true"
              data-testid="gmail-check-spinner"
              className="mr-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
            />
          )}
          {checkPhase === "checking" ? "Checking email..." : "Update job statuses from email"}
        </Button>
      </div>

      {checkPhase === "checking" ? (
        <p
          className="text-sm font-medium"
          data-testid="gmail-check-checking"
          // biome-ignore lint/a11y/useSemanticElements: async-status live region, matching the same choice already made for TailoredResumeDialog's loading state.
          role="status"
        >
          Checking email to update job statuses...
        </p>
      ) : null}

      {checkPhase === "checked" && checkStatusLine && currentOutcome ? (
        <p
          className="text-sm text-muted-foreground"
          data-testid="gmail-check-status-line"
          data-outcome={currentOutcome.kind}
        >
          {checkStatusLine}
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
