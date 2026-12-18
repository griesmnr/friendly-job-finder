import type { ApplicationResponse, ResumeSummaryResponse } from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useCallback, useEffect, useId, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  type ApprovedChangeDto,
  type ListResumesResult,
  type RefusedChangeDto,
  type TailoringRefusalDto,
  type TailoringSuggestionDto,
  listResumes,
  requestTailoringSuggestions,
  submitTailoredResume,
  tailoredResumeFileUrl,
} from "@/lib/api";
import { cn } from "@/lib/utils";

/**
 * Review-and-approve UI for one tailored-resume attempt (ticket da7ec2e,
 * epic 491aaa0). The backend is already merged and reviewed
 * (tailored-routes.ts) -- this component is the whole path Nicole walks:
 * pick a resume, ask for suggestions, approve or reject each one, submit,
 * download.
 *
 * STATELESS ROUND TRIP, same constraint the server has (see
 * tailored-routes.ts's module comment): nothing on the server remembers the
 * suggestion set between the suggestions call and the generate call, so
 * THIS component is where the full set lives for the lifetime of one dialog
 * open. That is what makes `handleRetryWithoutRefused` below possible with
 * no second Opus call -- it just re-POSTs the same `approvedChanges` state,
 * minus whatever the server just refused.
 */

type Phase =
  | { kind: "picking_resume" }
  | { kind: "loading_suggestions"; resumeId: string }
  | { kind: "suggestions_error"; resumeId: string; message: string }
  | {
      kind: "reviewing";
      resumeId: string;
      suggestions: TailoringSuggestionDto[];
      refusals: TailoringRefusalDto[];
      skipped: { reason: "disabled" | "empty_resume" | "empty_job_description" } | null;
    }
  | { kind: "submitting"; resumeId: string }
  | {
      kind: "changes_refused";
      resumeId: string;
      refused: RefusedChangeDto[];
      message: string;
    }
  | { kind: "submit_error"; resumeId: string; message: string }
  | { kind: "done"; fileName: string; fileUrl: string };

/** Per-suggestion decision the user has made, keyed by suggestionId. "pending" counts as not approved. */
type Decision = "pending" | "approved" | "rejected";

/**
 * Generous on purpose: the engine calls Opus at effort "high" over a whole
 * resume plus a whole job description (tailoring.ts's own doc comment).
 * Without SOME bound this request has no timeout at all, and a hung
 * response would leave "Tailoring..." spinning forever with no way out --
 * exactly the frozen-gate failure house rule ticket 4c74773 named. 90s is
 * comfortably above anything the suggestions engine should ever need and
 * short enough that a genuinely hung request still resolves to an error
 * state (with a retry) inside one sitting at the keyboard.
 */
const SUGGESTIONS_TIMEOUT_MS = 90_000;

/** When the loading copy flips from "Tailoring..." to "Optimizing..." (ticket context's two-phase loading state). */
const LOADING_COPY_SWITCH_MS = 4_000;

function readableRefusalReason(reason: string): string {
  switch (reason) {
    case "unresolvable_anchor":
      return "couldn't find where this change belongs in your resume";
    case "ambiguous_anchor":
      return "matched more than one place in your resume, so it would have been a guess";
    case "duplicate_anchor":
      return "targeted the same paragraph as another suggestion";
    case "empty_replacement":
      return "would have left a paragraph empty, which isn't allowed";
    case "no_change":
      return "was identical to your existing wording";
    case "too_long":
      return "was too long for the space available";
    case "over_limit":
      return "came after the review limit for one request";
    case "unknown_part":
      return "pointed at a part of the document we didn't send";
    default:
      return "couldn't be applied";
  }
}

