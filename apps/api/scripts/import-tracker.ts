// Imports a Claude Duet tracker JSON export into this app's
// applications/status_events tables for Nicole's one account.
//
// A manual tool only Nicole runs by hand when she has a fresh export --
// no HTTP endpoint, no scheduling, no multi-user support (ticket 36e2c49
// scope). Safe to re-run against the same file: a matched entry whose
// mapped status hasn't changed is a true no-op, so running the same
// export twice creates zero new rows the second time.
//
// Usage: tsx scripts/import-tracker.ts <path-to-export.json>
//
// See tracker-export-README.md (gitignored -- Nicole's own field guide,
// not committed) for the real export shape and field semantics this is
// built against.
import { readFileSync } from "node:fs";
import type { ApplicationStatus } from "@friendly-job-finder/shared";
import { closePool } from "../src/db/client.js";
import {
  addStatusEvent,
  createApplication,
  findApplicationByJobUrl,
  findApplicationsWithoutJobUrlByCompanyAndRole,
  findUserByEmail,
  getCurrentApplicationStatus,
  updateApplicationJobUrl,
  updateApplicationNotes,
} from "../src/db/queries.js";
import type { Application } from "../src/db/types.js";

/**
 * Nicole's own account email. Hardcoded, not a flag/env var, because this
 * is explicitly a single-operator tool (ticket 36e2c49: "no handling of
 * multiple users/accounts") -- there is exactly one account to look up.
 */
export const TRACKER_OWNER_EMAIL = "nicole@griesmeyer.org";

/**
 * Claude Duet's stage code -> our ApplicationStatus (ticket 49da638's
 * 8-value set). "short" (shortlisted) and "backlog" both collapse onto
 * our single "backlog" value -- a deliberate decision from the ticket,
 * not an oversight.
 */
const STATUS_MAP: Record<string, ApplicationStatus> = {
  backlog: "backlog",
  short: "backlog",
  need: "needs_action",
  sent: "applied",
  heard: "heard_back",
  interview: "interviewing",
  offer: "offer",
  rejected: "rejected",
  closed: "closed",
};

/** One entry in a tracker export's `apps` array. Field shapes/semantics per tracker-export-README.md. */
export interface TrackerExportEntry {
  co: string;
  role: string;
  status: string;
  job_url?: string | null;
  url?: string | null;
  where?: string | null;
  pay?: string | null;
  date?: string | null;
  firstReply?: string | null;
  resume?: string | null;
  source?: string | null;
  need?: string | null;
  rank?: number | null;
  age?: string | null;
  fit?: string | null;
  by?: string | null;
  pin?: boolean | null;
}

export interface TrackerExport {
  exported_at?: string;
  tracker_updated?: string;
  stage_values?: string[];
  apps: TrackerExportEntry[];
}

export interface ImportSummary {
  created: number;
  updated: Array<{
    company: string;
    role: string;
    from: ApplicationStatus | null;
    to: ApplicationStatus;
  }>;
  unchanged: number;
  skippedAmbiguous: Array<{ company: string; role: string; reason: string }>;
}

/**
 * Maps a Claude Duet status code to ours. Throws, naming the exact
 * unrecognized value and which entry it came from, rather than silently
 * dropping or guessing -- per the ticket's explicit instruction: a status
 * this mapping didn't anticipate must fail loudly, not quietly lose data
 * or be approximated to the nearest known value.
 */
export function mapTrackerStatus(
  code: string,
  entry: Pick<TrackerExportEntry, "co" | "role">,
): ApplicationStatus {
  const mapped = STATUS_MAP[code];
  if (mapped === undefined) {
    throw new Error(
      `Unrecognized tracker status "${code}" on entry "${entry.co} / ${entry.role}". Known codes: ${Object.keys(STATUS_MAP).join(", ")}. Refusing to guess -- extend STATUS_MAP deliberately if this is a real new Claude Duet stage.`,
    );
  }
  return mapped;
}

function isRealUrl(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim() !== "" && value.trim() !== "NO_URL";
}

/**
 * Resolves the one URL field Claude Duet actually means. `job_url` and
 * `url` are the same value (tracker-export-README.md): job_url is just
 * url-or-"NO_URL". job_url is preferred, per the ticket; url is a
 * fallback for the observed case where an entry carries only one of the
 * two fields.
 */
function resolveJobUrl(entry: TrackerExportEntry): string | null {
  if (isRealUrl(entry.job_url)) {
    return entry.job_url.trim();
  }
  if (isRealUrl(entry.url)) {
    return entry.url.trim();
  }
  return null;
}

