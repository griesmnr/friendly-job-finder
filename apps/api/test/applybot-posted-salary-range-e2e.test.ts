import type { SalaryAsk } from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import type { FieldMapperOutcome, FieldMapping } from "../src/applybot/fields/mapper.js";
import { buildFillPlan } from "../src/applybot/fields/plan.js";
import { claimStructuralAll } from "../src/applybot/fields/structural.js";
import type {
  FieldInventory,
  InventoryControl,
  StructuralClaim,
} from "../src/applybot/fields/types.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createApplication,
  createUser,
  findPostedSalaryRangeForApplication,
  upsertSearchPreferences,
} from "../src/db/queries.js";
import { runJobSearch } from "../src/search/run.js";
import type {
  JobSource,
  NormalizedJob,
  SearchCriteria,
  SourceSearchResult,
} from "../src/sources/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket 13990ad. docs/applybot-form-filling.md §4.4 lets a user ask
// ApplyBot to answer a salary question at the posting's range
// bottom/midpoint/top. Child #2 (1a7b0e8) implemented those rules as pure
// functions in src/applybot/fields/plan.ts, and they were tested by
// handing a PostedSalaryRange straight to buildFillPlan -- which is
// exactly why the gap this ticket fixes survived undetected: nothing
// proved the range could ever ARRIVE there from a real posting.
//
// THIS FILE IS THE PROOF THAT IT NOW DOES. Every test below starts at
// runJobSearch (a fake JobSource standing in for Ashby/Lever/etc., the
// same discipline test/search-run.test.ts uses) or at a hand-added
// application, and ends at buildFillPlan's resolved plan entry.
// `findPostedSalaryRangeForApplication` -- added by this ticket -- is the
// ONLY source of the `postedSalaryRange` input anywhere in this file; no
// test constructs a PostedSalaryRange literal and hands it to buildFillPlan
// directly, which is what the existing unit tests in
// test/applybot-fill-plan.test.ts do and why they could not have caught
// this.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  await pool.query("SELECT 1 FROM application_postings LIMIT 0");
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "search_preferences",
    "search_runs",
  ]);
});

afterAll(async () => {
  await closePool();
});

/** A fake JobSource, same shape as test/search-run.test.ts's FakeSource. */
class FakeSource implements JobSource {
  constructor(
    readonly dataSource: NormalizedJob["dataSource"],
    private readonly jobs: NormalizedJob[],
  ) {}
  async search(_criteria: SearchCriteria): Promise<SourceSearchResult> {
    return { jobs: this.jobs, skipped: [], skipRate: 0 };
  }
}

