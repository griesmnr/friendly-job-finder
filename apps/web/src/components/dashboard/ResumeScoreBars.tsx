import type { ApplicationResumeScoreResponse } from "@friendly-job-finder/shared";
import { useState } from "react";

import { cn } from "@/lib/utils";

/**
 * Fixed `grid-template-columns` shared by EVERY bar row on a card:
 * label | track | number. Opus review (post-merge-gate) caught that the
 * first cut gave each row its OWN independent grid with an `auto`-sized
 * number column -- so a row's `1fr` track width depended on that row's
 * OWN number text, not on any shared measure. Measured in Chromium: at
 * 375px, scores 100 and 97 produced tracks of 207.1px and 214.0px -- the
 * LOWER score drew the LONGER bar, which is the one failure mode that
 * matters for a layout whose entire premise (epic decision 1) is that
 * comparison is carried by bar length.
 *
 * The fix is for all three columns to be governed by ONE grid, with the
 * number column a FIXED width (not `auto`) so it can't resize per row --
 * see ResumeScoreBars' own grid container below, and ResumeScoreBarRow's
 * `className="contents"` wrapper, which makes each row's three cells
 * direct children of that one grid instead of a nested grid of their own.
 *
 * `8.6ch` for the label matches the reference mockup's own
 * `grid-template-columns: 8.6ch 1fr 3ch` exactly (the first cut used
 * `7ch`, truncating names harder than Jay actually approved). The number
 * column is wider than the mockup's `3ch` (`3.25rem`) because this
 * implementation's scores render with a trailing `%` (`"100%"`, 4
 * characters) where the mockup's didn't.
 */
