import { APPLICATION_STATUSES, type ApplicationStatus } from "@friendly-job-finder/shared";

import { STATUS_DOT_CLASS } from "./statusVisuals";

interface StatusSummaryProps {
  /** Count of loaded applications per status (see STATUS_META's 8 statuses). */
  counts: Record<ApplicationStatus, number>;
  meta: Record<ApplicationStatus, { label: string }>;
}

/**
 * The "funnel": one small square per application, filled left to right,
 * top to bottom, wrapping to fit the container -- Nicole's own name for
 * this, and a direct layout port of Claude Duet's own summary grid, not
 * just a color port like the rest of 2026-12-04's changes. Measured
 * directly off Claude Duet's screenshot (pixel-sampled, not eyeballed):
 * squares filled in APPLICATION_STATUSES order, wrapping once a row's
 * width is used up, and -- confirmed by counting colors in the actual
 * grid against the legend's own numbers -- "closed" applications are
 * excluded from it entirely, not rendered as blank/invisible squares.
 * This app's funnel does the same: no square for "closed", and the
 * excluded count isn't otherwise shown here (the per-status filter pills
 * above already show every status's real count, closed included).
 *
 * Replaces the single-proportional-bar version this component originally
 * shipped as (ticket 00bd656) -- Nicole asked for the actual square-grid
 * look after seeing it didn't match what she remembered liking in Claude
 * Duet.
 *
 * "not_interested" (ticket f1c6cc0) is excluded here too, for the same
 * reason "closed" already is: PM's call, no reference screenshot settles
 * it (this status didn't exist in the old app), but "dead end, not
 * activity, don't clutter the activity grid" applies at least as strongly
 * to a user-declined item as it does to an expired posting. Same as
 * closed, its real count isn't hidden anywhere else -- the per-status
 * filter pills above show it.
 *
 * Each status's squares render inside a `display: contents` wrapper
 * (Tailwind's `contents` class): the wrapper exists in the DOM purely to
 * carry `data-testid`/`data-count` per status for tests, but is invisible
 * to layout, so squares from different statuses still wrap into the same
 * continuous grid instead of starting a new row at each status boundary
 * -- matching row 2 of Claude Duet's own grid, which mixes the tail end
 * of one status with the start of the next.
 */
export function StatusSummary({ counts, meta }: StatusSummaryProps) {
  const visibleStatuses = APPLICATION_STATUSES.filter(
    (status) => status !== "closed" && status !== "not_interested",
  );

  return (
    <div data-testid="status-summary" className="mb-6">
      <div
        className="flex flex-wrap gap-0.5"
        role="img"
        aria-label={visibleStatuses
          .map((status) => `${meta[status].label}: ${counts[status]}`)
          .join(", ")}
      >
        {visibleStatuses.map((status) => {
          const count = counts[status];
          return (
            <div
              key={status}
              className="contents"
              data-testid={`status-summary-segment-${status}`}
              data-count={count}
              title={`${meta[status].label}: ${count}`}
            >
              {Array.from({ length: count }, (_, index) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: these squares are purely decorative and interchangeable within a status -- there's no identity to key on beyond position.
                  key={index}
                  aria-hidden="true"
                  className={`h-4 w-2.5 shrink-0 rounded-sm ${STATUS_DOT_CLASS[status]}`}
                />
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}
