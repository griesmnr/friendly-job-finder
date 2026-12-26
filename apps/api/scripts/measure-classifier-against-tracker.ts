// --------------------------------------------------------------------------
// MEASURE THE EMAIL CLASSIFIER AGAINST NICOLE'S OWN JOB TRACKER (ticket
// 1c6551f, split out of ce48a37, under epic c7015f7). READ ONLY -- every
// query runs inside a READ ONLY transaction, so Postgres itself refuses any
// write this script could be made to attempt.
//
//   tsx scripts/measure-classifier-against-tracker.ts --export <path to export.json>
//   tsx scripts/measure-classifier-against-tracker.ts --export <path> --scan <scan uuid>
//
// WHY IT EXISTS. ce48a37 built the classifier and shipped it against
// SYNTHETIC fixtures only (src/email/fixtures.ts -- invented companies,
// example.com domains). Its real precision and recall had never been
// measured against anything. Nicole's tracker export is the only answer key
// that exists, and after the import flow was inverted (75ddaa7) the
// confidence threshold stopped gating an offer she eyeballs row by row and
// started gating a WRITE into the tracker she has said she trusts without
// checking. That moves the whole burden onto the classifier being right.
//
// IT PRINTS AGGREGATES AND NOTHING ELSE -- counts, rates, a confusion
// matrix, a threshold curve. No company, no role, no sender, no URL, no
// date belonging to a single row. The export is gitignored and stays that
// way; the rule Nicole stated is "use the file freely to check the tracker;
// be careful with email addresses, full names, and other PII", and the
// cheapest way to honour it is a report that cannot carry a row even by
// accident. Do not add a `--verbose` that prints rows: this script's output
// gets pasted into git-bug comments, and a git-bug comment is a git object.
//
// WHAT IT CAN AND CANNOT ESTABLISH, which is the single most important
// thing about it:
//
//   RECALL IS MEASURABLE. The tracker lists applications Nicole made. For
//   each one, either the scan produced a matching application row or it did
//   not. That is a fair question with a checkable answer.
//
//   PRECISION IS ONLY PARTLY MEASURABLE, and a precision number computed
//   without saying so is wrong in the flattering direction. The classifier's
//   population is EMAILS over a 90-day window; the tracker's population is
//   APPLICATIONS as of its export date. An email naming a company the export
//   does not contain is not evidence of a false positive -- it is far more
//   likely an application made after the export was taken, or before its
//   earliest row. So this script splits the positives three ways
//   (CONFIRMED / AMBIGUOUS / UNDETERMINED) and refuses to divide.
//
//   THE not_application BUCKET IS STRUCTURALLY UNREADABLE. scan.ts
//   deliberately stores `company: null` and `role: null` on every
//   `not_application` message ("company: verdict.verdict ===
//   'not_application' ? null : verdict.company"), and 50a475c records that
//   `email_import_messages` keeps no subject, body or evidence either. So
//   for a message the classifier discarded there is nothing on disk that
//   names the employer, and the question "did it discard a real
//   application" cannot be answered from the database at all -- only
//   approximated through `sender_domain`, which ATS mail routes through a
//   multi-tenant vendor instead of the employer. The report states the
//   sensitivity of that approximation on its own data (a positive control)
//   rather than letting a zero read as a clean result.
//
// THE THRESHOLD SWEEP IS FREE. `application_confidence` is stored per
// message, and decideFromReading's bands depend on nothing else except
// whether a company was extracted. So every verdict can be recomputed for
// every candidate threshold with no API call and no re-scan -- which is
// what makes a curve the right deliverable here instead of one chosen
// value. This script deliberately does NOT change
// APPLICATION_CONFIDENCE_THRESHOLD: a classifier tuned against the answer
// key is not tested by it, and that property is spendable exactly once.
// --------------------------------------------------------------------------

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Pool, PoolClient } from "pg";
import { closePool, getPool } from "../src/db/client.js";
// Imported, not restated: the consistency check below has to be taken at the
// REAL production threshold, so that changing the constant changes which
// threshold the check is taken at.
import { APPLICATION_CONFIDENCE_THRESHOLD } from "../src/email/classifier.js";
import { companyKey, roleKey } from "../src/validation/applicationMatchKey.js";

export class MeasurementError extends Error {}

// --------------------------------------------------------------------------
// THE POSITIVE CLASS
// --------------------------------------------------------------------------

/**
 * The tracker statuses that mean AN APPLICATION WAS ACTUALLY SUBMITTED, and
 * therefore the only rows an email could possibly exist for.
 *
 * This choice drives every number in the report, so it is a constant with a
 * reason rather than an inline filter. Per the export's own field guide:
 *
 *   - `need`    -- waiting on Nicole. She has NOT applied. No email can exist.
 *   - `backlog` -- found, not applied. Same.
 *   - `short`   -- shortlisted; the tracker now shows these as backlog. Same.
 *   - `closed`  -- the posting came down BEFORE she applied. Same.
 *
 * Those four are not application events and counting them as missed recall
 * would invent a failure. The five below are applications:
 * `sent`/`heard`/`interview`/`offer`/`rejected`. A rejection counts -- it is
 * often the only mail an application ever produced, and it is proof the
 * application existed (see EMAIL_CATEGORIES' `application_rejection`).
 *
 * The export's `date` column means DIFFERENT THINGS by status -- applied
 * date for sent/heard/rejected, prepared date for `need`, found date for
 * backlog/short/closed -- so date arithmetic is only valid once the rows are
 * partitioned this way, never across the whole file.
 */
export const APPLICATION_STATUSES: ReadonlySet<string> = new Set([
  "sent",
  "heard",
  "interview",
  "offer",
  "rejected",
]);

