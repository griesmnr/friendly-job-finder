import {
  type ApplicationResponse,
  type MatchScoreComponents,
  type ResumeSummaryResponse,
  SCORE_NOISE_FLOOR,
  compareMatchScores,
  measurablyMovedMatchScoreComponents,
} from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  type ApprovedChangeDto,
  type ListResumesResult,
  type RefusedChangeDto,
  type TailoredResumeTextBoxWarningDto,
  type TailoringRefusalDto,
  type TailoringSuggestionDto,
  listResumes,
  requestTailoredScoreProjection,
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
      /**
       * The story this set tells (ticket 7bc03a9), shown above the cards so
       * the STRATEGY is reviewable in one second rather than inferred from
       * twelve suggestions. Null means show nothing: it is a caption, never
       * a gate, and it changes nothing about approving or generating.
       */
      positioning: string | null;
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

/**
 * Bound on the SCORE PROJECTION request (ticket 218d9d9) -- a Sonnet
 * scoring call over the whole tailored document, so much cheaper than the
 * suggestions call above and bounded much tighter. Shorter on purpose:
 * this number is an enhancement arriving BESIDE a suggestion list the user
 * can already act on, so a projection still outstanding after a minute has
 * stopped being useful, and letting it run on just leaves a "scoring"
 * caption up next to cards she has already worked through. On timeout the
 * request aborts, `requestTailoredScoreProjection` answers `{ ok: false }`,
 * and the dialog says it could not work out a score -- it never blocks
 * Approve, Reject or Generate.
 */
const PROJECTION_TIMEOUT_MS = 60_000;

/**
 * What the dialog knows about the projected score.
 *
 * "unavailable" covers EVERY way of not having a number -- a failed call,
 * a timeout, scoring switched off server-side, or a server that produced
 * no score -- because from here they are the same thing: suggestions with
 * no number beside them. None of them is an error the user can act on, so
 * none of them gets an error state or a retry button.
 */
type Projection =
  | { kind: "idle" }
  | { kind: "loading" }
  | {
      kind: "ready";
      /**
       * The server's fresh measurement of the UNMODIFIED resume, from the
       * same request as `projectedScore` (ticket ff3402d). Null means that
       * half of the measurement failed -- not "never scored", which the
       * server no longer has as a case.
       */
      baselineScore: number | null;
      projectedScore: number;
      /**
       * The two component breakdowns behind the two numbers (ticket
       * 5d0c45f). `baselineComponents` is null exactly when
       * `baselineScore` is; `projectedComponents` is non-null whenever
       * `projectedScore` is, because they come from the same reply.
       *
       * Both are needed to say ANYTHING: a before/after is only
       * meaningful as a pair, so the per-dimension view renders only when
       * both are present.
       */
      baselineComponents: MatchScoreComponents | null;
      projectedComponents: MatchScoreComponents;
    }
  | { kind: "unavailable" };

/**
 * One suggestion, narrowed to what the approval endpoints take.
 *
 * Built field by field rather than spread, so a field the server does not
 * read cannot ride along -- and the TEXT FIELD is carried under its own name,
 * because that name is what tells the server whether this change rewrites a
 * paragraph or adds one after it.
 */
function approvedChange(suggestion: TailoringSuggestionDto): ApprovedChangeDto {
  const base = {
    suggestionId: suggestion.suggestionId,
    requestedAnchor: suggestion.requestedAnchor,
    actualAnchor: suggestion.actualAnchor,
    placement: suggestion.placement,
    reason: suggestion.reason,
  };
  return suggestion.operation === "insert_after"
    ? { ...base, insertedText: suggestion.insertedText }
    : { ...base, replacementText: suggestion.replacementText };
}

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
    case "empty_insertion":
      return "would have added an empty line, which isn't allowed";
    case "no_insertion_site":
      return "had nowhere in your layout a new line could safely go";
    case "anchor_ends_section":
      // The writer's own refusal, reached only when an insertion arrives
      // anchored on a paragraph that ends a section -- the engine normally
      // moves it one paragraph earlier and flags it instead.
      return "would have landed in the next section of your layout";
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

/**
 * A `TailoredResumeTextBoxWarningDto` narrowed to the user's own decisions
 * (ticket a59f5e9), plus `originalCount` -- how many `suggestionId`s the
 * SERVER named for this box, before any rejection removed one client-side.
 * `originalCount > suggestionIds.length` is exactly the signal
 * `textBoxWarningCopy` uses to stop quoting `overflowPt`: see its own doc
 * comment for why.
 */
interface LiveTextBoxWarning extends TailoredResumeTextBoxWarningDto {
  originalCount: number;
}

