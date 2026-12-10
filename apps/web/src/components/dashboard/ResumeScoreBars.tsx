import type { ApplicationResumeScoreResponse } from "@friendly-job-finder/shared";
import { useState } from "react";

import { cn } from "@/lib/utils";

/**
 * Ticket 5326e01 (epic 2876bb5, child F) -- the "Bars" dashboard card,
 * Jay's pick over the PM's own recommendation (Compact) from three mocked
 * layouts. THE LAYOUT IS NOT OPEN FOR DEBATE; see the ticket for the full
 * history. One horizontal bar per checked resume (epic decision 1),
 * comparison carried by bar LENGTH, identity by the text label.
 *
 * Renders nothing for an application with no checked resumes (an empty
 * `resumeScores` -- a brand-new account before its first resume is
 * auto-selected, or a user who has unchecked everything) -- there is
 * nothing to compare yet, so no track is drawn at all.
 */
export function ResumeScoreBars({
  resumeScores,
  bestMatchScore,
}: {
  resumeScores: ApplicationResumeScoreResponse[];
  bestMatchScore: number | null;
}) {
  const [rationaleOpen, setRationaleOpen] = useState(false);

  if (resumeScores.length === 0) {
    return null;
  }

  // The checked resume whose bar brightens to gold (epic decision 12).
  // `resumeScores` arrives newest-upload-first (see shared's
  // ApplicationResponse.resumeScores doc comment) and apps/api's own
  // bestScore() picks the first match on a tie in that same order -- so
  // finding the first entry whose matchScore equals the already-computed
  // bestMatchScore reproduces that exact tie-break here, WITHOUT this
  // component re-deriving "which one is best" by scanning for a max
  // itself (the ticket's "do not reimplement [the scoring/sort] client-
  // side" instruction, applied to "who wins," not just to list order).
  // null when nothing is scored yet -- no bar wins over a field of
  // pending bars.
  const winnerId =
    bestMatchScore === null
      ? null
      : (resumeScores.find((score) => score.matchScore === bestMatchScore)?.resumeId ?? null);

  return (
    <div data-testid="resume-score-bars" className="mt-1.5 flex min-w-0 flex-col gap-1">
      {resumeScores.map((score) => (
        <ResumeScoreBarRow
          key={score.resumeId}
          score={score}
          isBest={score.resumeId === winnerId}
        />
      ))}
      {/*
        Epic decision 10: Bars leaves no room for rationale text, so a
        disclosure under the bars opens the full rationale for EVERY
        checked resume, not just the winner. Same established "button +
        aria-expanded + conditionally-rendered content" pattern as the
        pre-Bars match-score toggle this replaces, not a native
        <details>/<summary> -- nothing else in this codebase uses that
        element, and this keeps the open/close state explicit and easy to
        test.
      */}
      <button
        type="button"
        data-testid="resume-score-rationale-toggle"
        aria-expanded={rationaleOpen}
        onClick={() => setRationaleOpen((value) => !value)}
        className="mt-0.5 self-start text-left text-[11px] text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {rationaleOpen ? "Hide resume rationale" : "Why these scores"}
      </button>
      {rationaleOpen ? (
        <div data-testid="resume-score-rationale" className="flex flex-col gap-1 pt-0.5">
          {resumeScores.map((score) => (
            <p
              key={score.resumeId}
              data-testid="resume-score-rationale-row"
              className="text-xs text-muted-foreground"
            >
              <span
                className={cn(
                  "font-medium",
                  score.resumeId === winnerId ? "text-foreground" : undefined,
                )}
              >
                {score.resumeName}
              </span>
              {": "}
              {/*
                Same pending wording as the rest of the dashboard
                ("Scoring...", not "Not scored" -- ticket 12f2508/e740af9):
                a resume that's checked but not yet scored reads as
                pending here too, never as "no rationale" (which would
                imply a scoring call ran and found nothing to say).
              */}
              {score.matchScore === null
                ? "Scoring..."
                : (score.rationale ?? "No rationale available for this score.")}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * One bar: an auto-truncating name label, a track, and a right-aligned,
 * tabular-numeral score (epic decision 1's "visible track, 4px rounded
 * data-end anchored at the baseline" spec, mirrored from the reference
 * mockup's `.bar-track`/`.bar-fill` -- see the ticket for the link).
 *
 * Colors are literal hex via Tailwind's arbitrary-value syntax, matching
 * every other hardcoded color in this directory (see statusVisuals.ts's
 * own comment on why: Tailwind's JIT scanner needs the literal class
 * string in source, not a template-built one). `#272320` (track) and
 * `#5d574f` (non-winning fill) are new here, sampled from the reference
 * mockup's own `--app-track`/`--app-score-lo` tokens, rendered against
 * this app's real dark ground (#171513, ticket 30a62ad). `#caa569` (the
 * winning fill) is NOT new -- it is the exact value STATUS_COLOR_HEX.backlog
 * already uses, per epic decision 12's instruction to brighten the
 * winner to "the app's gold," not a fresh color.
 */
function ResumeScoreBarRow({
  score,
  isBest,
}: {
  score: ApplicationResumeScoreResponse;
  isBest: boolean;
}) {
  // A pending bar (matchScore null) draws an empty track -- there is no
  // magnitude to show yet, and 0 would misreport "not yet scored" as a
  // real, failing score (the same null-vs-zero distinction ticket
  // 12f2508 established, carried over here per-resume).
  const pct = score.matchScore ?? 0;
  return (
    <div
      data-testid="resume-score-bar-row"
      data-best={isBest ? "true" : "false"}
      className="grid grid-cols-[7ch_1fr_auto] items-center gap-2"
    >
      <ResumeNameLabel name={score.resumeName} isBest={isBest} />
      <div className="h-[9px] min-w-0 overflow-hidden rounded-sm bg-[#272320]">
        <div
          className={cn("h-full rounded-r-sm", isBest ? "bg-[#caa569]" : "bg-[#5d574f]")}
          style={{ width: `${pct}%` }}
        />
      </div>
      <span
        data-testid="resume-score-bar-number"
        className={cn(
          "text-right text-[11.5px] tabular-nums whitespace-nowrap",
          isBest ? "font-semibold text-[#caa569]" : "text-muted-foreground",
        )}
      >
        {score.matchScore === null ? "Scoring..." : `${score.matchScore}%`}
      </span>
    </div>
  );
}

/**
 * Epic decision 11: resume names auto-truncate on the bars, with the full
 * name on hover -- AND, the PM's implementation caveat on that accepted
 * decision, a tap fallback, since hover does not exist on touch and the
 * full name would otherwise be unreachable on a phone.
 *
 *  - Hover: the native `title` attribute. No JS needed -- every desktop
 *    browser already shows this on mouseover, and it carries the full,
 *    untruncated name regardless of how the visible text is clipped.
 *  - Tap: `onClick` fires for a touch tap exactly as it does for a mouse
 *    click, so the SAME handler that would otherwise do nothing on touch
 *    toggles a small revealed label with the full name, positioned right
 *    under the row. Tapping again (or tapping a different row) hides it.
 */
function ResumeNameLabel({ name, isBest }: { name: string; isBest: boolean }) {
  const [revealed, setRevealed] = useState(false);

  return (
    <span className="relative min-w-0">
      <button
        type="button"
        data-testid="resume-name-label"
        title={name}
        aria-expanded={revealed}
        aria-label={`Resume: ${name}`}
        onClick={() => setRevealed((value) => !value)}
        className={cn(
          "block w-full truncate text-left text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          isBest ? "font-semibold text-foreground" : "text-muted-foreground",
        )}
      >
        {name}
      </button>
      {revealed ? (
        <span
          data-testid="resume-name-full"
          role="tooltip"
          className="absolute left-0 top-full z-10 mt-1 whitespace-nowrap rounded-sm border border-border bg-popover px-2 py-1 text-xs text-popover-foreground shadow-md"
        >
          {name}
        </span>
      ) : null}
    </span>
  );
}