// --------------------------------------------------------------------------
// THE LOOSE COMPANY KEY -- FOR MEASURING ONLY, NEVER FOR DEDUPLICATION
// --------------------------------------------------------------------------

/**
 * Descriptor words a company drops when it signs an email: `Quillbarrow` for
 * `Quillbarrow Technologies`, `Marrowfield` for `Marrowfield.ai`,
 * `Thistledown` for `Thistledown Healthcare` -- the email names the company
 * the way the sender signs itself and the tracker names it the way the
 * posting did.
 *
 * THOSE THREE NAMES ARE INVENTED, and so is every other example in this
 * file. The real pairs this was built from are five companies in Nicole's
 * own tracker, recorded on ticket 1c6551f's own thread -- a company name is
 * row content, so a comment that quoted them would put them in a commit. The
 * shape is what the reader needs; the names add nothing.
 *
 * DELIBERATELY WIDER THAN ed55128's COMPANY_FORM_SUFFIXES, which strips only
 * legal/registered forms (inc, ltd, gmbh) precisely because those are the
 * tokens no two real employers differ by. These are real parts of real names.
 */
const MEASUREMENT_DESCRIPTOR_SUFFIXES: ReadonlySet<string> = new Set([
  "ai",
  "app",
  "bio",
  "digital",
  "global",
  "health",
  "healthcare",
  "io",
  "lab",
  "labs",
  "legal",
  "medical",
  "software",
  "solutions",
  "studio",
  "studios",
  "systems",
  "technologies",
  "technology",
  "works",
]);

/**
 * The shortest stem a glued descriptor strip may leave behind.
 *
 * `Marrowfield.ai` folds to the single token `marrowfieldai` (invented
 * name, see above), because
 * foldPunctuation DELETES periods -- so the descriptor is glued to the stem
 * and the token-wise strip below cannot see it. Stripping it anyway recovers
 * a real match, but it is the one place this key can invent one, so the stem
 * it leaves has to stay long enough to be an employer name: at 3 characters
 * `Dubai` becomes `dub` and `Radio` becomes `rad`, and either could collide
 * with something real. Four is the floor that excludes both. Measured on
 * Nicole's export: this rule fires on exactly one row (a single-token name
 * whose stem then matches a scanned message's company key EXACTLY -- the
 * stem's length is omitted deliberately, since together with the variant
 * pairs recorded on this ticket it would identify the employer), and the
 * report tiers it separately so it can never be mistaken for an exact match.
 */
const MIN_GLUED_STEM_CHARS = 4;

/**
 * companyKey with descriptor suffixes stripped. MEASUREMENT ONLY.
 *
 * DO NOT PORT THIS INTO src/validation/applicationMatchKey.ts. ed55128's
 * review upheld an exact key because every collision found in Nicole's real
 * data came from matching too loosely, and a prefix rule merges
 * `Staff Engineer` with `Staff Engineer, Automation`, which are two real
 * applications. The trade-off is opposite in the two jobs: deduplication
 * must err toward a visible duplicate, while recall measurement must err
 * toward not inventing a miss. Same data, opposite correct answers.
 */
export function looseCompanyKey(company: string): string {
  let tokens = companyKey(company).split(" ");
  while (tokens.length > 1 && MEASUREMENT_DESCRIPTOR_SUFFIXES.has(tokens[tokens.length - 1])) {
    tokens = tokens.slice(0, -1);
  }
  // Then one glued descriptor off the final token -- longest first, so
  // "healthcare" is tried before "health" and leaves the right stem.
  const last = tokens[tokens.length - 1];
  const glued = [...MEASUREMENT_DESCRIPTOR_SUFFIXES].sort((a, b) => b.length - a.length);
  for (const suffix of glued) {
    if (last === suffix) break;
    if (last.endsWith(suffix) && last.length - suffix.length >= MIN_GLUED_STEM_CHARS) {
      tokens = [...tokens.slice(0, -1), last.slice(0, -suffix.length)];
      break;
    }
  }
  return tokens.join(" ");
}

/**
 * Whether two company names plausibly name one employer, for measurement.
 * Equality of the loose key, or one being a whole-word prefix of the other
 * ("eve" vs "eve legal"). The whole-word guard is why "stripe" does not
 * match "striped".
 */
export function looseCompanyMatch(a: string, b: string): boolean {
  const la = looseCompanyKey(a);
  const lb = looseCompanyKey(b);
  if (la === "" || lb === "") return false;
  if (la === lb) return true;
  return `${la} `.startsWith(`${lb} `) || `${lb} `.startsWith(`${la} `);
}

// --------------------------------------------------------------------------
// SHAPES
// --------------------------------------------------------------------------

/** One tracker row, reduced to what a measurement may look at. */
export interface TrackerRow {
  status: string;
  /** Meaning depends on status -- see APPLICATION_STATUSES' comment. */
  date: string | null;
  /** The posting link, or the literal "NO_URL". */
  jobUrl: string | null;
  /** The tracker's own record that a reply actually arrived. */
  firstReply: string | null;
  source: string | null;
  companyKey: string;
  roleKey: string;
}

/** One classified message, reduced the same way. */
export interface ScanMessage {
  verdict: string;
  uncertainReason: string | null;
  category: string;
  /** The share of belief on the applied side, 0-100. */
  confidence: number;
  /** null on every `not_application` row, by scan.ts's design. */
  companyKey: string | null;
  roleKey: string | null;
  senderDomain: string | null;
  receivedOn: string;
  hasApplication: boolean;
}