let postingCounter = 0;
function posting(
  dataSource: NormalizedJob["dataSource"],
  overrides: Partial<NormalizedJob> & { title: string },
): NormalizedJob {
  postingCounter += 1;
  return {
    externalId: `ext-${postingCounter}`,
    dataSource,
    description: "",
    company: "Acme",
    jobUrl: `https://jobs.example.com/${dataSource}/${postingCounter}`,
    postedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

async function searcherWithPreferences(email: string) {
  const user = await createUser(email);
  await upsertSearchPreferences({
    userId: user.id,
    titleInclude: ["Software Engineer"],
    nearLocations: [],
    remoteOk: false,
    expandNearbyCities: false,
    dataSources: ["ashby"],
    minAnnualSalaryUsd: null,
  });
  return user;
}

/** The one salary control every test below plans against -- matches
 * structural.ts's generic "salary expectation" phrase, so layer 3 claims
 * it as `salaryAsk` with no adapter help. */
const SALARY_CONTROL: InventoryControl = {
  controlId: "salary",
  kind: "number",
  required: true,
  visibleLabel: "What are your salary expectations?",
};

/**
 * Builds a fill plan for SALARY_CONTROL alone, with layer 4 agreeing with
 * whatever layer 3 claims (the same "agreement by default" construction
 * test/applybot-fill-plan.test.ts's planFor uses) -- so this is a plan
 * that WOULD fill if the resolvers can produce a number, and nothing here
 * is testing the agreement rule itself.
 */
function planSalary(
  postedSalaryRange: { minUsd: number; maxUsd: number } | null,
  salaryAsk: SalaryAsk,
) {
  const inventory: FieldInventory = { controls: [SALARY_CONTROL] };
  const structuralClaims: StructuralClaim[] = claimStructuralAll([SALARY_CONTROL]);
  const semantic: FieldMapperOutcome = {
    status: "mapped",
    mappings: structuralClaims.map(
      (claim): FieldMapping => ({
        controlId: claim.controlId,
        action: "fill",
        preferenceKey: claim.preferenceKey,
        polarity: claim.polarity,
      }),
    ),
  };
  return buildFillPlan({
    inventory,
    preferences: {
      ...DEFAULT_APPLICATION_PREFERENCES,
      salaryAsk,
    },
    disclosures: null,
    postedSalaryRange,
    resume: null,
    maxAnnualSalaryUsd: 5_000_000,
    structuralClaims,
    semantic,
    priorAnswers: [],
    // Ticket 6aff263: this file is about the posted pay range and nothing
    // else, so no saved answer exists and no employer name is needed.
    savedAnswers: [],
    employerName: null,
  });
}

describe("a live-search application's salary range reaches the fill plan (ticket 13990ad)", () => {
  it("a USD range parsed by a real source adapter's shape resolves salaryAsk=range_midpoint to a NUMBER, not a degrade", async () => {
    const user = await searcherWithPreferences("salary-e2e-usd@example.com");
    const ashby = new FakeSource("ashby", [
      posting("ashby", {
        title: "Software Engineer",
        salaryRange: { min: 150_000, max: 190_000, currency: "USD", interval: "1 YEAR" },
      }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { ashby } });
    expect(outcome.newApplicationIds).toHaveLength(1);
    const [applicationId] = outcome.newApplicationIds;

    // THE RANGE TRAVELLED THROUGH THE DATABASE, NOT THROUGH THIS TEST:
    // findPostedSalaryRangeForApplication reads application_postings, the
    // table runJobSearch -> createApplicationFromSearch just wrote.
    const range = await findPostedSalaryRangeForApplication(applicationId);
    expect(range).toEqual({ minUsd: 150_000, maxUsd: 190_000 });

    const plan = planSalary(range, "range_midpoint");
    const entry = plan.entries.find((e) => e.controlId === "salary");
    expect(entry).toMatchObject({
      action: "fill",
      value: { kind: "number", number: 170_000 },
      derivation: "salary_range_midpoint",
    });
  });

  it("range_bottom and range_top also resolve to numbers from the stored range", async () => {
    const user = await searcherWithPreferences("salary-e2e-bounds@example.com");
    const ashby = new FakeSource("ashby", [
      posting("ashby", {
        title: "Software Engineer",
        salaryRange: { min: 150_000, max: 190_000, currency: "USD" },
      }),
    ]);
    const outcome = await runJobSearch(user.id, { sources: { ashby } });
    const [applicationId] = outcome.newApplicationIds;
    const range = await findPostedSalaryRangeForApplication(applicationId);

    expect(
      planSalary(range, "range_bottom").entries.find((e) => e.controlId === "salary"),
    ).toMatchObject({ action: "fill", value: { kind: "number", number: 150_000 } });
    expect(
      planSalary(range, "range_top").entries.find((e) => e.controlId === "salary"),
    ).toMatchObject({
      action: "fill",
      value: { kind: "number", number: 190_000 },
    });
  });

  it("a posting with NO stated salary range still yields salary_no_posting_range -- §4.2's principle, not a defect", async () => {
    const user = await searcherWithPreferences("salary-e2e-norange@example.com");
    const ashby = new FakeSource("ashby", [
      posting("ashby", { title: "Software Engineer" /* no salaryRange */ }),
    ]);
    const outcome = await runJobSearch(user.id, { sources: { ashby } });
    const [applicationId] = outcome.newApplicationIds;

    const range = await findPostedSalaryRangeForApplication(applicationId);
    expect(range).toBeNull();

    const entry = planSalary(range, "range_midpoint").entries.find((e) => e.controlId === "salary");
    expect(entry).toMatchObject({ action: "ask", reason: "salary_no_posting_range" });
  });

  it("an EXPLICITLY non-USD posting (Himalayas-shaped) does not get treated as dollars -- carries the currency into the honest ask, not a wrong number", async () => {
    const user = await searcherWithPreferences("salary-e2e-gbp@example.com");
    const ashby = new FakeSource("ashby", [
      posting("ashby", {
        title: "Software Engineer",
        // Real example from search/filter.ts's own isExplicitlyNonUsd
        // comment: Ashby's Ramp fixture states GBP 60,000-82,000.
        salaryRange: { min: 60_000, max: 82_000, currency: "GBP" },
      }),
    ]);
    const outcome = await runJobSearch(user.id, { sources: { ashby } });
    const [applicationId] = outcome.newApplicationIds;

    // The range WAS stored (this is the "carry the currency" requirement
    // -- it is not silently dropped), but is refused as USABLE because
    // this app has no currency conversion and 82,000 is not $82,000.
    const row = await pool.query<{
      salary_range_min: string;
      salary_range_max: string;
      salary_range_currency: string;
    }>(
      "SELECT salary_range_min, salary_range_max, salary_range_currency FROM application_postings WHERE application_id = $1",
      [applicationId],
    );
    expect(row.rows[0]).toEqual({
      salary_range_min: "60000",
      salary_range_max: "82000",
      salary_range_currency: "GBP",
    });

    const range = await findPostedSalaryRangeForApplication(applicationId);
    expect(range).toBeNull();

    const entry = planSalary(range, "range_midpoint").entries.find((e) => e.controlId === "salary");
    expect(entry).toMatchObject({ action: "ask", reason: "salary_no_posting_range" });
  });

  it("a BACKWARDS range (min > max, which no adapter validates) still creates the application -- degrades to absent, not to a lost application (opus review fix)", async () => {
    const user = await searcherWithPreferences("salary-e2e-backwards@example.com");
    const ashby = new FakeSource("ashby", [
      posting("ashby", {
        title: "Software Engineer",
        // Measured: before the write-boundary sanitizer, this hit the
        // table's own order CHECK (SQLSTATE 23514, classified by
        // isPostingDataError as the posting's fault) and rolled back the
        // whole createApplicationFromSearch transaction -- no
        // application at all, not just no salary range.
        salaryRange: { min: 190_000, max: 150_000, currency: "USD" },
      }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { ashby } });
    expect(outcome.newApplicationIds).toHaveLength(1);
    expect(outcome.sources.ashby.failedCount).toBe(0);
    const [applicationId] = outcome.newApplicationIds;

    const row = await pool.query<{
      salary_range_min: string | null;
      salary_range_max: string | null;
      salary_range_currency: string | null;
    }>(
      "SELECT salary_range_min, salary_range_max, salary_range_currency FROM application_postings WHERE application_id = $1",
      [applicationId],
    );
    expect(row.rows[0]).toEqual({
      salary_range_min: null,
      salary_range_max: null,
      salary_range_currency: null,
    });

    const range = await findPostedSalaryRangeForApplication(applicationId);
    expect(range).toBeNull();
    const entry = planSalary(range, "range_midpoint").entries.find((e) => e.controlId === "salary");
    expect(entry).toMatchObject({ action: "ask", reason: "salary_no_posting_range" });
  });

  it("a NON-FINITE range degrades to absent too -- the half of the guard nothing else pins (PM, at merge)", async () => {
    // Added at merge time. The re-review found that deleting
    // `!Number.isFinite(min) || !Number.isFinite(max)` from the sanitizer
    // left all eight tests in this file GREEN, because every other case
    // is caught by the `min > max` half instead. Defensible -- JSON has
    // no literal for NaN or Infinity and recruitee.ts guards explicitly
    // -- but an unpinned guard is one a future edit removes silently.
    //
    // It matters more than "unreachable today" suggests, and this is the
    // measurement that changes the framing: ALL FOUR CHECK CONSTRAINTS
    // ACCEPT NaN. Postgres numeric holds the value 'NaN', and there
    // `NaN >= 0` is TRUE and `NaN <= NaN` is TRUE -- both verified
    // directly against postgres-test. So the constraints are strictly
    // WEAKER than this guard and do not express the invariant; the write
    // boundary does. Without the finiteness check a NaN range stores,
    // reads back NON-NULL, and plan.ts carries it through
    // Math.round((NaN+NaN)/2) past all three bound checks (each of which
    // is false for NaN) into `{ kind: "number", number: NaN }` in a real
    // employer's salary field.
    const user = await searcherWithPreferences("salary-e2e-nonfinite@example.com");
    const ashby = new FakeSource("ashby", [
      posting("ashby", {
        title: "Software Engineer",
        salaryRange: { min: Number.NaN, max: Number.NaN, currency: "USD" },
      }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { ashby } });
    expect(outcome.newApplicationIds).toHaveLength(1);
    expect(outcome.sources.ashby.failedCount).toBe(0);
    const [applicationId] = outcome.newApplicationIds;

    const row = await pool.query<{
      salary_range_min: string | null;
      salary_range_max: string | null;
    }>(
      "SELECT salary_range_min, salary_range_max FROM application_postings WHERE application_id = $1",
      [applicationId],
    );
    // Not the string "NaN", which is what numeric stores when the guard is gone.
    expect(row.rows[0]).toEqual({ salary_range_min: null, salary_range_max: null });

    const range = await findPostedSalaryRangeForApplication(applicationId);
    expect(range).toBeNull();
    const entry = planSalary(range, "range_midpoint").entries.find((e) => e.controlId === "salary");
    expect(entry).toMatchObject({ action: "ask", reason: "salary_no_posting_range" });
  });

  it("a currency carrying a NUL byte (free text off a third-party payload) still creates the application -- sanitized like every sibling column (opus review fix)", async () => {
    const user = await searcherWithPreferences("salary-e2e-nul-currency@example.com");
    const ashby = new FakeSource("ashby", [
      posting("ashby", {
        title: "Software Engineer",
        // Measured: before nullableSnapshotText ran over currency, this
        // reached Postgres as a raw NUL byte and failed with "invalid
        // byte sequence for encoding \"UTF8\": 0x00" (SQLSTATE 22021),
        // also classified by isPostingDataError as the posting's fault
        // -- same lost-application failure mode, via the currency column.
        salaryRange: { min: 150_000, max: 190_000, currency: "US\u0000D" },
      }),
    ]);

    const outcome = await runJobSearch(user.id, { sources: { ashby } });
    expect(outcome.newApplicationIds).toHaveLength(1);
    expect(outcome.sources.ashby.failedCount).toBe(0);
    const [applicationId] = outcome.newApplicationIds;

    // The NUL is stripped (toJsonbSafeText, via nullableSnapshotText),
    // not rejected -- "USD" survives as a real, usable currency, same
    // discipline every other free-text column on this table already
    // gets.
    const row = await pool.query<{ salary_range_currency: string | null }>(
      "SELECT salary_range_currency FROM application_postings WHERE application_id = $1",
      [applicationId],
    );
    expect(row.rows[0].salary_range_currency).toBe("USD");

    const range = await findPostedSalaryRangeForApplication(applicationId);
    expect(range).toEqual({ minUsd: 150_000, maxUsd: 190_000 });
    const entry = planSalary(range, "range_midpoint").entries.find((e) => e.controlId === "salary");
    expect(entry).toMatchObject({ action: "fill", value: { kind: "number", number: 170_000 } });
  });
});

describe("the negative pin: an application with no posting is unaffected (ticket 13990ad)", () => {
  it("an import-origin application (no application_postings row at all) yields salary_no_posting_range, same as before this ticket", async () => {
    const user = await createUser("salary-e2e-import@example.com");
    const imported = await createApplication({
      userId: user.id,
      company: "Acme",
      role: "Software Engineer",
      origin: "email",
    });

    expect(await findPostedSalaryRangeForApplication(imported.id)).toBeNull();

    const entry = planSalary(null, "range_midpoint").entries.find((e) => e.controlId === "salary");
    expect(entry).toMatchObject({ action: "ask", reason: "salary_no_posting_range" });
  });

  it("a hand-added application (origin 'app', the default) yields salary_no_posting_range", async () => {
    const user = await createUser("salary-e2e-manual@example.com");
    const manual = await createApplication({
      userId: user.id,
      company: "Acme",
      role: "Software Engineer",
    });

    expect(await findPostedSalaryRangeForApplication(manual.id)).toBeNull();

    const entry = planSalary(null, "range_top").entries.find((e) => e.controlId === "salary");
    expect(entry).toMatchObject({ action: "ask", reason: "salary_no_posting_range" });
  });
});