const BAR_GRID_COLUMNS = "grid-cols-[8.6ch_1fr_3.25rem]";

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
  // Which resume's full-name tap-tooltip is open, if any -- lifted up
  // here (not local to each row) so opening one closes any other that
  // was already open. Opus review, Required 3: with this state local to
  // each row, two tooltips could be open at once (measured: two 26px-tall
  // absolute popovers overlapping by 5px, each occluding the bar rows
  // below it) even though the doc comment on the label claimed otherwise.
  const [revealedResumeId, setRevealedResumeId] = useState<string | null>(null);

  if (resumeScores.length === 0) {
    return null;
  }

  // Ticket 36edbc2 (epic 2876bb5's post-merge feedback): the bars arrived
  // with no label at all, so Nicole -- the first real user, seeing her
  // own card with exactly one resume checked -- could not tell what they
  // measured. Her resume is named "Latest Impact"; next to a bare
  // percentage that reads as plausibly as an attribute of the JOB as of
  // her resume's match against it.
  //
  // DESIGN TENSION, resolved here rather than ignored (see the ticket):
  // Nicole's literal ask was a label on EVERY card (option a). But the
  // dashboard is a scanning surface, and a label repeated at 50+ cards is
  // vertical noise she has not yet seen, because she only has one resume
  // today. The thing the label actually fixes -- "what is this bar" --
  // stops being a question the moment a SECOND named, checked resume
  // shows up on the same card: two labeled bars are self-evidently a
  // comparison, the same way the epic's own reasoning (decision 8) notes
  // that a single bar has "nothing to compare against" while multiple
  // bars carry that cue for free. So this renders the label ONLY while
  // exactly one resume is checked (option c, progressive disclosure) --
  // it covers every acceptance criterion here (which is itself scoped to
  // the one-resume case) and costs zero extra lines once a user is
  // checking 2-3 resumes, which is the normal case the comparison layout
  // exists for. Report this choice to Nicole explicitly: this is a
  // judgment call against her literal request, made because the ticket
  // itself invited weighing the tradeoff rather than picking (a) by
  // default, and it is trivially reverted to "always show" (drop the
  // `=== 1` guard) if she'd rather have the per-card label every time.
  const showSingleResumeLabel = resumeScores.length === 1;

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
  // pending bars. Covered by a tied-score fixture (see the test file)
  // so this "first wins" claim is actually guarded, not just asserted in
  // a comment (opus review, M6).
  const winnerId =
    bestMatchScore === null
      ? null
      : (resumeScores.find((score) => score.matchScore === bestMatchScore)?.resumeId ?? null);

  return (
    <div data-testid="resume-score-bars" className="mt-1.5 flex min-w-0 flex-col gap-1">
      {/*
        Ticket 36edbc2: the "resume(s)" device is Nicole's own idea, kept
        verbatim -- it does double duty, explaining today's single bar
        AND advertising that more than one resume can be scored against
        the same job (epic 2876bb5). Deliberately quieter than either the
        resume name (11px) or the score (11.5px) text in the rows below:
        this is scaffolding for a first encounter, not a permanent fixture
        competing with the data it's labeling, which is also why it is
        gone entirely once there is a second checked resume (see
        `showSingleResumeLabel` above).
      */}
      {showSingleResumeLabel ? (
        <p
          data-testid="resume-score-label"
          className="text-[10px] uppercase tracking-wide text-muted-foreground"
        >
          How well did your resume(s) score against this job?
        </p>
      ) : null}
      {/*
        ONE shared grid for every row -- see BAR_GRID_COLUMNS' own comment
        for why this, not a grid-per-row, is what makes track widths
        actually comparable across resumes.
      */}
      <div className={cn("grid items-center gap-x-2 gap-y-1", BAR_GRID_COLUMNS)}>
        {resumeScores.map((score) => (
          <ResumeScoreBarRow
            key={score.resumeId}
            score={score}
            isBest={score.resumeId === winnerId}
            revealed={revealedResumeId === score.resumeId}
            onToggleRevealed={() =>
              setRevealedResumeId((current) => (current === score.resumeId ? null : score.resumeId))
            }
          />
        ))}
      </div>
      {/*
        Epic decision 10: Bars leaves no room for rationale text, so a
        disclosure under the bars opens the full rationale for EVERY
        checked resume, not just the winner. Same established "button +
        aria-expanded + conditionally-rendered content" pattern as the
        pre-Bars match-score toggle this replaces, not a native
        <details>/<summary> -- nothing else in this codebase uses that
        element, and this keeps the open/close state explicit and easy to
        test. Deliberately OUTSIDE the grid above (a plain flow sibling),
        not a grid item -- this is prose, not a fourth column.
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
 * One bar's three grid cells: an auto-truncating name label, a track, and
 * a right-aligned, tabular-numeral score (epic decision 1's "visible
 * track, 4px rounded data-end anchored at the baseline" spec, mirrored
 * from the reference mockup's `.bar-track`/`.bar-fill` -- see the ticket
 * for the link).
 *
 * Renders as `className="contents"` (CSS `display: contents`): this
 * element itself disappears from layout entirely, so its three children
 * below become direct items of the PARENT's grid (ResumeScoreBars' single
 * shared `BAR_GRID_COLUMNS` grid) rather than a grid of their own. That
 * is what makes column widths -- in particular the track's `1fr` -- the
 * SAME for every row on the card, fixing the bug BAR_GRID_COLUMNS'
 * comment describes. `data-testid`/`data-best` still work exactly as
 * before: `display: contents` removes the element's own box, not the
 * element (or its attributes) from the DOM.
 *
 * A pending resume (matchScore null) has no magnitude to draw -- 0 would
 * misreport "not yet scored" as a real, failing score (the same
 * null-vs-zero distinction ticket 12f2508 established, carried over here
 * per-resume) -- so instead of a track+number pair it renders ONE cell,
 * spanning both of those columns (`col-span-2`), with the literal word
 * "Scoring..." (the pending wording this dashboard has always used).
 * That cell is exactly as wide as a scored row's track+number together,
 * so it fits comfortably without needing its own column width (which
 * would otherwise force the shared number column wide enough for ten
 * characters on every row, even the 99% of rows that just need "100%").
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
 * winner to "the app's gold," not a fresh color. `resume-score-bar-fill`
 * carries that class so a test can assert the actual color, not just the
 * `data-best` marker (opus review, M9 -- painting every bar gold passed
 * every test before this, since nothing checked the fill's own class).
 */
function ResumeScoreBarRow({
  score,
  isBest,
  revealed,
  onToggleRevealed,
}: {
  score: ApplicationResumeScoreResponse;
  isBest: boolean;
  revealed: boolean;
  onToggleRevealed: () => void;
}) {
  return (
    <div
      data-testid="resume-score-bar-row"
      data-best={isBest ? "true" : "false"}
      className="contents"
    >
      <ResumeNameLabel
        name={score.resumeName}
        isBest={isBest}
        revealed={revealed}
        onToggle={onToggleRevealed}
        tooltipId={`resume-name-full-${score.resumeId}`}
      />
      {score.matchScore === null ? (
        <span
          data-testid="resume-score-bar-pending"
          className="col-span-2 text-[11px] text-muted-foreground"
        >
          Scoring...
        </span>
      ) : (
        <>
          {/*
            Ticket 36edbc2: was `h-[9px]` with `rounded-sm`/`rounded-r-sm`
            (2px). Nicole, rendered on a real card: "it feels to me like
            kind of an assault... way louder than anything else on the
            card... even the white writing on the buttons above it." 9px
            of solid fill next to 11px/11.5px text (the name/score below,
            NEITHER of which shrank here -- that was a hard constraint)
            was the largest, highest-contrast object on the card, which
            inverts the scanning order she actually wants (title first).
            5px is inside the ticket's 4-6px target band. The radius had
            to shrink with it in lockstep: 2px on a 9px bar is ~22% of
            the height and reads as a bar end; the same 2px on a 5px bar
            is 40%+ and reads as a pill. 1px keeps the same proportion
            (~20%) at the new height, on both the track and the fill's
            trailing corners.
          */}
          <div
            data-testid="resume-score-bar-track"
            className="h-[5px] min-w-0 overflow-hidden rounded-[1px] bg-[#272320]"
          >
            <div
              data-testid="resume-score-bar-fill"
              className={cn("h-full rounded-r-[1px]", isBest ? "bg-[#caa569]" : "bg-[#5d574f]")}
              style={{ width: `${score.matchScore}%` }}
            />
          </div>
          <span
            data-testid="resume-score-bar-number"
            className={cn(
              "text-right text-[11.5px] tabular-nums",
              isBest ? "font-semibold text-[#caa569]" : "text-muted-foreground",
            )}
          >
            {score.matchScore}%
          </span>
        </>
      )}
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
 *    under the row. `revealed`/`onToggle` are owned by ResumeScoreBars,
 *    not local state here, so opening one row's tooltip closes any other
 *    row's that was already open (see that component's own comment).
 *
 * The tooltip's box has a fixed width, capped by the viewport
 * (`w-[min(85vw,20rem)]`, floored at `min-w-[min(85vw,12rem)]` so
 * `break-words` can't collapse it to an unreadably narrow column for a
 * single long unbroken word), and wraps (`whitespace-normal break-words`)
 * rather than a single `nowrap` line -- opus review, Blocker 2: resume
 * names can be up to 200 characters (MAX_RESUME_NAME_LENGTH, with rename
 * now shipped), and an unbounded `nowrap` tooltip measured a
 * 101-character name at 558px of scrollWidth against a 375px phone
 * viewport -- real horizontal PAGE scroll, on the exact AC ("full name
 * reachable on both hover and tap") this fallback
 * exists to satisfy.
 *
 * `aria-controls` points at the tooltip's own stable id so a screen
 * reader's "collapsed"/"expanded" announcement is backed by an actual
 * reference, not a dangling claim -- the tooltip itself stays in the DOM
 * always (not conditionally unmounted) and toggles the native `hidden`
 * attribute, so that id is valid whether or not it's currently shown.
 */
function ResumeNameLabel({
  name,
  isBest,
  revealed,
  onToggle,
  tooltipId,
}: {
  name: string;
  isBest: boolean;
  revealed: boolean;
  onToggle: () => void;
  tooltipId: string;
}) {
  return (
    <span className="relative min-w-0">
      <button
        type="button"
        data-testid="resume-name-label"
        title={name}
        aria-expanded={revealed}
        aria-controls={tooltipId}
        aria-label={`Resume: ${name}`}
        onClick={onToggle}
        className={cn(
          "block w-full truncate text-left text-[11px] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          isBest ? "font-semibold text-foreground" : "text-muted-foreground",
        )}
      >
        {name}
      </button>
      <span
        id={tooltipId}
        data-testid="resume-name-full"
        role="tooltip"
        hidden={!revealed}
        className="absolute left-0 top-full z-10 mt-1 w-[min(85vw,20rem)] min-w-[min(85vw,12rem)] rounded-sm border border-border bg-popover px-2 py-1 text-xs break-words whitespace-normal text-popover-foreground shadow-md"
      >
        {name}
      </span>
    </span>
  );
}
