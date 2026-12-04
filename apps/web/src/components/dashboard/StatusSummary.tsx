import { APPLICATION_STATUSES, type ApplicationStatus } from "@friendly-job-finder/shared";

import { cn } from "@/lib/utils";
import { STATUS_BAR_COLOR } from "./statusVisuals";

interface StatusSummaryProps {
  /** Count of loaded applications per status (see STATUS_META's 8 statuses). */
  counts: Record<ApplicationStatus, number>;
  meta: Record<ApplicationStatus, { label: string }>;
}

/**
 * A single segmented bar, one colored segment per status, each segment's
 * width proportional to that status's share of all *classified* (one of
 * the 8 known statuses) loaded applications. Deliberately excludes
 * null/unrecognized statuses from the denominator -- this is a summary of
 * where applications sit in the known funnel, not a completeness audit of
 * the data (that's what the subtitle's "Showing X of Y" copy already
 * covers for pagination).
 *
 * `data-count` on each segment carries the real underlying count
 * explicitly, rather than relying on tests parsing a computed percentage
 * out of the inline `style` string.
 */
export function StatusSummary({ counts, meta }: StatusSummaryProps) {
  const total = APPLICATION_STATUSES.reduce((sum, status) => sum + counts[status], 0);

  return (
    <div data-testid="status-summary" className="mb-6">
      <div
        className="flex h-3 w-full overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={APPLICATION_STATUSES.map(
          (status) => `${meta[status].label}: ${counts[status]}`,
        ).join(", ")}
      >
        {APPLICATION_STATUSES.map((status) => {
          const count = counts[status];
          const widthPercent = total > 0 ? (count / total) * 100 : 0;
          return (
            <div
              key={status}
              data-testid={`status-summary-segment-${status}`}
              data-count={count}
              title={`${meta[status].label}: ${count}`}
              className={cn(
                STATUS_BAR_COLOR[status],
                "h-full first:rounded-l-full last:rounded-r-full",
              )}
              style={{ width: `${widthPercent}%` }}
            />
          );
        })}
      </div>
    </div>
  );
}
