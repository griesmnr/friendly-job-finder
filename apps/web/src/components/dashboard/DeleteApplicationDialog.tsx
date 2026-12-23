import { Button } from "@/components/ui/button";
import { deleteApplication } from "@/lib/api";
import { roleLabel } from "@/lib/unknownRole";
import type { ApplicationResponse } from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useId, useState } from "react";

/**
 * CONFIRM BEFORE DESTROYING ONE APPLICATION (ticket 945e806).
 *
 * -----------------------------------------------------------------------
 * WHY THE COPY NAMES THE COMPANY *AND* THE ROLE
 * -----------------------------------------------------------------------
 *
 * Because "Delete this application?" is not sufficient text on Nicole's real
 * data, and that is measured rather than assumed: one company appears in her
 * tracker ELEVEN TIMES with eleven different roles (ticket ed55128's audit),
 * so a confirmation naming only the employer identifies nothing. The ticket
 * makes naming both an acceptance criterion for exactly that reason.
 *
 * And the role may be UNKNOWN -- 32 of her 136 applications have no title at
 * all (ticket 7e57bb7), which is precisely the population she most needs to
 * delete. So the subject line goes through `roleLabel`, the same function the
 * row itself renders with, and reads "Google -- Unknown role" rather than
 * trailing off after the company. Two rows that differ only in title are
 * still told apart by the rest of the row she clicked; two UNTITLED rows at
 * one employer are genuinely indistinguishable in this dialog, and nothing
 * short of showing an id could change that -- the honest mitigation is that
 * deleting either one is the same act, which is the whole reason she is
 * deleting them (eight Google rows down to three).
 *
 * The subject line is formatted "company -- role", matching
 * EmailToolsSection's candidate rows, so the two places in this app that
 * identify an application in one line do it the same way.
 *
 * -----------------------------------------------------------------------
 * WHY IT SAYS WHAT ELSE GOES
 * -----------------------------------------------------------------------
 *
 * The cascade is a recorded decision, not an accident (see
 * apps/api/src/applications/delete.ts): status history, match scores, the
 * saved job posting and any tailored resumes go too. A user deleting a
 * duplicate loses its score history, and she should be told that BEFORE the
 * click, not discover it afterwards -- which is the entire point of a
 * confirmation that is more than "are you sure".
 *
 * The email line is conditional on `origin` and answers the one question an
 * imported row actually raises: will it come back on the next scan? No -- see
 * migration 1798300000000. Shown only for `origin === "email"` because for a
 * row she typed herself there is no email, and a sentence about scans would
 * be noise.
 *
 * -----------------------------------------------------------------------
 * SHAPE
 * -----------------------------------------------------------------------
 *
 * The same dialog shell as TailoredResumeDialog (backdrop click and Escape
 * both close; role + aria-modal + aria-labelledby rather than a native
 * <dialog>, for the reason that component's own biome-ignore records), and
 * one instance owned by DashboardPage rather than one per row, for the same
 * reason: only one can ever be open.
 *
 * CANCEL IS THE SAFE DEFAULT in every direction -- Escape, the backdrop, and
 * the Cancel button all close without deleting, and nothing is sent until
 * "Delete application" is pressed. The destructive button is deliberately the
 * one that has to be sought out.
 */
export function DeleteApplicationDialog({
  application,
  onClose,
  onDeleted,
}: {
  application: ApplicationResponse;
  /** Closes without deleting -- Escape, the backdrop, and Cancel. */
  onClose: () => void;
  /** Called once the server has confirmed the delete, so the page can drop
   * the row. Does NOT close the dialog itself; this component calls onClose
   * straight after, so the page never has to. */
  onDeleted: (applicationId: string) => void;
}) {
  const titleId = useId();
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDelete() {
    setIsDeleting(true);
    setError(null);
    const result = await deleteApplication(application.id);
    if (!result.ok) {
      setIsDeleting(false);
      if (result.status === 404) {
        // Already gone -- another tab, or a double submit that raced itself.
        // The end state the user asked for is the end state she has, so this
        // is a success from where she is sitting: drop the row and close,
        // rather than showing an error about an application that no longer
        // exists either way.
        onDeleted(application.id);
        onClose();
        return;
      }
      setError("Couldn't delete this one -- try again?");
      return;
    }
    // Deliberately NOT clearing `isDeleting`: the dialog unmounts on the next
    // line, and clearing it would re-enable the destructive button for the
    // frame in between.
    onDeleted(application.id);
    onClose();
  }

  return (
    <div
      data-testid="delete-application-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
      // Escape is the keyboard equivalent of clicking the backdrop -- a
      // keydown anywhere inside (the panel included) bubbles up to here.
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
        data-testid="delete-application-dialog"
        className="flex w-full max-w-md flex-col gap-3 rounded-lg border bg-card p-4 text-card-foreground shadow-lg"
        onClick={(event) => event.stopPropagation()}
      >
        <h2 id={titleId} className="text-lg font-semibold">
          Delete this application?
        </h2>

        {/* The row this is about, named the way the dashboard and the import
            list both name one: company, then the role or an explicit unknown. */}
        <p className="break-words font-medium" data-testid="delete-application-subject">
          {application.company} -- {roleLabel(application.role)}
        </p>

        <p className="text-sm text-muted-foreground">
          This removes the application and everything attached to it: its status history, match
          scores, the saved job posting, and any tailored resumes. It can't be undone.
        </p>

        {application.origin === "email" ? (
          <p className="text-sm text-muted-foreground" data-testid="delete-application-email-note">
            The email it came from stays marked as examined, so a future scan won't offer it again.
          </p>
        ) : null}

        {error !== null ? (
          <p className="text-sm text-destructive" data-testid="delete-application-error">
            {error}
          </p>
        ) : null}

        <div className="mt-1 flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            className="h-11 sm:h-9"
            data-testid="cancel-delete-application"
            onClick={onClose}
            disabled={isDeleting}
          >
            Cancel
          </Button>
          <Button
            type="button"
            className="h-11 bg-destructive text-destructive-foreground hover:bg-destructive/90 sm:h-9"
            data-testid="confirm-delete-application"
            onClick={handleDelete}
            disabled={isDeleting}
          >
            {isDeleting ? "Deleting..." : "Delete application"}
          </Button>
        </div>
      </motion.div>
    </div>
  );
}
