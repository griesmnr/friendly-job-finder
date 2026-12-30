import type { ApplicationResponse } from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useEffect, useId, useRef, useState } from "react";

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
 * hard way.
 *
 * IT IS NOT A `maxLength` ON THE TEXTAREA, and that is a deliberate reversal
 * (b42b56b's fable review, fix 3 of 3). It was one, which meant the browser
 * SILENTLY TRUNCATED a longer paste: a 60,000-character description became a
 * 50,000-character one with no error, no indication, and nothing for the user
 * to act on -- and the server's carefully-worded 400 became unreachable from
 * the UI, defeating the "refuse, never truncate" principle the route spends
 * twenty lines establishing. Silently storing less text than the user pasted
 * is the exact "the data reached us and we threw it away" shape this ticket
 * exists to fix, so doing it in the browser instead of the database is no
 * better.
 *
 * So the limit is ADVISORY here and enforced only on the server: the counter
 * goes red past it, the Save button stays ENABLED (disabling it would make the
 * 400 unreachable a second way, by a different mechanism), and the server's
 * own message -- "description must be at most 50000 characters (got 60000)" --
 * is what the user is shown. See saveJobDescription in @/lib/api, which
 * carries a 400's message through for precisely this. */
export const MAX_JOB_DESCRIPTION_LENGTH = 50_000;

type Phase = "loading" | "ready" | "saving";

export function JobDescriptionDialog({ application, onClose, onSaved }: JobDescriptionDialogProps) {
  const titleId = useId();
  const textareaId = useId();
  /**
   * FOCUS ON OPEN / RESTORE ON CLOSE (ticket a5ad779).
   *
   * Lands on the HEADING, not the textarea, and not the "Close" button.
   *
   * The textarea is explicitly the wrong default here, per the ticket: a
   * screen-reader user who is dropped straight into an editable field hears
   * its contents (or its empty state) before ever hearing what dialog they
   * are in or whose application it is for -- "Job description for
   * Widgetworks" would go unannounced. The heading says that first.
   *
   * It also avoids a second, narrower problem specific to this dialog:
   * while `phase === "loading"` the textarea is `disabled`, so focusing it
   * before the GET resolves would land focus on an element that cannot
   * currently be typed into, for no benefit.
   *
   * This `<h2>` and this dialog's own `role="dialog"` element share
   * `aria-labelledby={titleId}`, so a screen reader announces the dialog's
   * name and then the focused heading -- the same words twice. Same
   * redundancy `TailoredResumeDialog`'s own comment argues for, not a
   * conflict: "Job description for Widgetworks" once as the dialog's name
   * and once more as the thing now focused is the same information stated
   * twice, not two different things competing for attention.
   *
   * `previouslyFocusedElement` uses a lazy `useState` initializer so it
   * captures `document.activeElement` on this component's first render --
   * before the mount effect below has run and could have moved focus
   * itself. CORRECTED (opus review, a5ad779): "exactly once" overstated
   * this -- under StrictMode's dev-only double-render the initializer runs
   * twice, but both calls read the same `document.activeElement` (probed
   * against the real app's `<StrictMode>` in `main.tsx`), so the result is
   * unaffected. And the lazy form is not load-bearing here either: a plain
   * `useRef` assigned in the mount effect, immediately before `.focus()`,
   * measured identically in this dialog, ON THIS PAGE -- which is the
   * honest scope. The reviewer then probed the general claim this comment
   * first made ("nothing a sibling effect does can get in ahead of either
   * form") and REFUTED it: a PRECEDING sibling's mount effect runs before a
   * later sibling's, so it gets in ahead of a `useRef`-in-effect capture and
   * cannot get in ahead of a render-time one. That is the one case where the
   * lazy form is genuinely stronger, and the shipped code uses the stronger
   * form. No path on this page mounts both dialogs in a single commit today
   * -- so nothing here depends on it. (The clause that used to justify that
   * sentence, "the editor always opens while the tailoring dialog is already
   * mounted", stopped being true with ticket `c0e33b2`: the tailoring dialog
   * no longer opens this one at all, and the ordinary path is now the card's
   * own button with no other dialog mounted. The conclusion is unchanged --
   * neither path mounts both in one commit.) Kept the lazy `useState` because
   * it reads more directly as "the thing this effect needs," not because the
   * `useRef` form has a defect.
   */
  const [previouslyFocusedElement] = useState<HTMLElement | null>(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
    return () => {
      // Only refocus something still attached to the document -- the
      // invoking element (the dashboard row's edit button, say) can itself
      // have been unmounted while this dialog was open.
      //
      // NOT GUARDED against `previouslyFocusedElement === document.body`,
      // a deliberate decision (opus review, a5ad779). On the real dashboard
      // path -- opening this dialog by CLICKING a button -- jsdom never
      // focuses the clicked element (it does not model click-to-focus the
      // way Chrome and Firefox do; `611091f`), so the value captured above
      // is `document.body`, not the button, and `document.contains(body)`
      // is always true, so what runs on close is `body.focus()`. The
      // jsdom half is probed; the real-browser half is REASONED, not
      // measured -- benign there, since nothing renders a focus ring on
      // `<body>` and nothing depends on it carrying focus. So the restore
      // half of this fix is correct in production by relying on
      // click-to-focus behaviour this container cannot measure directly
      // -- the keyboard-activation tests below assert the measurable half
      // instead, by calling `.focus()` explicitly before opening.
      if (previouslyFocusedElement && document.contains(previouslyFocusedElement)) {
        previouslyFocusedElement.focus();
      }
    };
  }, [previouslyFocusedElement]);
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
  // Advisory only -- it colours the counter and NOTHING else. It must not feed
  // `canSave`: see MAX_JOB_DESCRIPTION_LENGTH's comment on why the server's
  // 400 has to stay reachable.
  const overLimit = trimmed.length > MAX_JOB_DESCRIPTION_LENGTH;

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
          <h2
            id={titleId}
            ref={headingRef}
            // -1: focusable programmatically (see the effect above) without
            // joining the Tab order -- a heading is not a control.
            tabIndex={-1}
            className="min-w-0 break-words text-lg font-semibold"
          >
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
            // NO maxLength, on purpose -- see MAX_JOB_DESCRIPTION_LENGTH above.
            // The browser would truncate a long paste silently; the server
            // refuses it loudly, and loudly is the behaviour this ticket wants.
            onChange={(event) => setDraft(event.target.value)}
            placeholder={phase === "loading" ? "Loading..." : "Paste the job description..."}
          />
          <p
            className={`text-[11px] ${overLimit ? "font-medium text-destructive" : "text-muted-foreground"}`}
            data-testid="job-description-counter"
          >
            {/* Count trimmed length: the server trims both ends before its own length check and before storing, so a user who pastes an indented block stores fewer characters than they pasted. */}
            {trimmed.length.toLocaleString()} / {MAX_JOB_DESCRIPTION_LENGTH.toLocaleString()}{" "}
            characters
            {/*
              The only indication the user gets before pressing Save, now that
              the textarea no longer truncates for them. Save stays enabled:
              the server is the authority and its 400 names the exact overage,
              which is more use than a dead button.
            */}
            {overLimit ? " — too long to save" : ""}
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