function dateLabelForStatus(status: string): string {
  // date's meaning depends on status (tracker-export-README.md): there is
  // no separate discovered_at/applied_at field, so the label has to carry
  // that meaning instead of the column name doing it.
  switch (status) {
    case "sent":
    case "heard":
    case "rejected":
      return "Applied date";
    case "need":
      return "Prepared date";
    default: // backlog, short, closed
      return "Found date";
  }
}

/**
 * Builds the notes text stored alongside an application from every
 * sparse, free-text field the export carries beyond co/role/status/url.
 * None of firstReply/resume/source/rank/age/fit/by/pin/where/pay/date
 * gets its own column (ticket 36e2c49: "don't feel obligated to give
 * every one its own column"), but all of them are real information Nicole
 * is handing over, so none of them is silently dropped either.
 */
export function buildNotes(entry: TrackerExportEntry): string | null {
  const lines: string[] = [];
  if (entry.need) lines.push(`Need: ${entry.need}`);
  if (entry.fit) lines.push(`Fit: ${entry.fit}`);
  if (entry.where) lines.push(`Where: ${entry.where}`);
  if (entry.pay) lines.push(`Pay: ${entry.pay}`);
  if (entry.source) lines.push(`Source: ${entry.source}`);
  if (entry.resume) lines.push(`Resume: ${entry.resume}`);
  if (entry.firstReply) lines.push(`First reply: ${entry.firstReply}`);
  if (entry.age) lines.push(`Age: ${entry.age}`);
  if (entry.rank !== undefined && entry.rank !== null) lines.push(`Rank: ${entry.rank}`);
  if (entry.by) lines.push(`Submitted by: ${entry.by}`);
  if (entry.pin) lines.push("Pinned: true");
  if (entry.date) lines.push(`${dateLabelForStatus(entry.status)}: ${entry.date}`);
  return lines.length > 0 ? lines.join("\n") : null;
}

/**
 * Case/whitespace-insensitive (company, role) key, matching exactly what
 * findApplicationsWithoutJobUrlByCompanyAndRole (src/db/queries.ts)
 * compares on -- used here in-process so the import can also catch
 * entries WITHIN THE SAME EXPORT that collide with each other, not just
 * an entry colliding with something already in the database.
 */
function normalizeCompanyRoleKey(company: string, role: string): string {
  return `${company.trim().toLowerCase()}\u0000${role.trim().toLowerCase()}`;
}

/**
 * Merges freshly-built notes into whatever notes already exist on an
 * application, rather than replacing them outright (ticket 36e2c49 review
 * fix #2: a plain overwrite here used to silently erase a manual edit, or
 * anything an earlier sync had written, the moment a later import's notes
 * happened to be shorter or absent).
 *
 * - No new notes content this time (`incoming` is null) -> whatever was
 *   already there is left completely untouched.
 * - New content, nothing there yet -> that content, stamped with the
 *   import date so it's traceable to a particular export.
 * - New content AND something already there -> the new, stamped block is
 *   appended after the old content; nothing is dropped.
 */
export function mergeTrackerNotes(
  existingNotes: string | null,
  incomingNotes: string | null,
  importedAt: Date,
): string | null {
  if (incomingNotes === null) {
    return existingNotes;
  }
  const stamped = `[Imported ${importedAt.toISOString().slice(0, 10)}]\n${incomingNotes}`;
  if (existingNotes === null || existingNotes.trim() === "") {
    return stamped;
  }
  return `${existingNotes}\n\n${stamped}`;
}

/**
 * Imports already-parsed export data for the given owner email. Split out
 * from importTrackerFile so tests can exercise it directly against
 * in-memory fixtures instead of writing temp files for every case.
 *
 * Validation -- the export shape, every entry's status code, AND
 * `exported_at` if present -- all happen BEFORE any database write.
 * `exported_at` moved here deliberately (ticket 36e2c49 review round 3):
 * it used to only get parsed into a Date partway through the per-entry
 * loop, so a malformed timestamp would throw after some entries had
 * already been written, leaving a partial import exactly like an
 * unrecognized status code (which this already guarded against) would.
 */