function SuggestionCard({
  suggestion,
  decision,
  onDecide,
}: {
  suggestion: TailoringSuggestionDto;
  decision: Decision;
  onDecide: (next: Decision) => void;
}) {
  const relocated = suggestion.placement === "relocated";
  return (
    <li
      data-testid="suggestion-card"
      data-decision={decision}
      className={cn(
        "rounded-md border p-3 transition-colors",
        decision === "approved" && "border-emerald-600/60 bg-emerald-600/10",
        decision === "rejected" && "border-border/50 bg-muted/40 opacity-60",
        decision === "pending" && "border-border",
      )}
    >
      {relocated ? (
        <div
          data-testid="relocated-flag"
          className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-400"
        >
          Placed nearby, not exactly where asked
        </div>
      ) : null}
      <div className="space-y-2 text-sm">
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Current wording
          </div>
          <p className="text-muted-foreground line-through decoration-muted-foreground/40">
            {suggestion.actualAnchor.expectedText}
          </p>
        </div>
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Suggested wording
          </div>
          <p>{suggestion.replacementText}</p>
        </div>
        {suggestion.reason ? (
          <p className="text-xs text-muted-foreground" data-testid="suggestion-reason">
            {suggestion.reason}
          </p>
        ) : null}
        {relocated ? (
          <p className="text-xs text-muted-foreground" data-testid="relocated-detail">
            Asked for near "{suggestion.requestedAnchor.expectedText.slice(0, 60)}
            {suggestion.requestedAnchor.expectedText.length > 60 ? "..." : ""}", placed near "
            {suggestion.actualAnchor.expectedText.slice(0, 60)}
            {suggestion.actualAnchor.expectedText.length > 60 ? "..." : ""}" instead.
          </p>
        ) : null}
      </div>
      <div className="mt-3 flex gap-2">
        <Button
          type="button"
          size="sm"
          variant={decision === "approved" ? "default" : "outline"}
          data-testid="approve-suggestion-button"
          aria-pressed={decision === "approved"}
          onClick={() => onDecide(decision === "approved" ? "pending" : "approved")}
        >
          Approve
        </Button>
        <Button
          type="button"
          size="sm"
          variant={decision === "rejected" ? "default" : "outline"}
          data-testid="reject-suggestion-button"
          aria-pressed={decision === "rejected"}
          onClick={() => onDecide(decision === "rejected" ? "pending" : "rejected")}
        >
          Reject
        </Button>
      </div>
    </li>
  );
}