/**
 * Hedged, user-facing wording for one text-box layout warning (ticket
 * a59f5e9, fixed up after review F1/F3/the-narrowing-regression). NEVER
 * says "will overflow" or "won't fit" -- see
 * `TailoredResumeTextBoxWarningDto.borderline`'s own doc comment: the
 * detector has no font metrics engine and no renderer behind it, a
 * plausible change to one width constant has flipped a verdict in testing,
 * and `borderline: false` is a floor on the estimate, not proof it is
 * right. Shared between the per-card badge and the summary banner so the
 * two never drift into saying something different about the same number.
 *
 * THREE SENTENCES, not two renderings of the same claim, now that the stale
 * case has its own branch (checked FIRST, below):
 *
 *  1. STALE (`suggestionIds.length < originalCount`). `overflowPt` is the
 *     server's estimate for the ORIGINAL set of changes in this box, and it
 *     is never re-queried once a decision changes (no second scoring call --
 *     same posture the score projection above already has). The moment one
 *     of that original set is rejected, the number no longer describes the
 *     document this change would actually land in: whatever is LEFT might
 *     overflow on its own, might not, and "together with N other(s)" would
 *     be re-attributing a combined figure to a smaller set that never
 *     earned it. So this branch drops the pt figure entirely rather than
 *     re-quote it for survivors -- A REAL REGRESSION CAUGHT BY REVIEW: an
 *     earlier version of this function kept quoting `overflowPt` for the
 *     lone survivor under "This change is estimated to run about 15.8pt...",
 *     which is a confident, sole, quantified claim about a change whose own
 *     share of that combined number is unknown and may be zero.
 *  2. `borderline: true` (not stale). NEVER quotes a pt figure (quoting one
 *     would imply a precision the estimate does not have right at the
 *     boundary where it is least trustworthy) and says the estimate cannot
 *     call it either way.
 *  3. `borderline: false` (not stale). Names the estimated amount, still
 *     hedged as an estimate rather than a measurement.
 *
 * SHARED ATTRIBUTION (review F3), for the non-stale cases: `overflowPt` is
 * the box's TOTAL estimated overflow, not this one change's share of it --
 * a box two changes pushed over by 15.8pt combined is not evidence either
 * change alone overflows it. So when `suggestionIds` (still) names more
 * than one change, the sentence says so rather than letting one card claim
 * sole, quantified responsibility for a shared number.
 */
function textBoxWarningCopy(warning: LiveTextBoxWarning): string {
  const stale = warning.suggestionIds.length < warning.originalCount;
  if (stale) {
    return "A change that shared this text box has since been rejected, so our earlier combined estimate for it no longer applies to what's left. We haven't re-checked it -- worth a look in Word before you commit.";
  }
  const others = warning.suggestionIds.length - 1;
  const subject =
    others > 0
      ? `This change, together with ${others} other${others === 1 ? "" : "s"} in the same text box,`
      : "This change";
  return warning.borderline
    ? `${subject} is close to the edge of our layout estimate -- it might crowd the box, or might not. Worth a look in Word before you commit.`
    : `${subject} is estimated to run about ${warning.overflowPt}pt past this text box's height. Still an estimate, not a measurement from Word -- worth a look there before you commit.`;
}