export async function importTrackerData(
  data: TrackerExport,
  ownerEmail: string,
): Promise<ImportSummary> {
  if (!Array.isArray(data.apps)) {
    throw new Error("Tracker export is missing its apps[] array -- not a recognized export shape.");
  }

  for (const entry of data.apps) {
    mapTrackerStatus(entry.status, entry);
  }

  const importedAt = data.exported_at ? new Date(data.exported_at) : new Date();
  if (Number.isNaN(importedAt.getTime())) {
    throw new Error(
      `Tracker export's exported_at ("${data.exported_at}") is not a valid date -- refusing to start the import rather than fail partway through it.`,
    );
  }

  const user = await findUserByEmail(ownerEmail);
  if (user === null) {
    throw new Error(
      `No existing user found for ${ownerEmail} -- this script only looks up Nicole's account, it never creates one (ticket 36e2c49 scope).`,
    );
  }

  // Review fix #1 (round 2, widened in round 3): scan EVERY entry in this
  // batch up front, before any write, counting normalized (company, role)
  // keys across BOTH job_url and NO_URL entries together -- not just
  // NO_URL entries against each other. A NO_URL entry whose key collides
  // with ANY other entry in the batch (job_url or not) is ambiguous: its
  // only way to match anything is the fuzzy (company, role) fallback, and
  // that fallback can't tell it apart from a sibling entry in the same
  // export any better than it can tell it apart from an existing database
  // row. Scoping the original fix to NO_URL-vs-NO_URL missed exactly the
  // shape tracker-export-README.md's posting-vs-referral warning describes: a posting
  // entry (has a URL) alongside a separate "heard from a referral" record
  // for the same role (no URL) -- those would otherwise silently merge via
  // the NO_URL entry's fallback match finding the job_url entry's newly
  // created (or backfilled, via fix #3 below) row, and keep re-matching it
  // on every later run, flipping its status back and forth forever instead
  // of ever settling into "unchanged".
  const batchKeyCounts = new Map<string, number>();
  for (const entry of data.apps) {
    const key = normalizeCompanyRoleKey(entry.co, entry.role);
    batchKeyCounts.set(key, (batchKeyCounts.get(key) ?? 0) + 1);
  }

  const summary: ImportSummary = {
    created: 0,
    updated: [],
    unchanged: 0,
    skippedAmbiguous: [],
  };

  for (const entry of data.apps) {
    const status = mapTrackerStatus(entry.status, entry);
    const jobUrl = resolveJobUrl(entry);
    const notes = buildNotes(entry);

    if (jobUrl === null) {
      const key = normalizeCompanyRoleKey(entry.co, entry.role);
      const withinBatchCount = batchKeyCounts.get(key) ?? 0;
      if (withinBatchCount > 1) {
        summary.skippedAmbiguous.push({
          company: entry.co,
          role: entry.role,
          reason: `${withinBatchCount} entries in THIS export share company+role "${entry.co} / ${entry.role}" (with or without a job_url) -- this one has no job_url of its own to disambiguate it, skipped rather than guessed.`,
        });
        continue;
      }
    }

    let existing: Application | null;
    // Review fix #3: once a direct job_url match misses, check whether
    // this is really an entry that used to be NO_URL and has just been
    // backfilled with a real link -- rather than assuming it's brand new
    // and creating a duplicate application for a job already tracked.
    let backfillJobUrl = false;

    if (jobUrl !== null) {
      existing = await findApplicationByJobUrl(user.id, jobUrl);
      if (existing === null) {
        const noUrlCandidates = await findApplicationsWithoutJobUrlByCompanyAndRole(
          user.id,
          entry.co,
          entry.role,
        );
        if (noUrlCandidates.length > 1) {
          summary.skippedAmbiguous.push({
            company: entry.co,
            role: entry.role,
            reason: `${noUrlCandidates.length} existing no-URL applications match "${entry.co} / ${entry.role}" -- can't tell which one this URL now belongs to, skipped rather than guessed.`,
          });
          continue;
        }
        if (noUrlCandidates.length === 1) {
          // Round 4: a single no-URL candidate to backfill is only safe to
          // CLAIM if nothing ELSE in this batch is also contending for the
          // same (company, role) identity. Without this check, a batch
          // that re-states an existing no-URL application's own entry
          // (e.g. a "heard" record) ALONGSIDE a brand-new job_url entry
          // for the same company+role would let the job_url entry quietly
          // take over that no-URL application's history -- the exact
          // same-company-same-role collision shape the field guide warned about, just
          // triggered a batch later than the mixA/mixB bugs: the takeover
          // was never reported, and the no-URL entry would be silently
          // and permanently skipped on every future run instead of ever
          // being flagged as the collision it is.
          const key = normalizeCompanyRoleKey(entry.co, entry.role);
          const withinBatchCount = batchKeyCounts.get(key) ?? 0;
          if (withinBatchCount > 1) {
            summary.skippedAmbiguous.push({
              company: entry.co,
              role: entry.role,
              reason: `${withinBatchCount} entries in THIS export share company+role "${entry.co} / ${entry.role}" -- refusing to let this job_url entry silently claim an existing no-URL application's history, skipped rather than guessed.`,
            });
            continue;
          }
          existing = noUrlCandidates[0];
          backfillJobUrl = true;
        }
      }
    } else {
      // Review fix #2 (round 3, defense in depth): a NO_URL entry only
      // ever matches an existing application that ITSELF has no job_url
      // -- the same restricted query fix #3 uses for its backfill check,
      // reused here rather than the old unrestricted
      // findApplicationsByCompanyAndRole. An application that already has
      // a URL is, by the field guide's own account of why job_url is a
      // safe key, a different posting -- not something a URL-less entry
      // should ever be allowed to silently absorb.
      const candidates = await findApplicationsWithoutJobUrlByCompanyAndRole(
        user.id,
        entry.co,
        entry.role,
      );
      if (candidates.length > 1) {
        summary.skippedAmbiguous.push({
          company: entry.co,
          role: entry.role,
          reason: `${candidates.length} existing applications match "${entry.co} / ${entry.role}" with no job_url to disambiguate -- skipped rather than guessed.`,
        });
        continue;
      }
      existing = candidates[0] ?? null;
    }

    if (existing === null) {
      const application = await createApplication({
        userId: user.id,
        company: entry.co,
        role: entry.role,
        notes: mergeTrackerNotes(null, notes, importedAt),
        jobUrl,
      });
      await addStatusEvent({
        applicationId: application.id,
        status,
        source: "manual",
        rawNote: `Imported from tracker export (status: ${entry.status})`,
      });
      summary.created++;
      continue;
    }

    if (backfillJobUrl && jobUrl !== null) {
      await updateApplicationJobUrl(existing.id, jobUrl);
    }

    const currentStatus = await getCurrentApplicationStatus(existing.id);
    if (currentStatus === status) {
      // True no-op on the status/notes front: the only write that can
      // have happened above is a one-time job_url backfill, which itself
      // becomes a no-op on the NEXT run of the same file (by then the
      // direct job_url lookup finds it, so this branch isn't reached
      // again) -- so re-running the same export still converges to zero
      // new rows/status_events.
      summary.unchanged++;
      continue;
    }

    await addStatusEvent({
      applicationId: existing.id,
      status,
      source: "manual",
      rawNote: `Imported from tracker export (status: ${entry.status})`,
    });
    const mergedNotes = mergeTrackerNotes(existing.notes, notes, importedAt);
    if (mergedNotes !== existing.notes) {
      await updateApplicationNotes(existing.id, mergedNotes);
    }
    summary.updated.push({
      company: entry.co,
      role: entry.role,
      from: currentStatus,
      to: status,
    });
  }

  return summary;
}

