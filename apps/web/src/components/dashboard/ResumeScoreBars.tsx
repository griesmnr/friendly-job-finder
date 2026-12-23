import {
  type ApplicationResumeScoreResponse,
  MATCH_SCORE_COMPONENT_KEYS,
  MATCH_SCORE_COMPONENT_LABELS,
} from "@friendly-job-finder/shared";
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
 * Orders `resumeScores` for DISPLAY -- the actual ask behind ticket
 * b1c1c02 ("when a better resume comes in, we put that one on the top").
 * Highest `matchScore` first; a resume that hasn't scored yet (`matchScore
 * === null`) always sinks to the bottom, below every real score INCLUDING
 * 0 -- `matchScore` is 0-100 or null (see ApplicationResumeScoreResponse's
 * own doc comment in packages/shared), so treating null as 0 here would
 * rank a not-yet-scored resume as the worst fit, which is exactly the
 * false claim this ticket's acceptance criteria rule out. `ResumeScoreBarRow`
 * already keeps "Scoring..." visually distinct from a real score; this
 * ordering has to agree with that distinction, not undercut it.
 *
 * Ties (equal matchScore, including two still-pending entries, which this
 * treats as tied at "no score") break on the entry's OWN INDEX in the
 * ORIGINAL `resumeScores` array -- NOT `resumeId`. Opus review (round 1)
 * caught that a `resumeId` string compare is a real, deterministic
 * secondary key but the WRONG one: it disagrees with the server's own tie
 * order (apps/api's queries.ts:1105, `ORDER BY a.id, r.created_at DESC,
 * r.id DESC`) whenever two checked resumes share a `created_at` (uploaded
 * together) and the two orderings land on opposite resumes -- `r.id DESC`
 * vs `resumeId` ASCENDING is exactly inverted. Measured concretely: with
 * `winnerId` (below) picking the first tied-for-best entry in the
 * ORIGINAL order, a `resumeId`-keyed sort could put that exact winner on
 * row 2 while row 1 (a different, non-winning resume) rendered first --
 * the gold bar on the BOTTOM bar of a tied pair, deterministically,
 * defeating the whole "just look, don't compare" premise this ticket
 * exists for.
 *
 * Using each entry's ORIGINAL INDEX as the tie-break instead means ties
 * keep exactly the relative order the server already sent them in --
 * whatever that order's own tie-break happens to be (`r.id DESC`, or
 * anything else apps/api's query ever changes it to) is inherited for
 * free, with no need to duplicate that SQL ordering in client code. It
 * also, as a direct consequence, GUARANTEES `winnerId` (first tied-for-
 * best entry in original order) is always `orderedScores[0]` whenever
 * there's a tie for the top score -- the gold bar and the top bar can no
 * longer disagree.
 *
 * The explicit index key is equivalent in BEHAVIOUR to returning 0 and
 * leaning on `Array.prototype.sort`'s guaranteed stability (ES2019+, and
 * already relied on by `compareByBestMatchScore` in DashboardPage.tsx):
 * the indices are captured from the very array being sorted, so both
 * preserve INPUT order within an equal-score group, and neither recovers
 * server order if the input was not already in it. An earlier draft of
 * this comment claimed the explicit key was stronger; it is not, and a
 * reviewer disproved it by replacing the tie-break with `return 0` and
 * watching all 152 tests still pass. It is kept because it states the
 * intent at the call site and survives anyone swapping in a sort that is
 * not stable -- not because it buys a guarantee stability does not.
 *
 * SORTED CLIENT-SIDE, deliberately: this runs over one application's
 * already-fetched `resumeScores` array (length = however many resumes the
 * user has checked, at most 3 per epic decision 1), the exact same
 * "re-sort what's already on the page, don't refetch" pattern
 * `compareByBestMatchScore` (DashboardPage.tsx) already uses for the
 * application-level "Best match" toggle. It does NOT touch
 * `listApplications()`'s request at all, which is the one thing ticket
 * b1c1c02's handover warning (from 8535a56's reviewer) says this ticket
 * must not do -- that request's `?limit=1000`, unsorted window is load-
 * bearing for `pollOutstandingScores`' episode bound, and asking the
 * SERVER to order by score would reopen the exact defect three review
 * rounds just closed. Nothing here changes what `listApplications()` asks
 * for or how many rows it returns; it only re-orders an array already in
 * memory.
 *
 * Returns a NEW array -- never mutates `resumeScores` in place -- because
 * `ResumeScoreBars`' own `winnerId` computation below depends on finding
 * the FIRST tied-for-best entry in the ORIGINAL, server-given (newest-
 * upload-first) order, mirroring apps/api's own `bestScore()` tie-break.
 * Sorting the same array this function returns would be safe on its own,
 * but computing `winnerId` would then have to happen before this runs
 * (order matters), so it's cleaner for this to hand back a fresh array and
 * leave the input untouched.
 */
function sortResumeScoresForDisplay(
  resumeScores: readonly ApplicationResumeScoreResponse[],
): ApplicationResumeScoreResponse[] {
  return resumeScores
    .map((score, originalIndex) => ({ score, originalIndex }))
    .sort((a, b) => {
      if (a.score.matchScore !== b.score.matchScore) {
        if (a.score.matchScore === null) return 1;
        if (b.score.matchScore === null) return -1;
        return b.score.matchScore - a.score.matchScore;
      }
      return a.originalIndex - b.originalIndex;
    })
    .map(({ score }) => score);
}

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
 *
 * ALSO RENDERS NOTHING WHEN `hasPosting` IS FALSE (ticket 6b20ce5). An
 * application with no `application_postings` snapshot can never be
 * scored -- sweepMissingScores' own query INNER JOINs that table (see
 * findUnscoredScorePairsForUser in apps/api/src/db/queries.ts) -- so
 * EVERY entry `resumeScores` could hold for such an application has
 * `matchScore: null` and always will. Drawing those as pending bars would
 * render "Scoring..." for a score that will never arrive: the exact
 * never-finishing state this ticket exists to stop. There is nothing
 * dishonest about rendering nothing here instead -- unlike the terminal-
 * status/no-jobUrl cases elsewhere on the card, this is not "temporarily
 * unavailable," it is "there is nothing to show, and never will be" --
 * and per Nicole's own direction (2026-12-21) the card's job is to make
 * the row's PROVENANCE visible (ApplicationRow's own "Added from email"
 * line), not to explain what scoring couldn't do.
 *
 * Ticket 01c4324 pulled this component's own "How well did your
 * resume(s) score against this job?" label out to a single header above
 * the whole list, on the PM's read of a question Nicole was never
 * actually asked cleanly (the preceding discussion had framed the
 * per-card label as a density cost, so "every card, or one header above
 * the list?" landed pre-loaded, and she answered a different question
 * than the one on screen). Ticket 03840dc reverts it: once she saw the
 * header live, she said plainly she liked the per-card version better
 * and asked for it back, "centered in the card." That is restored below
 * -- this component owns the label again, unconditionally, on every card
 * with scored resumes, and DashboardPage no longer carries any copy of
 * this sentence. Do not re-extract this to a list-level header on
 * density grounds alone; she has now seen both renders and chosen this
 * one with full information. If that changes, it will be because she
 * raises it, not because a diff looks tidier with one copy instead of
 * many.
 */
export function ResumeScoreBars({
  resumeScores,
  bestMatchScore,
  hasPosting,
}: {
  resumeScores: ApplicationResumeScoreResponse[];
  bestMatchScore: number | null;
  /** See this component's own doc comment above -- ticket 6b20ce5. */
  hasPosting: boolean;
}) {
  const [rationaleOpen, setRationaleOpen] = useState(false);
  // Which resume's full-name tap-tooltip is open, if any -- lifted up
  // here (not local to each row) so opening one closes any other that
  // was already open. Opus review, Required 3: with this state local to
  // each row, two tooltips could be open at once (measured: two 26px-tall
  // absolute popovers overlapping by 5px, each occluding the bar rows
  // below it) even though the doc comment on the label claimed otherwise.
  const [revealedResumeId, setRevealedResumeId] = useState<string | null>(null);

  // Ticket 6b20ce5: checked BEFORE the empty-resumeScores check below, not
  // after -- order doesn't change the result (both return null) but this
  // one is the never-finishing-score defect's actual fix, so it reads as
  // the primary guard, not an afterthought bolted beneath the pre-existing
  // one.
  if (!hasPosting || resumeScores.length === 0) {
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
  // pending bars. Covered by a tied-score fixture (see the test file)
  // so this "first wins" claim is actually guarded, not just asserted in
  // a comment (opus review, M6).
  const winnerId =
    bestMatchScore === null
      ? null
      : (resumeScores.find((score) => score.matchScore === bestMatchScore)?.resumeId ?? null);

  // Display order only (ticket b1c1c02) -- best score first, pending
  // resumes last, stable on ties. Computed fresh every render straight off
  // the current `resumeScores` prop, with no memoization gate on top: that
  // is precisely what makes a score landing through `pollOutstandingScores`'
  // refetch (8535a56) re-sort with no reload, rather than only sorting once
  // at first paint. `winnerId` above is untouched by this -- it was already
  // computed against the ORIGINAL, server-given order -- and
  // `sortResumeScoresForDisplay`'s own tie-break (original index, not
  // `resumeId`) is specifically what keeps `orderedScores[0]` and
  // `winnerId` pointing at the same resume whenever there's a tie for the
  // top score (opus review, round 1: a `resumeId`-keyed tie-break could
  // disagree with `winnerId` here, painting the gold bar on a lower row
  // than the top one -- see that function's own doc comment).
  const orderedScores = sortResumeScoresForDisplay(resumeScores);

  return (
    <div data-testid="resume-score-bars" className="mt-1.5 flex min-w-0 flex-col gap-1">
      {/*
        Ticket 36edbc2: the "resume(s)" device is Nicole's own idea, kept
        verbatim -- it does double duty, explaining a single checked
        resume AND advertising that more than one can be scored against
        the same job (epic 2876bb5). Deliberately quieter than either the
        resume name (11px) or the score (11.5px) text in the rows below:
        this labels the section, it doesn't compete with the data in it.
        Rendered unconditionally -- on every card, regardless of how many
        resumes are checked -- per the PM's explicit ruling over the
        implementation's own first-cut "only while exactly one checked"
        (progressive disclosure): the "(s)" construction exists
        specifically to read correctly in both the singular and plural
        case in one string, so hiding it in the plural case would make
        that device dead weight.

        Centred (`text-center`) per ticket 845838f, and AGAIN per ticket
        03840dc: 01c4324 pulled this label out to a single left-aligned
        header above the whole list, on the strength of a density
        argument and a question Nicole was never asked cleanly. Once she
        saw that header live, she said she liked the per-card, centred
        version better and asked for it back -- a decision made with
        more information than the one that removed it, and not to be
        re-litigated on density grounds (she has explicitly said density
        is not a concern and expects cards to keep growing).

        text-[10px] uppercase tracking-wide, not the header's text-sm
        sentence case -- that larger, plainer treatment was picked
        *because* a header appears once; this treatment is the one that
        reads correctly repeated fifty times down a card list.
      */}
      <p
        data-testid="resume-score-label"
        className="text-center text-[10px] uppercase tracking-wide text-muted-foreground"
      >
        How well did your resume(s) score against this job?
      </p>
      {/*
        ONE shared grid for every row -- see BAR_GRID_COLUMNS' own comment
        for why this, not a grid-per-row, is what makes track widths
        actually comparable across resumes.
      */}
      <div className={cn("grid items-center gap-x-2 gap-y-1", BAR_GRID_COLUMNS)}>
        {orderedScores.map((score) => (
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
        /*
         * Ticket 845838f: Nicole asked to centre this toggle, but its text
         * CHANGES on click ("Why these scores" -> "Hide resume rationale"),
         * so a plain `self-start`-less centred box would recentre itself
         * around a wider string and visibly jump sideways out from under
         * the user's cursor at the exact moment they click it.
         *
         * Fix: `self-center` (override the flex-col parent's default
         * `align-items: stretch`, same role `self-start` played before) so
         * the box hugs its content and centres horizontally, PLUS a fixed
         * `min-w-[107px]` so that content-hugged width never changes
         * between the two strings -- only the text inside swaps.
         *
         * 107px = ceil(106.3125px), "Hide resume rationale" (the longer of
         * the two strings) measured as the actual rendered width of this
         * exact button (`getBoundingClientRect().width`, Chromium,
         * `text-[11px]` with this app's real compiled Tailwind, no custom
         * font-family) -- not a guessed `ch` value, which would be wrong
         * here since the two strings differ in character WIDTHS as well as
         * count (e.g. "i" vs "h"). "Why these scores" measures 85.25px at
         * the same font, so 107px comfortably fits both with zero clipping
         * and the shorter string centres inside the reserved space.
         */
        className="mt-0.5 min-w-[107px] self-center text-center text-[11px] text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {rationaleOpen ? "Hide resume rationale" : "Why these scores"}
      </button>
      {rationaleOpen ? (
        <div data-testid="resume-score-rationale" className="flex flex-col gap-1 pt-0.5">
          {/*
            Same display order as the bars grid above (`orderedScores`,
            not the raw `resumeScores` prop) -- the rationale disclosure
            is meant to read in the same best-first order a user just saw
            in the bars, not a second, independent ordering of the same
            resumes.
          */}
          {orderedScores.map((score) => (
            <div key={score.resumeId} className="flex flex-col gap-0.5">
              <p data-testid="resume-score-rationale-row" className="text-xs text-muted-foreground">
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
              <ScoreDiagnostics score={score} />
            </div>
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

/**
 * THE DIAGNOSTIC HALF OF ONE RESUME'S ENTRY IN THE "WHY THESE SCORES"
 * EXPANDER (ticket 5d0c45f): the four sub-scores the total was derived
 * from, and what the scorer said is MISSING.
 *
 * -----------------------------------------------------------------------
 * WHERE THIS IS AND ISN'T ALLOWED TO APPEAR -- A HARD CONSTRAINT
 * -----------------------------------------------------------------------
 *
 * Nicole raised clutter directly and set the rule: the dashboard CARD
 * keeps the total as the only number on it. Everything here renders ONLY
 * inside the already-existing, collapsed-by-default "Why these scores"
 * disclosure -- it is a child of that `rationaleOpen` branch and of
 * nothing else, so a card at rest looks byte-identical to how it looked
 * before this ticket. Do not lift any of this out to the card itself, or
 * to a summary line above the disclosure, on the grounds that it is "only
 * four small numbers": that is exactly the change the ticket forbids.
 *
 * -----------------------------------------------------------------------
 * WHY THE GAPS LIST IS HERE AT ALL
 * -----------------------------------------------------------------------
 *
 * `rationale` ("what lines up, and what is missing") was already surfaced
 * in this disclosure before this ticket -- the ticket's claim that nothing
 * surfaces it is true of `strengths` and `gaps`, not of `rationale`. So
 * the half that was genuinely bought and discarded is `gaps`: the
 * screener-visible objections, in a list, which is the part that says
 * whether the shortfall is wording-shaped (tailoring can close it) or
 * credentials-shaped (it cannot). `strengths` is deliberately NOT shown --
 * it is the half the headline number and the bar already communicate, and
 * four numbers plus a rationale plus two lists per resume is the clutter
 * the constraint above exists to prevent.
 *
 * Renders nothing at all for a pair with no components (an unscored pair,
 * whose row says "Scoring..." above) -- not a row of dashes, and not four
 * zeroes, which would be a false claim of a measurement that has not
 * happened, the same null-vs-zero rule the bars themselves follow.
 */
function ScoreDiagnostics({ score }: { score: ApplicationResumeScoreResponse }) {
  const gaps = score.gaps ?? [];
  if (score.components === null && gaps.length === 0) return null;
  return (
    <>
      {score.components === null ? null : (
        <ul
          data-testid="resume-score-components"
          /*
            A plain wrapped row of "Label 72" pairs, not a table or a second
            set of bars. Bars here would compete with the real bars three
            lines above -- the ones whose whole premise (epic decision 1) is
            that bar length is the comparison -- and a four-row table inside
            a disclosure inside a card is more structure than four integers
            justify. `tabular-nums` so the numbers line up down a column of
            several resumes.
          */
          className="flex flex-wrap gap-x-3 gap-y-0.5 pl-2 text-[11px] text-muted-foreground"
        >
          {MATCH_SCORE_COMPONENT_KEYS.map((key) => (
            <li key={key} data-testid="resume-score-component">
              {MATCH_SCORE_COMPONENT_LABELS[key]}{" "}
              <span className="tabular-nums text-foreground">{score.components?.[key]}</span>
            </li>
          ))}
        </ul>
      )}
      {gaps.length === 0 ? null : (
        /*
          Joined into one sentence rather than rendered as a nested <ul>:
          these are short noun phrases ("no Kubernetes experience"), there
          are typically two or three, and a bulleted list inside a
          disclosure inside a card reads as more structure than the content
          has. The leading "Missing:" is what names them -- without it a
          bare list of phrases under a rationale reads as a continuation of
          the rationale.
        */
        <p data-testid="resume-score-gaps" className="pl-2 text-[11px] text-muted-foreground">
          <span className="font-medium">Missing:</span> {gaps.join("; ")}
        </p>
      )}
    </>
  );
}