/** One application row the import created. */
export interface CreatedApplication {
  origin: string;
  companyKey: string;
  roleKey: string | null;
  /** The posting link, where there is one. On email-origin rows there never
   * is: the README calls job_url the safe join key, and it is unavailable on
   * this side, which is why company + role carries the whole measurement. */
  jobUrl: string | null;
}

// --------------------------------------------------------------------------
// PARSING THE EXPORT
// --------------------------------------------------------------------------

function str(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Reads the export into TrackerRows. Keys are computed here, so nothing
 * downstream ever holds a company or role string -- which is most of why
 * the report cannot leak one.
 */
export function parseTrackerExport(json: string): {
  exportedAt: string | null;
  rows: TrackerRow[];
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new MeasurementError("the export is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new MeasurementError("the export is not a JSON object");
  }
  const apps = (parsed as { apps?: unknown }).apps;
  if (!Array.isArray(apps)) {
    throw new MeasurementError("the export has no `apps` array -- is this a tracker export?");
  }
  const rows = apps.map((raw) => {
    const row = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    return {
      status: str(row.status) ?? "",
      date: str(row.date),
      jobUrl: str(row.job_url),
      firstReply: str(row.firstReply),
      source: str(row.source),
      companyKey: companyKey(str(row.co) ?? ""),
      roleKey: roleKey(str(row.role) ?? ""),
    };
  });
  return { exportedAt: str((parsed as { exported_at?: unknown }).exported_at), rows };
}

// --------------------------------------------------------------------------
// RE-DERIVING THE VERDICT AT AN ARBITRARY THRESHOLD
// --------------------------------------------------------------------------

export type SimulatedVerdict = "application" | "uncertain" | "not_application";

/**
 * decideFromReading's bands, applied to a STORED message.
 *
 * It is a deliberate duplication of three lines rather than a call into
 * classifier.ts, because the two take different inputs: decideFromReading
 * reads a live `EmailReading` with a full category distribution, and all
 * this has is the summed `application_confidence` the distribution already
 * collapsed to, plus whether a company came out. Reconstructing a fake
 * EmailReading to reach the real function would be the more misleading
 * shape, so the bands are restated and this comment names the file they
 * must agree with. test/measure-classifier-against-tracker.test.ts pins
 * them against the real decideFromReading at several thresholds, so a
 * divergence fails a test rather than silently skewing a curve.
 */
export function simulateVerdict(
  message: Pick<ScanMessage, "confidence" | "companyKey">,
  threshold: number,
): SimulatedVerdict {
  if (message.confidence >= threshold) {
    // A confident reading with no employer is still a count, not a row --
    // a4a782c overturned the no-ROLE half of that rule and kept the
    // no-COMPANY half.
    return message.companyKey === null ? "uncertain" : "application";
  }
  if (message.confidence <= 100 - threshold) return "not_application";
  return "uncertain";
}

// --------------------------------------------------------------------------
// RECALL
// --------------------------------------------------------------------------

/** How a single tracker row was matched, weakest tier last. */
export interface RecallTally {
  /** Production rule: companyKey AND roleKey both equal. */
  exact: number;
  /** Company agrees under the production key, the title does not. */
  companyOnly: number;
  /** Company agrees only once descriptor suffixes are stripped. */
  looseCompany: number;
  /** No unconsumed created row named this employer at all. */
  missed: number;
  /**
   * Matched ONLY a created row already consumed by another tracker row --
   * i.e. this application has no evidence of its own. Counted as not found,
   * and reported on its own line because it is a different failure from
   * `missed`: the employer IS in the import, but only once, for someone else.
   */
  doubleCovered: number;
  /** The rows in `missed`, for the follow-up partition. */
  missedRows: TrackerRow[];
  /** The rows in `doubleCovered`, kept out of `missedRows` so the
   * sender-domain partition is not asked a question it cannot answer: these
   * rows DO have a message naming the company, which would read as "seen and
   * discarded" when the truth is "seen once, for a different application". */
  doubleCoveredRows: TrackerRow[];
}

/**
 * Scores tracker rows against whatever stands for "the import found this" --
 * created applications for the live figure, application-verdict messages for
 * a simulated threshold.
 *
 * ONE CREATED ROW SATISFIES AT MOST ONE TRACKER ROW. This is the whole
 * reason the function is written as three consuming passes rather than three
 * `found.some(...)` tests, and it is a correction: the non-consuming version
 * shipped first and reported 34/37 where the honest figure is 33/37. The
 * shape that broke it is ordinary and will recur -- a company with TWO `sent`
 * rows in the tracker for which the import created exactly ONE application.
 * That created row matches the first tracker row exactly, and under
 * `some(...)` it then ALSO stood as company-only evidence for the second,
 * so a single row scored two applications as found. Nothing on disk says the
 * second was ever found. A recall measurement that can reuse its evidence
 * overstates recall, which is the one direction this measurement must never
 * err in.
 *
 * EXACT MATCHES ARE CLAIMED FIRST, ACROSS ALL ROWS, before any company-only
 * match is considered -- otherwise an earlier row could consume on the weaker
 * tier a created row that a later row would have matched exactly, and the
 * strict tier would report low for an artefact of row order. Within a pass
 * the first unconsumed candidate wins; this is greedy, not a maximum bipartite
 * matching, which for this data is the same answer and far easier to read.
 *
 * Three tiers, reported separately and never summed silently. The exact tier
 * is what ed55128's production key would call the same application; the
 * company-only tier is mostly a row the import created with a NULL role
 * (a4a782c now allows that, so the title is not there to agree) and partly a
 * genuine title disagreement; the loose tier is the name-variant case. A
 * reader who wants the strictest honest number takes `exact`; one who wants
 * "did the application reach her tracker at all" takes the sum of the three.
 */
export function scoreRecall(
  rows: readonly TrackerRow[],
  found: readonly { companyKey: string; roleKey: string | null }[],
): RecallTally {
  const tally: RecallTally = {
    exact: 0,
    companyOnly: 0,
    looseCompany: 0,
    missed: 0,
    doubleCovered: 0,
    missedRows: [],
    doubleCoveredRows: [],
  };
  const consumed = new Set<number>();
  const claim = (row: TrackerRow, matches: (f: (typeof found)[number]) => boolean): boolean => {
    const index = found.findIndex((f, i) => !consumed.has(i) && matches(f));
    if (index === -1) return false;
    consumed.add(index);
    return true;
  };

  let pending = [...rows];
  const next: TrackerRow[] = [];
  for (const row of pending) {
    if (claim(row, (f) => f.companyKey === row.companyKey && (f.roleKey ?? "") === row.roleKey)) {
      tally.exact++;
    } else next.push(row);
  }
  pending = next.splice(0, next.length);
  for (const row of pending) {
    if (claim(row, (f) => f.companyKey === row.companyKey)) tally.companyOnly++;
    else next.push(row);
  }
  pending = next.splice(0, next.length);
  for (const row of pending) {
    if (claim(row, (f) => looseCompanyMatch(f.companyKey, row.companyKey))) tally.looseCompany++;
    else next.push(row);
  }
  for (const row of next) {
    // Did ANY created row -- consumed or not -- name this employer? If one
    // did, the only reason this row is unmatched is that the evidence was
    // already spent on another application.
    if (found.some((f) => looseCompanyMatch(f.companyKey, row.companyKey))) {
      tally.doubleCovered++;
      tally.doubleCoveredRows.push(row);
    } else {
      tally.missed++;
      tally.missedRows.push(row);
    }
  }
  return tally;
}

/**
 * Collapses application-verdict MESSAGES into the application ROWS the import
 * would create from them, so a simulated threshold can be scored against the
 * tracker on the same footing as the live figure.
 *
 * WITHOUT THIS THE CURVE CONTRADICTS THE HEADLINE, and it did: the live tally
 * reads one application row per employer+title however many emails reported
 * it, while the curve was handing `scoreRecall` one item PER MESSAGE. Three
 * emails about one application therefore offered three things to consume, so
 * the consuming fix in `scoreRecall` -- which corrected the live figure from
 * 34/37 to 33/37 -- left the curve still reading 34/37 sixty lines further
 * down. Both numbers were wrong together before the fix and agreed; the fix
 * made them disagree. That is the more dangerous shape, and the consistency
 * check the report now prints at the production threshold exists to catch
 * this whole class of drift rather than this one instance of it.
 *
 * THE COLLAPSE RULE MIRRORS THE IMPORT, not convenience: messages that agree
 * on (company, role) with a NON-NULL role become ONE row, because ed55128's
 * key would call them the same application and the scan groups them. Every
 * no-role message stays its OWN item -- a4a782c creates a row per such
 * message, since with no title there is nothing to establish that two of them
 * are the same application, and collapsing them would invent a dedup the
 * import does not perform.
 */
export function dedupePositivesAsRows(
  positives: readonly { companyKey: string | null; roleKey: string | null }[],
): { companyKey: string; roleKey: string | null }[] {
  const rows: { companyKey: string; roleKey: string | null }[] = [];
  const seen = new Set<string>();
  for (const positive of positives) {
    if (positive.companyKey === null) continue; // no employer -> no row at all
    if (positive.roleKey === null) {
      rows.push({ companyKey: positive.companyKey, roleKey: null });
      continue;
    }
    const key = `${positive.companyKey}\u001f${positive.roleKey}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ companyKey: positive.companyKey, roleKey: positive.roleKey });
  }
  return rows;
}

export function recallFound(tally: RecallTally): number {
  return tally.exact + tally.companyOnly + tally.looseCompany;
}

// --------------------------------------------------------------------------
// PRECISION, AS FAR AS THE KEY CAN SPEAK
// --------------------------------------------------------------------------

export interface PrecisionTriage {
  /** The company has a row in the export under an application status. */
  confirmed: number;
  /** In the export, but only as need/backlog/short/closed at export time --
   * she may well have applied in the days after. Not a false positive. */
  ambiguous: number;
  /** Absent from the export entirely. The export cannot speak to it. */
  undetermined: number;
  /** Of the non-confirmed ones, how many arrived after the export was taken
   * (i.e. cannot be falsified by it even in principle). */
  nonConfirmedAfterExport: number;
}

export function triagePositives(
  positives: readonly ScanMessage[],
  rows: readonly TrackerRow[],
  exportedAt: string | null,
): PrecisionTriage {
  const applied = rows.filter((r) => APPLICATION_STATUSES.has(r.status));
  const other = rows.filter((r) => !APPLICATION_STATUSES.has(r.status));
  const triage: PrecisionTriage = {
    confirmed: 0,
    ambiguous: 0,
    undetermined: 0,
    nonConfirmedAfterExport: 0,
  };
  for (const message of positives) {
    const key = message.companyKey;
    if (key === null) continue;
    if (applied.some((r) => looseCompanyMatch(key, r.companyKey))) {
      triage.confirmed++;
      continue;
    }
    if (other.some((r) => looseCompanyMatch(key, r.companyKey))) triage.ambiguous++;
    else triage.undetermined++;
    if (exportedAt !== null && message.receivedOn > exportedAt) triage.nonConfirmedAfterExport++;
  }
  return triage;
}

// --------------------------------------------------------------------------
// READING THE SCAN
// --------------------------------------------------------------------------

/** The scan to measure: the newest one, unless named. */
async function resolveScanId(client: PoolClient, requested: string | null): Promise<string> {
  if (requested !== null) return requested;
  const { rows } = await client.query<{ scan_id: string }>(
    `SELECT scan_id FROM email_import_messages
     GROUP BY scan_id ORDER BY count(*) DESC, max(created_at) DESC LIMIT 1`,
  );
  const id = rows[0]?.scan_id;
  if (id === undefined) throw new MeasurementError("no classified messages on this database");
  return id;
}

async function readScanMessages(client: PoolClient, scanId: string): Promise<ScanMessage[]> {
  const { rows } = await client.query<{
    verdict: string;
    uncertain_reason: string | null;
    category: string;
    application_confidence: number;
    company: string | null;
    role: string | null;
    sender_domain: string | null;
    received_on: string;
    has_application: boolean;
  }>(
    `SELECT verdict, uncertain_reason, category, application_confidence,
            company, role, sender_domain,
            to_char(received_at, 'YYYY-MM-DD') AS received_on,
            application_id IS NOT NULL AS has_application
       FROM email_import_messages WHERE scan_id = $1`,
    [scanId],
  );
  return rows.map((row) => ({
    verdict: row.verdict,
    uncertainReason: row.uncertain_reason,
    category: row.category,
    confidence: row.application_confidence,
    companyKey: row.company === null ? null : companyKey(row.company),
    roleKey: row.role === null ? null : roleKey(row.role),
    senderDomain: row.sender_domain,
    receivedOn: row.received_on,
    hasApplication: row.has_application,
  }));
}

/**
 * The applications to score the tracker against, SCOPED TO THE SCANNED USER.
 *
 * The scope is not decoration even though this database holds one user: the
 * whole point of ApplyBot being built multi-user from the start is that it
 * will not, and an unscoped query would then silently score Nicole's tracker
 * against a friend's applications and report it as recall.
 */
async function readApplications(client: PoolClient, scanId: string): Promise<CreatedApplication[]> {
  const { rows } = await client.query<{
    origin: string;
    company: string;
    role: string | null;
    job_url: string | null;
  }>(
    `SELECT a.origin, a.company, a.role, a.job_url
       FROM applications a
      WHERE a.user_id = (SELECT user_id FROM email_import_scans WHERE id = $1)`,
    [scanId],
  );
  return rows.map((row) => ({
    origin: row.origin,
    companyKey: companyKey(row.company),
    roleKey: row.role === null ? null : roleKey(row.role),
    jobUrl: row.job_url,
  }));
}

// --------------------------------------------------------------------------
// THE REPORT
// --------------------------------------------------------------------------

function pct(part: number, whole: number): string {
  return whole === 0 ? "n/a" : `${((100 * part) / whole).toFixed(1)}%`;
}

function countBy<T>(items: readonly T[], key: (item: T) => string): [string, number][] {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * Multi-tenant ATS and job-board sender domains -- vendors, not employers,
 * so naming them here leaks nothing about where Nicole applied. Used only to
 * split the sender population into "routed through a vendor" and "came from
 * the employer or a person", which is what decides whether a sender-domain
 * match can stand in for a company match at all.
 */
const ATS_VENDOR_DOMAIN_FRAGMENTS: readonly string[] = [
  "applytojob",
  "ashbyhq",
  "bamboohr",
  "breezy",
  "dayforce",
  "greenhouse",
  "icims",
  "jobvite",
  "lever.co",
  "myworkday",
  "oraclecloud",
  "paylocity",
  "recruitee",
  "rippling",
  "smartrecruiters",
  "successfactors",
  "taleo",
  "teamtailor",
  "workable",
];

function isVendorDomain(domain: string | null): boolean {
  if (domain === null) return false;
  return ATS_VENDOR_DOMAIN_FRAGMENTS.some((fragment) => domain.includes(fragment));
}

/**
 * Whether any sender domain in the scan plausibly belongs to this employer.
 * A WEAK instrument, which is why the report prints its sensitivity on the
 * same data before using it: ATS mail arrives from a vendor domain, so a
 * miss here is routinely a real application whose confirmation came through
 * Greenhouse. Never report a zero from this without the control beside it.
 */
function senderDomainTouchesCompany(row: TrackerRow, domains: readonly string[]): boolean {
  const loose = looseCompanyKey(row.companyKey);
  if (loose === "") return false;
  const squashed = loose.replace(/ /g, "");
  const first = loose.split(" ")[0];
  return domains.some((domain) => {
    const d = domain.replace(/-/g, "");
    if (squashed.length >= 4 && d.includes(squashed)) return true;
    return first.length >= 5 && d.includes(first);
  });
}

export interface MeasurementInput {
  exportedAt: string | null;
  rows: TrackerRow[];
  messages: ScanMessage[];
  applications: CreatedApplication[];
  scanId: string;
}

export function formatMeasurement(input: MeasurementInput): string {
  const { rows, messages, applications, exportedAt } = input;
  const out: string[] = [];
  const applied = rows.filter((r) => APPLICATION_STATUSES.has(r.status));
  const notApplied = rows.filter((r) => !APPLICATION_STATUSES.has(r.status));
  const emailApps = applications.filter((a) => a.origin === "email");

  out.push("=== BASELINE: the answer key, re-derived from the file ===");
  out.push(`  export taken:           ${exportedAt ?? "(not stated)"}`);
  out.push(`  rows:                   ${rows.length}`);
  for (const [status, n] of countBy(rows, (r) => r.status)) {
    const inClass = APPLICATION_STATUSES.has(status) ? "APPLICATION EVENT" : "not an application";
    out.push(`    ${status.padEnd(10)} ${String(n).padStart(4)}   ${inClass}`);
  }
  const dates = rows.map((r) => r.date).filter((d): d is string => d !== null);
  out.push(
    `  date range:             ${dates.length === 0 ? "n/a" : `${dates.reduce((a, b) => (a < b ? a : b))} .. ${dates.reduce((a, b) => (a > b ? a : b))}`}  (meaning differs by status)`,
  );
  out.push(
    `  no posting URL:         ${rows.filter((r) => r.jobUrl === "NO_URL" || r.jobUrl === null).length} of ${rows.length}`,
  );
  out.push(
    `  firstReply non-null:    ${rows.filter((r) => r.firstReply !== null).length} of ${rows.length}  (the tracker's own record that a reply arrived)`,
  );
  out.push(
    `  distinct company keys:  ${new Set(rows.map((r) => r.companyKey)).size};  distinct (company, role): ${new Set(rows.map((r) => `${r.companyKey}${r.roleKey}`)).size}`,
  );
  out.push("");

  out.push("=== THE POSITIVE CLASS ===");
  out.push(
    `  ${applied.length} rows carry an application status (${[...APPLICATION_STATUSES].sort().join(", ")}).`,
  );
  out.push(
    `  ${notApplied.length} rows do not and CANNOT have produced an email: she had not applied.`,
  );
  out.push(
    `  Of the ${applied.length}: ${applied.filter((r) => r.firstReply !== null).length} are tracker-confirmed to have received a reply,`,
  );
  out.push(
    `  ${applied.filter((r) => r.jobUrl === "NO_URL" || r.jobUrl === null).length} have no posting URL, so they can only be joined on company + role.`,
  );
  out.push("");

  out.push("=== THE SCAN ===");
  out.push(`  scan:                   ${input.scanId}`);
  out.push(`  messages classified:    ${messages.length}`);
  for (const [verdict, n] of countBy(messages, (m) => m.verdict)) {
    out.push(`    ${verdict.padEnd(16)} ${String(n).padStart(4)}   ${pct(n, messages.length)}`);
  }
  for (const [reason, n] of countBy(
    messages.filter((m) => m.uncertainReason !== null),
    (m) => m.uncertainReason ?? "",
  )) {
    out.push(`      uncertain_reason=${reason}: ${n}`);
  }
  const received = messages.map((m) => m.receivedOn);
  out.push(
    `  received range:         ${received.length === 0 ? "n/a" : `${received.reduce((a, b) => (a < b ? a : b))} .. ${received.reduce((a, b) => (a > b ? a : b))}`}`,
  );
  out.push(
    `  applications created:   ${applications.length} (${emailApps.length} origin=email, ${applications.length - emailApps.length} origin=app)`,
  );
  out.push(
    `  of those, role is NULL: ${emailApps.filter((a) => a.roleKey === null).length} -- a4a782c allows a row with a company and no title`,
  );
  out.push("");

  out.push("=== RECALL (measurable): tracker application rows found by the import ===");
  const tally = scoreRecall(applied, emailApps);
  out.push(`  denominator:                      ${applied.length} application rows`);
  out.push(`  exact (companyKey AND roleKey):   ${tally.exact}`);
  out.push(`  company matched, title differed:  ${tally.companyOnly}`);
  out.push(`  company matched only loosely:     ${tally.looseCompany}`);
  out.push(`  only evidence already consumed:   ${tally.doubleCovered}   (see scoreRecall)`);
  out.push(`  not found at all:                 ${tally.missed}`);
  out.push(
    `  RECALL:  ${recallFound(tally)} / ${applied.length} = ${pct(recallFound(tally), applied.length)}   (strictest tier alone: ${tally.exact} / ${applied.length} = ${pct(tally.exact, applied.length)})`,
  );
  // The company-only tier has two populations with different meanings, and
  // calling the whole tier "a row with no title" was wrong on the real data.
  const nullTitled = emailApps.filter((a) => a.roleKey === null);
  const companyOnlyNullTitle = applied.filter(
    (r) =>
      !emailApps.some((a) => a.companyKey === r.companyKey && (a.roleKey ?? "") === r.roleKey) &&
      nullTitled.some((a) => a.companyKey === r.companyKey),
  ).length;
  out.push(
    `    of the ${tally.companyOnly} company-only: ${companyOnlyNullTitle} have a created row with NO title at all`,
  );
  out.push(`    (a4a782c's shape -- nothing to agree), the rest are a real title DISAGREEMENT.`);
  // job_url is documented as the safe join key, and is unavailable here.
  out.push(
    `  JOIN KEY: company + role for all ${applied.length}. job_url is unusable -- ${emailApps.filter((a) => a.jobUrl !== null).length} of ${emailApps.length}`,
  );
  out.push(
    "  email-origin applications carry one, so the export's URLs have nothing to join against.",
  );
  const replied = applied.filter((r) => r.firstReply !== null);
  const repliedTally = scoreRecall(replied, emailApps);
  out.push(
    `  against the subset the tracker CONFIRMS received a reply (${replied.length}): ${recallFound(repliedTally)} / ${replied.length} = ${pct(recallFound(repliedTally), replied.length)}`,
  );
  out.push("  by status:");
  for (const [status] of countBy(applied, (r) => r.status)) {
    const subset = applied.filter((r) => r.status === status);
    const sub = scoreRecall(subset, emailApps);
    out.push(
      `    ${status.padEnd(10)} ${recallFound(sub)} / ${subset.length}  (exact ${sub.exact}, company-only ${sub.companyOnly}, loose ${sub.looseCompany}, evidence-consumed ${sub.doubleCovered}, missed ${sub.missed})`,
    );
  }
  out.push("");

  out.push("=== WHERE THE MISSES WENT ===");
  const domains = [
    ...new Set(messages.map((m) => m.senderDomain).filter((d): d is string => d !== null)),
  ];
  const control = applied.filter((r) => senderDomainTouchesCompany(r, domains)).length;
  out.push(
    `  POSITIVE CONTROL for the sender-domain probe: ${control} of ${applied.length} rows KNOWN to be applications`,
  );
  out.push(
    `  have any matching sender domain at all (${pct(control, applied.length)}). Everything below inherits that ceiling:`,
  );
  out.push(
    "  a 'no trace' verdict means 'no trace this instrument can see', not 'no email existed'.",
  );
  let seenByCompany = 0;
  let domainOnly = 0;
  let noTrace = 0;
  for (const row of tally.missedRows) {
    if (
      messages.some((m) => m.companyKey !== null && looseCompanyMatch(m.companyKey, row.companyKey))
    ) {
      seenByCompany++;
    } else if (senderDomainTouchesCompany(row, domains)) domainOnly++;
    else noTrace++;
  }
  out.push(`  missed rows with a message naming the company:   ${seenByCompany}`);
  out.push(`  missed rows traceable only by sender domain:     ${domainOnly}`);
  out.push(`  missed rows with no trace this probe can see:    ${noTrace}`);
  out.push(
    `  NOTE: company is NULL on all ${messages.filter((m) => m.verdict === "not_application").length} not_application messages (scan.ts, by design),`,
  );
  out.push("  so a discarded real application is INVISIBLE to a company join. That is a storage");
  out.push("  property, not a clean result -- see this file's header.");
  out.push("");

  out.push("=== PRECISION (only partly measurable) ===");
  const positives = messages.filter((m) => m.verdict === "application");
  const triage = triagePositives(positives, rows, exportedAt);
  out.push(`  application verdicts:                                   ${positives.length}`);
  out.push(`  CONFIRMED  (company has an applied row in the export):   ${triage.confirmed}`);
  out.push(`  AMBIGUOUS  (in the export, not yet applied at export):   ${triage.ambiguous}`);
  out.push(`  UNDETERMINED (company absent from the export entirely):  ${triage.undetermined}`);
  out.push(
    `  of the ${triage.ambiguous + triage.undetermined} non-confirmed, ${triage.nonConfirmedAfterExport} arrived AFTER the export was taken`,
  );
  out.push("  and therefore cannot be falsified by it even in principle.");
  out.push(
    `  CONFIRMED RATE (a floor, not precision): ${pct(triage.confirmed, positives.length)}.  REFUTED: see below.`,
  );
  const refutable = positives.filter(
    (m) =>
      m.companyKey !== null &&
      exportedAt !== null &&
      m.receivedOn <= exportedAt &&
      !applied.some((r) => looseCompanyMatch(m.companyKey ?? "", r.companyKey)),
  );
  const refuted = refutable.filter(
    (m) => !rows.some((r) => looseCompanyMatch(m.companyKey ?? "", r.companyKey)),
  );
  out.push("  positives the export could in principle refute (arrived on/before the export,");
  out.push(`  company not an applied row): ${refutable.length}`);
  out.push("  of those, company absent from the tracker ENTIRELY (the strongest false-positive");
  out.push(`  signal available): ${refuted.length}`);
  out.push("");

  out.push("=== CONFIDENCE DISTRIBUTION ===");
  const buckets = new Map<number, number>();
  for (const m of messages) {
    const b = Math.min(100, Math.floor(m.confidence / 10) * 10);
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  for (const b of [...buckets.keys()].sort((a, b) => a - b)) {
    const n = buckets.get(b) ?? 0;
    out.push(
      `  ${String(b).padStart(3)}-${String(b === 100 ? 100 : b + 9).padStart(3)}: ${String(n).padStart(4)} ${"#".repeat(Math.ceil(n / 2))}`,
    );
  }
  out.push("");

  out.push("=== THRESHOLD CURVE (production threshold is 70) ===");
  out.push(
    `  ${"T".padStart(4)} ${"app".padStart(5)} ${"unc".padStart(5)} ${"notapp".padStart(7)}  ${"recall".padStart(7)}  ${"exact".padStart(6)}`,
  );
  let previous = "";
  for (let threshold = 51; threshold <= 100; threshold++) {
    const simulated = messages.map((m) => ({ m, v: simulateVerdict(m, threshold) }));
    const positivesAt = simulated.filter((s) => s.v === "application").map((s) => s.m);
    const sim = scoreRecall(applied, dedupePositivesAsRows(positivesAt));
    const line = `${String(threshold).padStart(4)} ${String(positivesAt.length).padStart(5)} ${String(simulated.filter((s) => s.v === "uncertain").length).padStart(5)} ${String(simulated.filter((s) => s.v === "not_application").length).padStart(7)}  ${`${recallFound(sim)}/${applied.length}`.padStart(7)}  ${String(sim.exact).padStart(6)}`;
    const body = line.slice(4);
    out.push(body === previous ? `  ${line}` : `  ${line}   <-- changes here`);
    previous = body;
  }
  const atProduction = scoreRecall(
    applied,
    dedupePositivesAsRows(
      messages.filter(
        (m) => simulateVerdict(m, APPLICATION_CONFIDENCE_THRESHOLD) === "application",
      ),
    ),
  );
  const sameAsLive =
    atProduction.exact === tally.exact &&
    atProduction.companyOnly === tally.companyOnly &&
    atProduction.looseCompany === tally.looseCompany &&
    atProduction.doubleCovered === tally.doubleCovered &&
    atProduction.missed === tally.missed;
  out.push("");
  out.push(
    `  CONSISTENCY CHECK at the production threshold of ${APPLICATION_CONFIDENCE_THRESHOLD}: the simulation reproduces the live`,
  );
  out.push(
    `  tally ${sameAsLive ? "EXACTLY" : "**NOT** exactly -- SOMETHING IS WRONG, do not trust the curve"}.  simulated ${atProduction.exact}/${atProduction.companyOnly}/${atProduction.looseCompany}/${atProduction.doubleCovered}/${atProduction.missed}  live ${tally.exact}/${tally.companyOnly}/${tally.looseCompany}/${tally.doubleCovered}/${tally.missed}`,
  );
  out.push(
    "  (exact/company-only/loose/evidence-consumed/missed). The curve scores MESSAGES and the",
  );
  out.push("  live figure scores CREATED ROWS, so they agree only while the collapse rule in");
  out.push(
    "  dedupePositivesAsRows still matches what the import does. A mismatch here means it does not.",
  );
  out.push("");

  out.push("=== MARGIN AROUND THE PRODUCTION THRESHOLD ===");
  const below = messages.filter((m) => m.confidence < 70).map((m) => m.confidence);
  const above = messages.filter((m) => m.confidence >= 70).map((m) => m.confidence);
  if (below.length > 0 && above.length > 0) {
    const hi = Math.max(...below);
    const lo = Math.min(...above);
    out.push(`  highest confidence BELOW 70:   ${hi}`);
    out.push(`  lowest confidence AT/ABOVE 70: ${lo}`);
    out.push(
      `  empty band: ${hi + 1}..${lo - 1} contains ${messages.filter((m) => m.confidence > hi && m.confidence < lo).length} of ${messages.length} messages`,
    );
  }
  const noRole = messages.filter((m) => m.companyKey !== null && m.roleKey === null);
  out.push("");
  out.push("  THE SHAPE 50a475c FLAGGED (company named, no role, generic sender -- measured");
  out.push("  there at 97 -> 70, i.e. sitting exactly on the bar):");
  out.push(`    messages with a company and NO role:            ${noRole.length}`);
  const generic = noRole.filter((m) => !isVendorDomain(m.senderDomain));
  const vendor = noRole.filter((m) => isVendorDomain(m.senderDomain));
  out.push(
    `      from a multi-tenant ATS/vendor domain:       ${vendor.length}${vendor.length > 0 ? `   min confidence ${Math.min(...vendor.map((m) => m.confidence))}` : ""}`,
  );
  out.push(
    `      from a NON-vendor (generic/employer) domain: ${generic.length}${generic.length > 0 ? `   min confidence ${Math.min(...generic.map((m) => m.confidence))}` : ""}`,
  );
  out.push(
    `    lowest confidence of ANY no-role message:      ${noRole.length === 0 ? "n/a" : Math.min(...noRole.map((m) => m.confidence))}`,
  );
  out.push("");

  out.push("=== WHAT THIS CANNOT MEASURE ===");
  out.push("  * PRECISION, as a single number. The classifier's population is emails over the");
  out.push("    scan window; the tracker's is applications as of its export date. Positives");
  out.push("    outside that intersection are UNDETERMINED, not false.");
  out.push("  * ANY false negative in the not_application bucket. company and role are stored");
  out.push("    as NULL there, and no subject, body or evidence is kept, so the employer a");
  out.push("    discarded message named is not on disk in any form.");
  out.push("  * Whether a tracker row produced an email at all. This export carries no");
  out.push("    `sentNote` field, so the reachable/unreachable partition can only be bounded");
  out.push("    from below by `firstReply`.");
  out.push("  * Anything about emails that were never applications and never reached the");
  out.push("    tracker -- newsletters, digests, recruiter pitches. The tracker has no row");
  out.push("    for a non-event, so true negatives are uncountable by construction.");
  return out.join("\n");
}

// --------------------------------------------------------------------------
// CLI
// --------------------------------------------------------------------------

export interface MeasurementArgs {
  exportPath: string;
  scanId: string | null;
}

export function parseMeasurementArgs(argv: readonly string[]): MeasurementArgs {
  let exportPath: string | null = null;
  let scanId: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--export") {
      const value = argv[++i];
      if (value === undefined) throw new MeasurementError("--export takes a path");
      exportPath = value;
    } else if (argv[i] === "--scan") {
      const value = argv[++i];
      if (value === undefined) throw new MeasurementError("--scan takes a scan uuid");
      scanId = value;
    } else {
      throw new MeasurementError(`unknown argument: ${argv[i]}`);
    }
  }
  if (exportPath === null) {
    throw new MeasurementError("--export <path to the tracker export json> is required");
  }
  return { exportPath, scanId };
}

export async function runMeasurement(pool: Pool, args: MeasurementArgs): Promise<string> {
  const { exportedAt, rows } = parseTrackerExport(readFileSync(args.exportPath, "utf8"));
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const scanId = await resolveScanId(client, args.scanId);
    const messages = await readScanMessages(client, scanId);
    const applications = await readApplications(client, scanId);
    await client.query("COMMIT");
    return formatMeasurement({ exportedAt, rows, messages, applications, scanId });
  } finally {
    client.release();
  }
}

function isEntryPoint(): boolean {
  if ((import.meta as { main?: boolean }).main === true) return true;
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    console.log(await runMeasurement(getPool(), parseMeasurementArgs(process.argv.slice(2))));
  } catch (err) {
    console.error(err instanceof MeasurementError ? err.message : err);
    process.exitCode = 1;
  } finally {
    await closePool();
  }
}