export async function importTrackerFile(
  filePath: string,
  ownerEmail: string,
): Promise<ImportSummary> {
  const raw = readFileSync(filePath, "utf-8");
  const data = JSON.parse(raw) as TrackerExport;
  return importTrackerData(data, ownerEmail);
}

function printSummary(summary: ImportSummary): void {
  console.log("Tracker import summary:");
  console.log(`  Created: ${summary.created}`);
  console.log(`  Updated (status changed): ${summary.updated.length}`);
  for (const update of summary.updated) {
    console.log(
      `    - ${update.company} / ${update.role}: ${update.from ?? "(none)"} -> ${update.to}`,
    );
  }
  console.log(`  Unchanged: ${summary.unchanged}`);
  console.log(`  Skipped as ambiguous: ${summary.skippedAmbiguous.length}`);
  for (const skipped of summary.skippedAmbiguous) {
    console.log(`    - ${skipped.company} / ${skipped.role}: ${skipped.reason}`);
  }
}

// Only runs the CLI when this file is executed directly (tsx
// scripts/import-tracker.ts ...), not when its functions are imported by
// the test suite -- the standard Node ESM "am I the entrypoint" check.
const isMain = process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const filePath = process.argv[2];
  if (!filePath) {
    console.error("Usage: tsx scripts/import-tracker.ts <path-to-export.json>");
    process.exit(1);
  }
  try {
    const summary = await importTrackerFile(filePath, TRACKER_OWNER_EMAIL);
    printSummary(summary);
  } finally {
    await closePool();
  }
}