export function TailoredResumeDialog({
  application,
  onClose,
}: {
  application: ApplicationResponse;
  onClose: () => void;
}) {
  const titleId = useId();
  const [resumes, setResumes] = useState<ResumeSummaryResponse[] | null>(null);
  const [resumesError, setResumesError] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "picking_resume" });
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [loadingCopyIndex, setLoadingCopyIndex] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result: ListResumesResult = await listResumes();
      if (cancelled) return;
      if (!result.ok) {
        setResumesError(true);
        return;
      }
      setResumes(result.data.resumes);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Two-phase loading copy ("Tailoring..." -> "Optimizing...") while the
  // suggestions call is outstanding. Purely cosmetic -- it does not gate
  // anything and has no wall-clock-release concern of its own, since the
  // request itself already carries SUGGESTIONS_TIMEOUT_MS.
  useEffect(() => {
    if (phase.kind !== "loading_suggestions") {
      setLoadingCopyIndex(0);
      return;
    }
    const timer = setTimeout(() => setLoadingCopyIndex(1), LOADING_COPY_SWITCH_MS);
    return () => clearTimeout(timer);
  }, [phase.kind]);

  async function handlePickResume(resumeId: string) {
    setPhase({ kind: "loading_suggestions", resumeId });
    const result = await requestTailoringSuggestions(application.id, resumeId, {
      timeoutMs: SUGGESTIONS_TIMEOUT_MS,
    });
    if (!result.ok) {
      setPhase({
        kind: "suggestions_error",
        resumeId,
        message: result.message ?? "Couldn't get suggestions -- try again?",
      });
      return;
    }
    if (result.data.status === "skipped") {
      setPhase({
        kind: "reviewing",
        resumeId,
        suggestions: [],
        refusals: [],
        skipped: { reason: result.data.skippedReason ?? "disabled" },
      });
      return;
    }
    setDecisions({});
    setPhase({
      kind: "reviewing",
      resumeId,
      suggestions: result.data.suggestions,
      refusals: result.data.refusals,
      skipped: null,
    });
  }

  function decide(suggestionId: string, next: Decision) {
    setDecisions((previous) => ({ ...previous, [suggestionId]: next }));
  }

  /**
   * Builds the server payload from the current suggestion set and
   * decisions, as `ApprovedChangeDto[]`. Wrapped in `useCallback` (keyed on
   * `decisions`, the only thing it reads from closure besides its own
   * argument) so `remainingAfterRefusal` below can depend on this function
   * itself rather than on `decisions` directly -- the identity changes
   * exactly when a decision changes, same effective recompute, satisfying
   * the linter's own preferred fix.
   */
  const approvedPayload = useCallback(
    (suggestions: TailoringSuggestionDto[]): ApprovedChangeDto[] => {
      return suggestions
        .filter((suggestion) => decisions[suggestion.suggestionId] === "approved")
        .map((suggestion) => ({
          suggestionId: suggestion.suggestionId,
          requestedAnchor: suggestion.requestedAnchor,
          actualAnchor: suggestion.actualAnchor,
          placement: suggestion.placement,
          replacementText: suggestion.replacementText,
          reason: suggestion.reason,
        }));
    },
    [decisions],
  );

  async function handleSubmit(resumeId: string, approved: ApprovedChangeDto[]) {
    setPhase({ kind: "submitting", resumeId });
    const result = await submitTailoredResume(application.id, resumeId, approved);
    if (result.ok) {
      setPhase({
        kind: "done",
        fileName: result.data.fileName,
        fileUrl: tailoredResumeFileUrl(application.id),
      });
      return;
    }
    if (result.kind === "changes_refused") {
      setPhase({
        kind: "changes_refused",
        resumeId,
        refused: result.refused,
        message: result.message,
      });
      return;
    }
    // "no_changes_approved" should be unreachable -- Generate is disabled at
    // zero approvals -- but it still gets a real, specific message rather
    // than falling into "other" if the server ever disagrees with the UI's
    // own count. Either way the review screen underneath (`activeReviewPhase`'s
    // `lastReviewPhase` fallback) stays visible, so the user's decisions
    // aren't lost on a transient failure.
    setPhase({
      kind: "submit_error",
      resumeId,
      message: result.message ?? "Couldn't generate the tailored resume -- try again?",
    });
  }

  /**
   * The recovery path (ticket da7ec2e's 4th required behaviour): a 409
   * drops exactly the refused suggestionIds from `decisions` (so they no
   * longer count as approved) and re-POSTs the narrowed set -- the SAME
   * `requestTailoringSuggestions` response already held in `reviewPhase`,
   * never a new suggestions call. No second paid model call.
   */
  function handleRetryWithoutRefused(
    reviewPhase: Extract<Phase, { kind: "reviewing" }>,
    refused: RefusedChangeDto[],
  ) {
    const refusedIds = new Set(refused.map((entry) => entry.suggestionId));
    setDecisions((previous) => {
      const next = { ...previous };
      for (const id of refusedIds) {
        next[id] = "rejected";
      }
      return next;
    });
    const remaining = approvedPayload(reviewPhase.suggestions).filter(
      (change) => !refusedIds.has(change.suggestionId),
    );
    if (remaining.length === 0) {
      // Nothing left to submit -- every approved change was stale. The only
      // way forward is genuinely new suggestions (a new paid call), so this
      // does NOT auto-retry; back on the review screen, the zero-approved
      // gate explains why Generate is disabled, same copy as the ordinary
      // case.
      setPhase(reviewPhase);
      return;
    }
    // The button click itself is the explicit "resubmit" action; this one
    // more POST /tailored-resume is the SAME call Generate always makes,
    // just with the refused ids excluded -- no second suggestions call, no
    // second Opus spend.
    void handleSubmit(reviewPhase.resumeId, remaining);
  }

  const reviewPhase = phase.kind === "reviewing" ? phase : null;
  // Re-derives the review screen to show underneath a submit-time failure,
  // since `phase` moves to "submitting"/"submit_error" during that call --
  // the suggestion set itself never changes, only `decisions` and `phase`
  // do, so the last known reviewing phase is recoverable from resumeId.
  const [lastReviewPhase, setLastReviewPhase] = useState<Extract<
    Phase,
    { kind: "reviewing" }
  > | null>(null);
  useEffect(() => {
    if (phase.kind === "reviewing") setLastReviewPhase(phase);
  }, [phase]);

  const activeReviewPhase = reviewPhase ?? lastReviewPhase;

  const approvedCount = useMemo(() => {
    if (!activeReviewPhase) return 0;
    return activeReviewPhase.suggestions.filter(
      (suggestion) => decisions[suggestion.suggestionId] === "approved",
    ).length;
  }, [activeReviewPhase, decisions]);

  /**
   * How many currently-approved changes would be left AFTER dropping a
   * `changes_refused` response's refused ids -- NOT the same as
   * `approvedCount`, which still counts them (the user's decisions aren't
   * rewritten to "rejected" until they actually click "Generate without
   * these", via handleRetryWithoutRefused). This is what decides whether
   * that button or the "nothing left" message renders.
   */
  const remainingAfterRefusal = useMemo(() => {
    if (phase.kind !== "changes_refused" || !activeReviewPhase) return 0;
    const refusedIds = new Set(phase.refused.map((entry) => entry.suggestionId));
    return approvedPayload(activeReviewPhase.suggestions).filter(
      (change) => !refusedIds.has(change.suggestionId),
    ).length;
    // `approvedPayload` closes over `decisions` and is redefined every
    // render (not memoized), so listing it rather than `decisions` directly
    // is what the linter wants AND still recomputes whenever a decision
    // changes -- `decisions` itself is reached only through that closure.
  }, [phase, activeReviewPhase, approvedPayload]);

  return (
    <div
      data-testid="tailored-resume-dialog-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      // Escape is the keyboard equivalent of clicking the backdrop to
      // close -- this handler doesn't need its own focus; a keydown on
      // anything inside (the dialog panel included) bubbles up to it.
      onKeyDown={(event) => {
        if (event.key === "Escape") onClose();
      }}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        // biome-ignore lint/a11y/useSemanticElements: a native <dialog> needs imperative showModal()/close() calls for its focus-trap/::backdrop, which fits this component's conditional-render (mount/unmount) + click-outside-to-close pattern poorly; role + aria-modal + aria-labelledby reproduce the same accessible contract directly.
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="tailored-resume-dialog"
        className="flex max-h-[85vh] w-full max-w-lg flex-col overflow-hidden rounded-lg border bg-card text-card-foreground shadow-lg"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b p-4">
          <h2 id={titleId} className="text-lg font-semibold">
            Tailor resume for {application.company}
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="close-tailored-resume-dialog"
            onClick={onClose}
          >
            Close
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto p-4">
          {phase.kind === "picking_resume" ? (
            <div data-testid="resume-picker">
              <p className="mb-3 text-sm text-muted-foreground">
                Pick a resume to tailor for this job.
              </p>
              {resumesError ? (
                <p className="text-sm text-destructive" data-testid="resumes-error">
                  Couldn't load your resumes -- try closing and reopening this.
                </p>
              ) : resumes === null ? (
                <p className="text-sm text-muted-foreground">Loading your resumes...</p>
              ) : resumes.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="no-resumes">
                  You don't have a resume on file yet.
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {resumes.map((resume) => (
                    <li key={resume.id}>
                      <Button
                        type="button"
                        variant="outline"
                        className="w-full justify-start"
                        data-testid="pick-resume-button"
                        onClick={() => handlePickResume(resume.id)}
                      >
                        {resume.name}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}

          {phase.kind === "loading_suggestions" ? (
            <div
              className="flex flex-col items-center gap-2 py-8 text-center"
              data-testid="suggestions-loading"
            >
              <div
                aria-hidden="true"
                className="h-8 w-8 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-foreground"
              />
              <p
                className="text-sm font-medium"
                // biome-ignore lint/a11y/useSemanticElements: <output> is for a calculation result tied to specific inputs; this is an async-status live region, which role="status" (an ARIA live-region role, not a calculation) is the correct semantics for.
                role="status"
              >
                {loadingCopyIndex === 0 ? "Tailoring..." : "Optimizing..."}
              </p>
              <p className="text-xs text-muted-foreground">This can take up to a minute or so.</p>
            </div>
          ) : null}

          {phase.kind === "suggestions_error" ? (
            <div
              className="flex flex-col items-center gap-3 py-8 text-center"
              data-testid="suggestions-error"
            >
              <p className="text-sm text-destructive">{phase.message}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="retry-suggestions-button"
                onClick={() => handlePickResume(phase.resumeId)}
              >
                Try again
              </Button>
            </div>
          ) : null}

          {/*
            Hidden once the file exists. `activeReviewPhase` falls back to
            `lastReviewPhase`, which is deliberately never cleared so a
            FAILED submit keeps her decisions visible underneath the error.
            On success that same fallback was rendering the whole review
            list ABOVE the download link -- with up to
            MAX_TAILORING_SUGGESTIONS cards and dead Approve/Reject buttons
            -- so inside an 85vh scroll panel the link sat below the fold
            and pressing Generate looked like nothing had happened.
          */}
          {activeReviewPhase && phase.kind !== "done" ? (
            <div data-testid="suggestions-review">
              {activeReviewPhase.skipped ? (
                <p className="text-sm text-muted-foreground" data-testid="skipped-message">
                  {activeReviewPhase.skipped.reason === "empty_resume" &&
                    "This resume has no readable text, so there's nothing to tailor."}
                  {activeReviewPhase.skipped.reason === "empty_job_description" &&
                    "This application has no job description saved, so there's nothing to tailor towards."}
                  {activeReviewPhase.skipped.reason === "disabled" &&
                    "Tailoring isn't available right now."}
                </p>
              ) : activeReviewPhase.suggestions.length === 0 &&
                activeReviewPhase.refusals.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="no-suggestions-message">
                  No changes suggested -- this resume already fits the job description well.
                </p>
              ) : (
                <>
                  {activeReviewPhase.suggestions.length > 0 ? (
                    <ul className="flex flex-col gap-3" data-testid="suggestions-list">
                      {activeReviewPhase.suggestions.map((suggestion) => (
                        <SuggestionCard
                          key={suggestion.suggestionId}
                          suggestion={suggestion}
                          decision={decisions[suggestion.suggestionId] ?? "pending"}
                          onDecide={(next) => decide(suggestion.suggestionId, next)}
                        />
                      ))}
                    </ul>
                  ) : (
                    <p
                      className="text-sm text-muted-foreground"
                      data-testid="no-approvable-suggestions"
                    >
                      Nothing could be offered for approval this time.
                    </p>
                  )}

                  {/*
                    Refusals are NEVER collapsed into "no suggestions" --
                    ticket da7ec2e's 2nd required behaviour. A refusal is a
                    change the model proposed that we could not place at
                    all, which is a different (and worth flagging) outcome
                    from "the model suggested nothing".
                  */}
                  {activeReviewPhase.refusals.length > 0 ? (
                    <div
                      className="mt-4 rounded-md border border-amber-500/40 bg-amber-500/10 p-3"
                      data-testid="refusals-section"
                    >
                      <p className="text-sm font-medium text-amber-700 dark:text-amber-400">
                        {activeReviewPhase.refusals.length} suggested change
                        {activeReviewPhase.refusals.length === 1 ? "" : "s"} couldn't be placed
                      </p>
                      <ul className="mt-1 flex flex-col gap-1">
                        {activeReviewPhase.refusals.map((refusal, index) => (
                          <li
                            // Refusals carry no suggestionId by design (that's
                            // the point -- there's no actual anchor); the
                            // request+index pair is stable for this one render.
                            key={`${refusal.requestedAnchor.part}-${refusal.requestedAnchor.paragraphIndex}-${index}`}
                            className="text-xs text-muted-foreground"
                            data-testid="refusal-item"
                          >
                            A change near "{refusal.requestedAnchor.expectedText.slice(0, 50)}
                            {refusal.requestedAnchor.expectedText.length > 50 ? "..." : ""}"{" "}
                            {readableRefusalReason(refusal.reason)}.
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {phase.kind === "changes_refused" ? (
            <div
              className="mb-4 rounded-md border border-amber-500/40 bg-amber-500/10 p-3"
              data-testid="apply-time-refusal-banner"
            >
              <p className="text-sm font-medium text-amber-700 dark:text-amber-400">
                {phase.message}
              </p>
              <ul className="mt-1 flex flex-col gap-1">
                {phase.refused.map((refusal) => (
                  <li
                    key={refusal.suggestionId}
                    className="text-xs text-muted-foreground"
                    data-testid="apply-time-refusal-item"
                  >
                    Dropped: {readableRefusalReason(refusal.reason)}.
                  </li>
                ))}
              </ul>
              {remainingAfterRefusal > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  className="mt-3"
                  data-testid="continue-without-refused-button"
                  onClick={() =>
                    activeReviewPhase && handleRetryWithoutRefused(activeReviewPhase, phase.refused)
                  }
                >
                  Generate without these
                </Button>
              ) : (
                <p className="mt-2 text-xs text-muted-foreground">
                  Every approved change was dropped. Close this and tailor again to get fresh
                  suggestions.
                </p>
              )}
            </div>
          ) : null}

          {phase.kind === "submit_error" ? (
            <p className="mb-4 text-sm text-destructive" data-testid="submit-error">
              {phase.message}
            </p>
          ) : null}

          {phase.kind === "done" ? (
            <div
              className="flex flex-col items-center gap-3 py-6 text-center"
              data-testid="tailoring-done"
            >
              <p className="text-sm font-medium">Your tailored resume is ready.</p>
              <Button asChild data-testid="download-tailored-resume-link">
                <a href={phase.fileUrl} download={phase.fileName}>
                  Download {phase.fileName}
                </a>
              </Button>
            </div>
          ) : null}
        </div>

        {activeReviewPhase &&
        activeReviewPhase.suggestions.length > 0 &&
        (phase.kind === "reviewing" ||
          phase.kind === "submitting" ||
          phase.kind === "submit_error") ? (
          // Hidden for "changes_refused": that phase has its own single
          // "Generate without these" action in the banner above, and
          // showing a second Generate button here would just be two
          // controls doing the same thing. Hidden for "done" -- nothing
          // left to approve once the file exists. Hidden when there are no
          // approvable suggestions at all (empty list, or only refusals) --
          // nothing a Generate button could ever submit.
          <div className="flex items-center justify-between gap-3 border-t p-4">
            <p className="text-xs text-muted-foreground" data-testid="approve-zero-gate-message">
              {approvedCount === 0
                ? "Approve at least one change to generate a tailored resume."
                : `${approvedCount} change${approvedCount === 1 ? "" : "s"} approved.`}
            </p>
            <Button
              type="button"
              data-testid="generate-tailored-resume-button"
              disabled={approvedCount === 0 || phase.kind === "submitting"}
              onClick={() =>
                handleSubmit(
                  activeReviewPhase.resumeId,
                  approvedPayload(activeReviewPhase.suggestions),
                )
              }
            >
              {phase.kind === "submitting" ? "Generating..." : "Generate tailored resume"}
            </Button>
          </div>
        ) : null}
      </motion.div>
    </div>
  );
}