function SuggestionCard({
  suggestion,
  decision,
  onDecide,
  textBoxWarning,
}: {
  suggestion: TailoringSuggestionDto;
  decision: Decision;
  onDecide: (next: Decision) => void;
  /** This change's entry in `liveTextBoxWarnings`, or null if it has none. */
  textBoxWarning: LiveTextBoxWarning | null;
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
      {textBoxWarning ? (
        <div
          data-testid="textbox-fit-warning"
          data-borderline={textBoxWarning.borderline}
          // Whether the figure this badge COULD have quoted is stale (see
          // textBoxWarningCopy's own doc comment) -- a rejection narrowed
          // the set this box's estimate was computed against. Exposed as
          // its own attribute so a test can pin "no longer quotes a number"
          // without parsing prose.
          data-stale={textBoxWarning.suggestionIds.length < textBoxWarning.originalCount}
          className="mb-2 flex items-start gap-1.5 rounded-md bg-amber-500/15 px-2 py-1 text-xs text-amber-700 dark:text-amber-400"
        >
          <span aria-hidden="true">⚠</span>
          <span>{textBoxWarningCopy(textBoxWarning)}</span>
        </div>
      ) : null}
      {relocated ? (
        <div
          data-testid="relocated-flag"
          className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-600 dark:text-amber-400"
        >
          Placed nearby, not exactly where asked
        </div>
      ) : null}
      <div className="space-y-2 text-sm">
        {/*
          AN INSERTION HAS NO "CURRENT WORDING" TO STRIKE THROUGH. Nothing is
          being replaced -- the anchor paragraph stays exactly as it is and the
          new line goes in after it -- so showing it struck through would say
          the opposite of what the change does. It is shown as context instead,
          because where a new bullet lands is the thing the user is approving.
        */}
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {suggestion.operation === "insert_after" ? "Goes after" : "Current wording"}
          </div>
          <p
            className={cn(
              "text-muted-foreground",
              suggestion.operation === "replace" && "line-through decoration-muted-foreground/40",
            )}
          >
            {suggestion.actualAnchor.expectedText}
          </p>
        </div>
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            {suggestion.operation === "insert_after" ? "New line" : "Suggested wording"}
          </div>
          <p>
            {suggestion.operation === "insert_after"
              ? suggestion.insertedText
              : suggestion.replacementText}
          </p>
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
  onEditJobDescription,
}: {
  application: ApplicationResponse;
  onClose: () => void;
  /**
   * Ticket b42b56b, DECIDED 2026-12-30 (Nicole, git-bug `b14223b`): THE EDIT
   * PATH FOR AN EXISTING JOB DESCRIPTION LIVES HERE, "next to the only thing
   * that reads it."
   *
   * The dashboard used to carry a "Job description" button on every
   * non-terminal row, in both the has-a-posting and the has-none state. It now
   * carries "Add job description" ONLY on rows with no posting -- which is
   * every row this dialog can never open on, because "Tailor resume" is itself
   * gated on `hasPosting`. So the two halves partition cleanly: the card is the
   * entry point for rows with nothing stored, and this dialog is the entry
   * point for rows that have something to change.
   *
   * OPTIONAL, and the default is to render nothing. This dialog is rendered
   * directly by a dozen of its own tests with no page around it; a required
   * prop would make all of them assert a control they are not about, and an
   * always-rendered button with no handler would be a dead control. The
   * dashboard always passes it (see DashboardPage.tsx).
   *
   * The dashboard's handler opens JobDescriptionDialog ON TOP of this one
   * rather than replacing it -- the two are independent siblings there, and
   * stacking is what keeps a half-finished suggestion review alive while its
   * description is corrected underneath, though only in the sense of not
   * discarding it: saving a correction re-runs nothing, so the review it
   * preserves may still be the one aimed at the old text (follow-up filed).
   */
  onEditJobDescription?: () => void;
}) {
  const titleId = useId();
  /**
   * FOCUS ON OPEN / RESTORE ON CLOSE (ticket a5ad779).
   *
   * Lands on the HEADING, not the resume list or the "Close" button.
   * Reasons:
   *  - The heading is the one element that exists in every `Phase`
   *    (picking_resume / loading_suggestions / reviewing / ...), so this is
   *    the only choice that does not depend on which phase happens to be
   *    current the instant the dialog opens.
   *  - It is inert: landing on a resume-picker button risks a stray Enter
   *    acting on a choice the user has not actually looked at yet. The
   *    heading commits to nothing.
   *  - `aria-labelledby={titleId}` on the dialog already means a screen
   *    reader announces "Tailor resume for {company}, dialog" the moment
   *    focus lands anywhere inside it, so moving focus to the heading
   *    itself is redundant with that announcement, not in tension with it --
   *    unlike jumping straight to an interactive control, which some
   *    screen readers would announce before the dialog's own name.
   *
   * `previouslyFocusedElement` is captured with a lazy `useState`
   * initializer so it runs during this component's first render -- before
   * this dialog's own effects (including the one that moves focus below)
   * have run, and therefore before anything here could have changed what
   * was focused. That is what makes it "the element that opened this
   * dialog" rather than some later focus state. CORRECTED (opus review,
   * a5ad779): "runs exactly once" overstated this -- under StrictMode's
   * dev-only double-render the initializer runs twice, but both calls read
   * the same `document.activeElement` (probed against the real app's
   * `<StrictMode>` in `main.tsx`), so the result is unaffected either way.
   * And the lazy form is not load-bearing: a plain `useRef` assigned in the
   * mount effect, immediately before `.focus()`, measured identically in this dialog, ON THIS PAGE -- which is the
   * honest scope. The reviewer then probed the general claim this comment
   * first made ("nothing a sibling effect does can get in ahead of either
   * form") and REFUTED it: a PRECEDING sibling's mount effect runs before a
   * later sibling's, so it gets in ahead of a `useRef`-in-effect capture and
   * cannot get in ahead of a render-time one. That is the one case where the
   * lazy form is genuinely stronger, and the shipped code uses the stronger
   * form. No path on this page mounts both dialogs in a single commit today
   * -- the editor always opens while the tailoring dialog is already mounted
   * -- so nothing here depends on it. Kept the lazy `useState`
   * because it reads more directly as "the thing this effect needs," not
   * because the `useRef` form has a defect.
   */
  const [previouslyFocusedElement] = useState<HTMLElement | null>(() =>
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
    return () => {
      // Only refocus something still attached to the document -- the
      // invoking element can itself have been unmounted while this dialog
      // was open (e.g. the row it belonged to disappeared from a refetch).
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
    // Deliberately depends on nothing but the stable `previouslyFocusedElement`
    // (never reassigned after the lazy initializer runs): this effect must
    // run once on mount and once on unmount, not on every phase change.
  }, [previouslyFocusedElement]);
  const [resumes, setResumes] = useState<ResumeSummaryResponse[] | null>(null);
  const [resumesError, setResumesError] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "picking_resume" });
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [loadingCopyIndex, setLoadingCopyIndex] = useState(0);
  const [projection, setProjection] = useState<Projection>({ kind: "idle" });
  /**
   * Text boxes the full suggestion set would push past their height (ticket
   * a59f5e9), from the SAME score-projection response `projection` reads --
   * no second request. Kept SEPARATE from `Projection` on purpose: this
   * array is present whenever the request itself succeeds, independent of
   * whether scoring succeeded, failed, or was disabled server-side (the
   * document it describes exists either way), so folding it into
   * `Projection`'s "ready"/"unavailable" split would either lose it on a
   * scoring failure or invent a "ready" state with no score in it.
   */
  const [textBoxWarnings, setTextBoxWarnings] = useState<TailoredResumeTextBoxWarningDto[]>([]);
  /**
   * Which projection request is the current one. A second resume pick (or
   * a retry) starts a new suggestions call and a new projection, and the
   * first one may still be in flight -- without this, its slower answer
   * would land on top of the newer set's number, which is the stale-number
   * failure this feature's whole label exists to avoid.
   */
  const projectionRequest = useRef(0);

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

  /**
   * THE SCORE PROJECTION, fired ONCE per suggestion set (ticket 218d9d9).
   *
   * Called with the WHOLE set, never with the approved subset, and never
   * again as the user toggles cards: each call is a paid scoring call, and
   * one per checkbox click is exactly what the ticket refuses. That is
   * also why this is called from here -- right where a suggestion set
   * arrives -- rather than from an effect on `decisions`, which is the
   * shape that would quietly turn into one call per click.
   */
  function startProjection(resumeId: string, suggestions: TailoringSuggestionDto[]) {
    if (suggestions.length === 0) {
      // Nothing to apply, so there is no projected document to score and
      // nothing to spend a call on -- and no text boxes to have checked.
      setProjection({ kind: "idle" });
      setTextBoxWarnings([]);
      return;
    }
    projectionRequest.current += 1;
    const requestId = projectionRequest.current;
    setProjection({ kind: "loading" });
    void (async () => {
      const result = await requestTailoredScoreProjection(
        application.id,
        resumeId,
        // Every suggestion, regardless of the user's decisions: the number
        // answers "what would accepting all of this get me".
        suggestions.map(approvedChange),
        { timeoutMs: PROJECTION_TIMEOUT_MS },
      );
      if (projectionRequest.current !== requestId) return;
      if (!result.ok) {
        setProjection({ kind: "unavailable" });
        setTextBoxWarnings([]);
        return;
      }
      // Set BEFORE the score-specific branch below: this array describes
      // the same `applyApprovedTailoring(resume, ALL suggestions)` document
      // the score does, but it exists whether scoring itself succeeded,
      // failed, or was switched off -- the server computes it before the
      // scoring call ever runs. A caller must still never show it as a
      // guarantee -- see the banner below's own wording.
      setTextBoxWarnings(result.data.textBoxWarnings ?? []);
      if (result.data.projectedScore === null || result.data.projectedComponents === null) {
        // projectedComponents is checked alongside projectedScore, not
        // trusted to follow it: the server sends them as a pair, but this
        // is a parsed network response, and a `kind: "ready"` state that
        // promises components it does not have would be a crash in the
        // before/after block below rather than a missing caption.
        setProjection({ kind: "unavailable" });
        return;
      }
      setProjection({
        kind: "ready",
        baselineScore: result.data.baselineScore,
        projectedScore: result.data.projectedScore,
        baselineComponents: result.data.baselineComponents,
        projectedComponents: result.data.projectedComponents,
      });
    })();
  }

  async function handlePickResume(resumeId: string) {
    setPhase({ kind: "loading_suggestions", resumeId });
    // Any number on screen belongs to the set being replaced.
    projectionRequest.current += 1;
    setTextBoxWarnings([]);
    setProjection({ kind: "idle" });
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
        positioning: null,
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
      // Type-checked rather than trusted, same posture as
      // `projectedComponents` below: this is a parsed network response, and
      // a non-string here would throw inside the render rather than show a
      // missing caption.
      positioning:
        typeof result.data.positioning === "string" && result.data.positioning.trim() !== ""
          ? result.data.positioning.trim()
          : null,
      suggestions: result.data.suggestions,
      refusals: result.data.refusals,
      skipped: null,
    });
    startProjection(resumeId, result.data.suggestions);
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
        .map(approvedChange);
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

  /**
   * `textBoxWarnings` NARROWED TO DECISIONS STILL STANDING (fixed up after
   * review, "the warning does not track the decision it asks you to make").
   * The server's set describes the "accept everything" hypothetical, same
   * as the score projection, and is never re-fetched as cards are
   * toggled -- but unlike the score, this warning is actionable (reject
   * the flagged change), and an alarm that still fires after the user
   * follows its own instruction teaches her to ignore it. So a rejected
   * `suggestionId` is dropped from every warning's list HERE, client-side,
   * no extra request: a warning named by zero remaining ids disappears
   * entirely.
   *
   * `originalCount` is captured BEFORE the filter runs and kept alongside
   * the narrowed `suggestionIds`, which is what lets `textBoxWarningCopy`
   * tell "still the full set the server estimated" apart from "narrowed by
   * a rejection" -- A SECOND REGRESSION CAUGHT BY REVIEW, after F3: the
   * first version of this narrowing let a lone survivor re-claim the
   * ORIGINAL combined `overflowPt` as its own ("This change is estimated to
   * run about 15.8pt..."), which is exactly the sole-quantified-
   * responsibility claim F3 had just ruled out -- just reached by rejection
   * instead of by a multi-change warning in the first place. See
   * `textBoxWarningCopy`'s own doc comment for the fix: once narrowed, the
   * pt figure is dropped rather than re-attributed, because it describes a
   * set of changes that no longer exists.
   */
  const liveTextBoxWarnings: LiveTextBoxWarning[] = useMemo(() => {
    return textBoxWarnings
      .map((warning) => ({
        ...warning,
        originalCount: warning.suggestionIds.length,
        suggestionIds: warning.suggestionIds.filter((id) => decisions[id] !== "rejected"),
      }))
      .filter((warning) => warning.suggestionIds.length > 0);
  }, [textBoxWarnings, decisions]);

  /**
   * `suggestionId` -> the ONE text-box warning that names it (ticket
   * a59f5e9), built from `liveTextBoxWarnings` so a rejected card's badge
   * disappears along with it. A `suggestionId` can appear in at most one
   * entry -- each names the changes inside ONE box, and an anchor
   * paragraph belongs to at most one box -- so `.set()` here never
   * overwrites a previous warning for the same id. What this buys: the
   * SuggestionCard for that change can show the warning right where the
   * decision gets made, not only in the summary banner above it.
   */
  const warningsBySuggestionId = useMemo(() => {
    const map = new Map<string, LiveTextBoxWarning>();
    for (const warning of liveTextBoxWarnings) {
      for (const suggestionId of warning.suggestionIds) {
        map.set(suggestionId, warning);
      }
    }
    return map;
  }, [liveTextBoxWarnings]);

  /** Totals the banner reports (review F2): BOXES, not "changes", are what
   * `liveTextBoxWarnings.length` counts -- one entry per box, which can
   * name more than one change. `liveChangeCount` is the flattened total of
   * `suggestionIds`, which is what the per-card badge count actually is. */
  const liveBoxCount = liveTextBoxWarnings.length;
  const liveChangeCount = liveTextBoxWarnings.reduce(
    (sum, warning) => sum + warning.suggestionIds.length,
    0,
  );

  /**
   * WHAT THE BEFORE/AFTER PAIR IS ALLOWED TO CLAIM (ticket ff3402d), or
   * null when there is no pair to claim anything about.
   *
   * The two numbers are now both measured by the server in one request, so
   * the only thing left between them is the scorer's own sampling noise --
   * and compareMatchScores refuses to call a difference inside that noise
   * a direction. `within_noise` is the state Nicole's "71% to 65%" would
   * have landed in had its before number not been a months-old stored read
   * as well; see SCORE_NOISE_FLOOR for the measurement.
   */
  const comparison =
    projection.kind === "ready" && projection.baselineScore !== null
      ? compareMatchScores(projection.baselineScore, projection.projectedScore)
      : null;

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
        // Ticket 2fbc628: widened from max-w-lg (32rem/512px) to max-w-2xl
        // (42rem/672px) -- Nicole's own words, "we should make the window
        // wider no matter what." `w-full` still wins below that at narrow
        // viewports (the backdrop's own `p-4` plus this value never lets
        // the dialog exceed `100vw - 2rem`), so this is a desktop-only
        // widening in practice: a phone/laptop viewport narrower than
        // 672px + 2rem was already being clamped by `w-full`, and still is
        // -- widening `max-w-lg` could never have been what broke a narrow
        // viewport, and isn't what the responsive pinned-region layout
        // below is guarding against either (that's about the TWO PINNED
        // BLOCKS fitting side by side, which needs its own breakpoint).
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border bg-card text-card-foreground shadow-lg"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2 border-b p-4">
          <h2
            id={titleId}
            ref={headingRef}
            // -1: focusable programmatically (see the effect above) without
            // joining the Tab order -- a heading is not a control, and Tab
            // should still reach "Edit job description" / "Close" first.
            tabIndex={-1}
            className="min-w-0 break-words text-lg font-semibold"
          >
            Tailor resume for {application.company}
          </h2>
          {/*
            Ticket b42b56b (DECIDED 2026-12-30, git-bug `b14223b`): the edit
            path for an existing description -- see `onEditJobDescription`'s
            own doc comment on the props above.

            IN THE HEADER, NOT IN THE RESUME PICKER. The picker is only the
            FIRST phase; the two moments a user most wants to fix a
            description are both later ones -- the `empty_job_description`
            skipped message ("This application has no job description saved,
            so there's nothing to tailor towards"), and a suggestion set that
            came back aimed at the wrong job. A control inside the picker is
            unreachable from either. The header renders in every phase, so
            this is reachable the whole time the dialog is open.

            Grouped with Close in a `shrink-0` row rather than added as a
            third `justify-between` child, which would have pushed Close into
            the middle of the header; the title keeps `min-w-0`/`break-words`
            so a long company name still wraps instead of squeezing these two.
          */}
          <div className="flex shrink-0 items-center gap-1">
            {onEditJobDescription ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="edit-job-description-button"
                onClick={onEditJobDescription}
              >
                Edit job description
              </Button>
            ) : null}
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
        </div>

        {/*
          PINNED, NOT INLINE (ticket 35b4c56, widened by ticket 2fbc628).
          Nicole's own words on the score alone: the note that says it's
          working out what the changes would score "is really small and I
          just wanted to scroll past it." It used to render inside the
          `overflow-y-auto` panel below, which is exactly why it scrolled
          away under the suggestion list. This is the single most
          decision-relevant thing on the screen ("is this worth my time"),
          so it sits between the dialog header and the scroll panel,
          visible the whole time the review is open.

          TICKET 2fbc628 ADDS THE ANGLE (positioning) TO THIS SAME PINNED
          REGION, alongside the score -- it used to live inside the scroll
          panel (see `suggestions-review` below), which is exactly the
          "not visible without scrolling" complaint this ticket exists to
          fix: "if the model read a posting as backend and she knows it is
          full-stack, she should learn that before reading twelve cards."
          Nicole's own words: "I think that we should make the window
          wider no matter what. And if you want to put them side by side,
          great. If you want to put one on top of the other if they're
          thin enough, that's also fine." The two columns below are
          `sm:flex-row` (side by side) at >=640px -- comfortably wide
          enough, now that the dialog itself is wider (see
          `tailored-resume-dialog`'s own `max-w-2xl`, up from `max-w-lg`),
          for both to read without crowding each other or the suggestion
          list underneath -- and `flex-col` (stacked) below that, which is
          the "thin enough" case she explicitly allowed. Either way both
          blocks render inside this ONE pinned div, so both are always
          visible without scrolling, and neither can end up back inside
          the scroll panel by accident.

          SAME GATE AS BEFORE (`activeReviewPhase && phase.kind !== "done"`)
          for the whole pinned region, and for the score sub-block
          specifically -- only the location and the size changed, not when
          it shows or what it says. All three projection states (ready /
          loading / unavailable) render here now; `idle` (no suggestions to
          project, or not asked yet) still renders nothing, which is also
          why the score column can be visually empty (no number) while the
          angle column still has content -- that asymmetry is intentional,
          not a bug.
        */}
        {activeReviewPhase && phase.kind !== "done" ? (
          <div className="border-b p-4" data-testid="score-projection-pinned">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
              {/*
                THE ANGLE (ticket 7bc03a9, moved into the pinned region by
                ticket 2fbc628): the STRATEGY this suggestion set is
                telling, reviewable in one second rather than inferred
                from twelve cards -- see this block's own copy-level
                comment further down (duplicated from the pre-move version
                deliberately unchanged, per 2fbc628's own "out of scope:
                changing what either block says") for why the copy reads
                the way it does.

                NOT rendered at all when there's no positioning (null) --
                same "no block means no gap" posture every other
                conditional block in this dialog already has; an empty
                bordered box with nothing in it would be worse than
                nothing.
              */}
              {activeReviewPhase.positioning !== null ? (
                <div
                  className="min-w-0 rounded-md border bg-muted/40 p-3 sm:flex-1"
                  data-testid="positioning-summary"
                >
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    The angle for this job
                  </p>
                  <p className="mt-0.5 text-sm font-medium" data-testid="positioning-label">
                    {activeReviewPhase.positioning}
                  </p>
                  {activeReviewPhase.suggestions.length > 0 ? (
                    <p
                      className="mt-1 text-xs text-muted-foreground"
                      data-testid="positioning-caption"
                    >
                      Every change below leans this way. Each one still stands on its own, so
                      approve whichever mix you want.
                    </p>
                  ) : null}
                </div>
              ) : null}

              {/*
                THE PROJECTED SCORE (ticket 218d9d9): "is this worth my
                time", answered before she works through twelve cards. Both
                numbers are real scores of real documents, BOTH MEASURED IN
                THE SAME REQUEST (ticket ff3402d) -- the before one is the
                server scoring her unmodified resume, the after one is the
                server scoring the document every suggestion applied
                actually produces.

                AND THE DIFFERENCE IS ONLY CALLED A DIFFERENCE WHEN IT
                CLEARS THE SCORER'S OWN NOISE. compareMatchScores
                (packages/shared) is the arbiter; SCORE_NOISE_FLOOR carries
                the fifteen-sample measurement behind it and the argument
                for the band's width. This banner is the exact thing Nicole
                quoted as "71% to 65%", and a third of all such pairs on a
                document that did not change at all show a drop.

                THE LABEL IS REQUIRED, NOT DECORATION, and it is why the
                caption is rendered in the same block as the number rather
                than anywhere it could be dropped: the projected number
                assumes every card is accepted, so the moment she rejects
                one it describes a file she will not get. It is NOT
                recomputed as she toggles -- scoring is a paid call, and one
                per checkbox click is explicitly refused -- so the label is
                the only thing standing between an honest number and a
                stale one presented as current. Pinning this to the top
                (ticket 35b4c56), and now sharing the pinned region with
                the angle (ticket 2fbc628), must not separate the label
                from the number it qualifies, so they stay in the same
                block here exactly as before -- 2fbc628's own explicit
                non-negotiable.
              */}
              <div className="min-w-0 sm:flex-1" data-testid="score-projection-column">
                {projection.kind === "ready" ? (
                  <div
                    className="rounded-md border border-emerald-600/40 bg-emerald-600/10 p-3"
                    data-testid="score-projection"
                  >
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      If you accept all changes
                    </p>
                    <p
                      className="mt-0.5 text-xl font-semibold"
                      data-testid="score-projection-numbers"
                    >
                      {projection.baselineScore === null
                        ? `This resume would score ${projection.projectedScore}% for this job.`
                        : comparison === "within_noise"
                          ? `No measurable change: ${projection.baselineScore}% before, ${projection.projectedScore}% after.`
                          : `${projection.baselineScore}% to ${projection.projectedScore}% match for this job.`}
                    </p>
                    {projection.baselineScore === null ? (
                      <p
                        className="mt-1 text-xs text-muted-foreground"
                        data-testid="score-projection-no-before"
                      >
                        We couldn't score your original resume this time, so there's no
                        before-number to compare against.
                      </p>
                    ) : comparison === "within_noise" ? (
                      /* BOTH NUMBERS STAY ON SCREEN, and what is withdrawn
                         is the CLAIM, not the data. Hiding the pair would
                         be its own kind of dishonesty; what she cannot be
                         told is which way it moved, because two scorings
                         of one unchanged document differ by this much.

                         "HAS MOVED BY AS MUCH AS", NOT "MOVES BY UP TO".
                         SCORE_NOISE_FLOOR's own header says its figures
                         are "a description, not a bound -- say so whenever
                         you quote them", and this is the one place a USER
                         reads one. "Up to 5" promises 5 is the ceiling;
                         fifteen draws of a bimodal judge on one document
                         cannot promise that. The wording here reports what
                         was observed and claims nothing beyond it. */
                      <p
                        className="mt-1 text-xs text-muted-foreground"
                        data-testid="score-projection-within-noise"
                      >
                        Our scorer has moved by as much as {SCORE_NOISE_FLOOR.total} points when it
                        read an unchanged resume twice, so a difference this small doesn't tell us
                        which way these edits went.
                      </p>
                    ) : null}
                    <MovedComponents
                      before={projection.baselineComponents}
                      after={projection.projectedComponents}
                    />
                  </div>
                ) : projection.kind === "loading" ? (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid="score-projection-loading"
                  >
                    Working out what these changes would score...
                  </p>
                ) : projection.kind === "unavailable" ? (
                  /* Said plainly rather than left as a caption that silently
                     vanished -- and said WITHOUT a retry button, because a
                     retry is another paid call for a number she can do
                     without; the suggestions below are unaffected. */
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid="score-projection-unavailable"
                  >
                    Couldn't work out a score for these changes. The suggestions below are
                    unaffected.
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        <div className="flex-1 overflow-y-auto p-4" data-testid="tailored-resume-scroll-panel">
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
              {/*
                The projection block (ticket 35b4c56) and the positioning
                block (ticket 7bc03a9, relocated by 2fbc628) that used to
                render here are now both pinned above the scroll panel --
                see the block right after the dialog header.
              */}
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
                  {/*
                    THE LAYOUT WARNING (ticket a59f5e9), carrying forward
                    580cff3's own unmet acceptance criterion: that ticket
                    built the detection and deliberately showed it to
                    nobody. Shown BEFORE the list, same "decision-relevant
                    thing first" posture the score projection above takes,
                    and it names which card(s) below are responsible --
                    each one also carries its own badge (see
                    `textbox-fit-warning` on SuggestionCard) so the warning
                    is legible at both the summary and the card.

                    Deliberately says NOTHING about growing the box (OUT of
                    this ticket's scope, argued down on measured evidence in
                    580cff3) and gives the only two honest options: reject
                    the flagged change(s), or keep them and accept a box that
                    may look cramped. Nothing here claims the estimate is
                    right -- see textBoxWarningCopy's own doc comment.

                    COUNTS BOXES, NOT CHANGES, AND SAYS SO (review F2): one
                    `textBoxWarnings` entry can name more than one
                    `suggestionId` (two changes in the same box), so
                    `liveTextBoxWarnings.length` (boxes) and
                    `liveChangeCount` (the flattened total of every
                    suggestionId, which is how many cards actually carry a
                    badge) are two different numbers and both are named
                    rather than one standing in for the other. BOTH ARE
                    LIVE (track `decisions`, see `liveTextBoxWarnings`'s own
                    doc comment): rejecting every change responsible for a
                    box removes that box from the count entirely.
                  */}
                  {liveBoxCount > 0 ? (
                    <div
                      className="mb-4 rounded-md border border-amber-500/40 bg-amber-500/10 p-3"
                      data-testid="textbox-fit-warnings-section"
                    >
                      <p className="text-sm font-medium text-amber-700 dark:text-amber-400">
                        {liveBoxCount} text box{liveBoxCount === 1 ? "" : "es"} in this resume's
                        layout may be affected by {liveChangeCount} change
                        {liveChangeCount === 1 ? "" : "s"} below
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        This comes from a size estimate, not a real Word render, and it can be wrong
                        in either direction -- treat it as worth checking, not as certain. We don't
                        resize these boxes automatically, so the honest choices are to reject{" "}
                        {liveChangeCount === 1 ? "the flagged change" : "the flagged changes"} below
                        (marked with ⚠) or keep {liveChangeCount === 1 ? "it" : "them"} and accept a
                        tighter-looking box.
                      </p>
                    </div>
                  ) : null}

                  {activeReviewPhase.suggestions.length > 0 ? (
                    <ul className="flex flex-col gap-3" data-testid="suggestions-list">
                      {activeReviewPhase.suggestions.map((suggestion) => (
                        <SuggestionCard
                          key={suggestion.suggestionId}
                          suggestion={suggestion}
                          decision={decisions[suggestion.suggestionId] ?? "pending"}
                          onDecide={(next) => decide(suggestion.suggestionId, next)}
                          textBoxWarning={
                            warningsBySuggestionId.get(suggestion.suggestionId) ?? null
                          }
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
              {/*
                Ticket 8b352c9: no `download` attribute, and the label no
                longer names a file. `phase.fileName` is the stale, stored
                `<source>-tailored.docx` name from before 3387ba3 -- the
                server now sends the real, differentiated
                `<Company>-<Role>.docx` name only via Content-Disposition on
                GET .../tailored-resume/file, not in any field this dialog
                has. Telling the user "Download resume-tailored.docx" and
                then handing them a different file is worse than saying
                nothing. `phase.fileUrl` is a same-origin GET to that plain
                server route (tailoredResumeFileUrl), never a blob/object
                URL, so leaving the attribute off just lets the header govern
                -- nothing here can disagree with it because nothing here
                says a name at all.
              */}
              <Button asChild data-testid="download-tailored-resume-link">
                <a href={phase.fileUrl}>Download</a>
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

/**
 * WHICH DIMENSIONS TAILORING ACTUALLY MOVED (ticket 5d0c45f) -- the row
 * or two underneath the before/after total, and the reason this ticket
 * exists.
 *
 * -----------------------------------------------------------------------
 * THE CASE THIS IS BUILT FOR
 * -----------------------------------------------------------------------
 *
 * Nicole ran tailoring twice on 2026-12-18 and got 80% -> 80% and 72% ->
 * 72%. A flat headline is ambiguous between two completely different
 * findings -- "the suggestions changed nothing worth scoring" and "the
 * suggestions worked and the headline is too blunt to show it" -- and
 * every downstream product decision (the length cap, story-level
 * prompting, the truthfulness question) depends on which one it is. A
 * total that stayed 80 with "Keyword coverage 55 -> 80" under it is the
 * second. A total that stayed 80 with nothing under it is the first.
 *
 * -----------------------------------------------------------------------
 * ONLY THE ONES THAT MOVED. THIS IS A HARD CONSTRAINT, NOT A PREFERENCE.
 * -----------------------------------------------------------------------
 *
 * Nicole raised clutter directly: "a table of eight rows where six read
 * 'no change'" is exactly what she objected to. So
 * measurablyMovedMatchScoreComponents (packages/shared) filters to the
 * dimensions whose before and after differ by more than that dimension's
 * own measured noise span, and a run where one dimension moved renders ONE
 * row. Do not add the unchanged ones back for "completeness" -- the
 * unchanged ones are the thing being deliberately left out, and their
 * absence is itself readable (anything not listed did not move).
 *
 * MORE THAN ITS NOISE SPAN, NOT MERELY DIFFERENT (ticket ff3402d). The
 * filter used to be `!==`, which lists a one-point wobble as a finding.
 * 35868e6 scored one unchanged document fifteen times and watched domainFit
 * alone range over 8 points, so `!==` was reporting the scorer arguing with
 * itself as something the user's edits did. See SCORE_NOISE_FLOOR.
 *
 * A ROW CAN APPEAR WHILE THE TOTAL READS "no measurable change", and that
 * is not a contradiction -- skillsMatch is weighted 40, so a clear +10
 * there is only +4 on the total, inside the total's own floor of 5. It is
 * the case this whole component was built for, stated in reverse.
 *
 * WHEN NOTHING MOVED, ONE SENTENCE SAYS SO. That is not a row of "no
 * change" rows by another name: it is a single line, and it is the most
 * diagnostically valuable output this component has -- "the suggestions
 * did not move any dimension of the score" is the finding that says
 * tailoring, as currently prompted, does nothing the scorer can see.
 * Silence here would be indistinguishable from a rendering bug.
 *
 * RENDERS NOTHING AT ALL WITH NO "BEFORE". A request whose baseline
 * scoring call failed has no component breakdown to compare against, and
 * the block above already says so in words ("no before-number to compare
 * against"). Showing the projected components alone would invite reading
 * them as a change from zero.
 */
function MovedComponents({
  before,
  after,
}: {
  before: MatchScoreComponents | null;
  after: MatchScoreComponents;
}) {
  if (before === null) return null;
  const moved = measurablyMovedMatchScoreComponents(before, after);
  if (moved.length === 0) {
    return (
      <p className="mt-1 text-xs text-muted-foreground" data-testid="score-projection-no-movement">
        None of the four things this score is made of moved by more than our scorer's own margin --
        these edits are rewording the same claims.
      </p>
    );
  }
  return (
    <ul className="mt-1 flex flex-col gap-0.5" data-testid="score-projection-components">
      {moved.map((component) => (
        <li
          key={component.key}
          data-testid="score-projection-component"
          className="text-xs text-muted-foreground"
        >
          {component.label}{" "}
          <span className="tabular-nums">
            {component.before} to {component.after}
          </span>
        </li>
      ))}
    </ul>
  );
}
