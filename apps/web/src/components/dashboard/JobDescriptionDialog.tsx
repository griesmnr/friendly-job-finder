import type { ApplicationResponse } from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { getJobDescription, saveJobDescription } from "@/lib/api";
import { roleLabel } from "@/lib/unknownRole";

/**
 * THE MANUAL JOB-DESCRIPTION EDITOR (ticket b42b56b).
 *
 * -----------------------------------------------------------------------
 * WHY A DIALOG, AND WHY NOTHING ON THE CARD ITSELF
 * -----------------------------------------------------------------------
 *
 * Nicole, 2026-12-29, asked where a description should sit on the card and
 * then corrected the question: "yeah the regular apps dont show JDs, so these
 * ones dont need to either. i assume you're asking because of the duke example
 * where we get JDs from emails. wherever we store the others, lets just do
 * that." A search-sourced application has carried a description since ticket
 * 50c8135 and the card has never rendered it; an email-sourced one is no
 * different. Four tickets in the days before this one (bfd1536, 99caad6,
 * 10e2693, ad1d910) were spent shrinking that card, and a job description is
 * the single longest piece of text in this product.
 *
 * So the card gets ONE button and no text, and the text lives here, behind it.
 *
 * -----------------------------------------------------------------------
 * WHAT IT IS ACTUALLY FOR, because "edit a text field" undersells it
 * -----------------------------------------------------------------------
 *
 * An email-imported application has no posting snapshot, which is exactly what
 * makes it unscorable and untailorable (epic c7015f7's two-tier split). On
 * Nicole's own account the split is about 130 imported rows against 14 from
 * search. Saving a description here writes the row that IS the capability:
 * `hasPosting` flips true, the re-score sweep starts seeing this
 * application's pairs, and "Tailor resume" appears on it. That is why the
 * footer says what saving will DO, rather than just offering a Save button.
 *
 * -----------------------------------------------------------------------
 * SHAPE
 * -----------------------------------------------------------------------
 *
 * Same dialog shell as TailoredResumeDialog -- backdrop click and Escape both
 * close, `role="dialog"`/`aria-modal`/`aria-labelledby` rather than a native
 * `<dialog>` (see that component's own biome-ignore comment for why), and
 * rendered as a sibling of the page's animated content div so its
 * `fixed inset-0` covers the viewport rather than a transformed ancestor.
 *
 * ONE FETCH ON OPEN, so the box opens on what is stored rather than empty --
 * which is the whole of what makes a wrong paste fixable. While that fetch is
 * in flight the textarea is disabled: an editable box prefilled a moment later
 * would silently discard whatever the user had started typing.
 */
export interface JobDescriptionDialogProps {
  application: ApplicationResponse;
  onClose: () => void;
  /**
   * Called after a SUCCESSFUL save, before the dialog closes. The dashboard
   * refetches its applications from it: `hasPosting` has changed on this row,
   * and that field gates "Tailor resume" and the score bars, so a page that
   * did not refetch would keep rendering the row's pre-save capabilities until
   * something else happened to reload it.
   */
  onSaved: () => void;
}

/** Mirrors MAX_JOB_DESCRIPTION_LENGTH in apps/api/src/applications/routes.ts.
 * The server is the authority and refuses anything longer with a 400 that
 * names the limit (which this dialog shows verbatim); this copy exists only so
 * the counter can say how much room is left before the user finds out the
 * hard way. */
export const MAX_JOB_DESCRIPTION_LENGTH = 50_000;

type Phase = "loading" | "ready" | "saving";

export function JobDescriptionDialog({ application, onClose, onSaved }: JobDescriptionDialogProps) {
  const titleId = useId();
  const textareaId = useId();
  const [phase, setPhase] = useState<Phase>("loading");
  const [draft, setDraft] = useState("");
  const [loadFailed, setLoadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const result = await getJobDescription(application.id);
      if (cancelled) return;
      if (result.ok) {
        // `null` means "no posting row at all" -- an empty box is the honest
        // rendering of that, and is the state this dialog exists to leave.
        setDraft(result.data.description ?? "");
      } else {
        // The box stays empty and EDITABLE on a failed read, but says so: a
        // user who cannot see what is already stored must not be led to
        // believe the row has nothing, because saving would then replace text
        // they never saw.
        setLoadFailed(true);
      }
      setPhase("ready");
    })();
    return () => {
      cancelled = true;
    };
  }, [application.id]);

  const trimmed = draft.trim();
  const canSave = phase === "ready" && trimmed !== "";

  async function handleSave() {
    if (!canSave) return;
    setPhase("saving");
    setError(null);
    const result = await saveJobDescription(application.id, trimmed);
    if (result.ok) {
      onSaved();
      onClose();
      return;
    }
    setPhase("ready");
    setError(
      result.message ??
        (result.status === 404
          ? "This application no longer exists."
          : "That didn't save. Mind trying again?"),
    );
  }

  return (
    <div
      data-testid="job-description-dialog-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      // Escape is the keyboard equivalent of clicking the backdrop -- a
      // keydown anywhere inside, the panel included, bubbles up to here.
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
        data-testid="job-description-dialog"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border bg-card text-card-foreground shadow-lg"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b p-4">
          <h2 id={titleId} className="min-w-0 break-words text-lg font-semibold">
            Job description for {application.company}
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            data-testid="close-job-description-dialog"
            onClick={onClose}
          >
            Close
          </Button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-4">
          <label htmlFor={textareaId} className="text-sm text-muted-foreground">
            {roleLabel(application.role)} — paste the posting here.
          </label>
          {loadFailed ? (
            <p data-testid="job-description-load-error" className="text-xs text-destructive">
              Couldn't check whether a description is already saved for this one. Saving will
              replace anything that is.
            </p>
          ) : null}
          <textarea
            id={textareaId}
            data-testid="job-description-textarea"
            className="min-h-[14rem] w-full resize-y rounded-md border bg-background p-3 font-mono text-xs leading-relaxed"
            value={draft}
            disabled={phase !== "ready"}
            maxLength={MAX_JOB_DESCRIPTION_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={phase === "loading" ? "Loading..." : "Paste the job description..."}
          />
          <p className="text-[11px] text-muted-foreground" data-testid="job-description-counter">
            {draft.length.toLocaleString()} / {MAX_JOB_DESCRIPTION_LENGTH.toLocaleString()}{" "}
            characters
          </p>
          {error ? (
            <p data-testid="job-description-error" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t p-4">
          {/*
            Says what saving DOES, not just that it saves. For the ~9 in 10 of
            her applications that came from email, this is the one action that
            makes scoring and tailoring possible at all -- see this component's
            own header. A row that already has a posting is only being edited,
            so it gets the shorter sentence.
          */}
          <p className="min-w-0 text-xs text-muted-foreground" data-testid="job-description-hint">
            {application.hasPosting
              ? "Saving replaces the description this application is scored and tailored against."
              : "Saving this makes the application scorable and lets you tailor a resume for it."}
          </p>
          <Button
            type="button"
            size="sm"
            className="shrink-0"
            data-testid="save-job-description"
            disabled={!canSave}
            onClick={() => {
              void handleSave();
            }}
          >
            {phase === "saving" ? "Saving..." : "Save"}
          </Button>
        </div>
      </motion.div>
    </div>
  );
}
