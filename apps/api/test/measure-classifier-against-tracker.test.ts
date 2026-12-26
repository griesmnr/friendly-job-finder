// --------------------------------------------------------------------------
// Pins the pure scoring logic of scripts/measure-classifier-against-tracker.ts
// (ticket 1c6551f).
//
// EVERY FIXTURE HERE IS INVENTED. Nicole's tracker export is gitignored,
// reference-only, and nothing derived from a row of it may reach a commit --
// not source, not a test, not a fixture, not a commit message. The companies
// and titles below are made up for the shapes they exercise and correspond
// to nothing in her tracker or her mailbox. See src/email/fixtures.ts, which
// holds the same rule for the classifier's own cases.
//
// WHAT IS WORTH PINNING, given the script only reads and only prints:
//
//   1. THE POSITIVE CLASS. Which tracker statuses count as applications
//      drives every number the report prints, so the set is asserted
//      explicitly rather than left to an inline filter nobody re-reads.
//   2. THE SIMULATED THRESHOLD BANDS. simulateVerdict restates
//      decideFromReading's three bands against a stored row instead of a
//      live reading, which is a duplication that can silently drift. The
//      test drives the REAL decideFromReading at several thresholds and
//      asserts the two agree -- so a change to classifier.ts's policy fails
//      here rather than quietly skewing a curve.
//   3. THE LOOSE COMPANY KEY not matching things it must not. It exists to
//      stop a name variant reading as a recall miss, and its whole risk is
//      matching too much; ed55128's review blocked exactly that direction.
//   4. THAT THE REPORT NEVER PRINTS A ROW. The output is pasted into git-bug
//      comments, which are git objects, so a distinctive company name and
//      job title are fed in and the rendered report is asserted not to
//      contain them.
// --------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import {
  APPLICATION_STATUSES,
  type CreatedApplication,
  MeasurementError,
  type ScanMessage,
  type TrackerRow,
  dedupePositivesAsRows,
  formatMeasurement,
  looseCompanyMatch,
  parseMeasurementArgs,
  parseTrackerExport,
  recallFound,
  scoreRecall,
  simulateVerdict,
  triagePositives,
} from "../scripts/measure-classifier-against-tracker.js";
import {
  APPLICATION_CONFIDENCE_THRESHOLD,
  type EmailReading,
  decideFromReading,
} from "../src/email/classifier.js";

function row(overrides: Partial<TrackerRow> & Pick<TrackerRow, "companyKey">): TrackerRow {
  return {
    status: "sent",
    date: "2027-03-02",
    jobUrl: "NO_URL",
    firstReply: null,
    source: "Company job board",
    roleKey: "staff platform engineer",
    ...overrides,
  };
}

function app(companyKey: string, roleKey: string | null): CreatedApplication {
  // Email-origin rows never carry a job_url, which is why company + role
  // carries the whole measurement -- see CreatedApplication.jobUrl.
  return { origin: "email", companyKey, roleKey, jobUrl: null };
}

function message(overrides: Partial<ScanMessage>): ScanMessage {
  return {
    verdict: "application",
    uncertainReason: null,
    category: "application_confirmation",
    confidence: 98,
    companyKey: "quillbarrow",
    roleKey: "staff platform engineer",
    senderDomain: "quillbarrow.example",
    receivedOn: "2027-03-02",
    hasApplication: true,
    ...overrides,
  };
}

describe("the positive class", () => {
  it("counts only the statuses that mean an application was submitted", () => {
    expect([...APPLICATION_STATUSES].sort()).toEqual([
      "heard",
      "interview",
      "offer",
      "rejected",
      "sent",
    ]);
  });

  it("excludes every status where she had not applied yet", () => {
    // These four are the ones that would invent a recall failure if counted:
    // need (waiting on her), backlog and short (found, not applied) and
    // closed (the posting came down before she applied).
    for (const status of ["need", "backlog", "short", "closed"]) {
      expect(APPLICATION_STATUSES.has(status)).toBe(false);
    }
  });
});

describe("simulateVerdict agrees with the real decideFromReading", () => {
  // A reading whose belief sits `applied` points on the applied side. The
  // three application categories are the first three of EMAIL_CATEGORIES; the
  // rest of the belief goes to `other`, so applicationConfidence() sums to
  // exactly `applied`.
  function reading(applied: number, company: string | null): EmailReading {
    return {
      categoryConfidence: {
        application_confirmation: applied,
        application_rejection: 0,
        agency_submission: 0,
        recruiter_outreach: 0,
        job_board_digest: 0,
        forwarded_posting: 0,
        other: 100 - applied,
      },
      company,
      role: "Staff Platform Engineer",
      evidence: "invented fixture",
    };
  }

  for (const threshold of [51, 60, APPLICATION_CONFIDENCE_THRESHOLD, 85, 100]) {
    it(`matches at threshold ${threshold}`, () => {
      for (let applied = 0; applied <= 100; applied++) {
        for (const company of ["Quillbarrow Systems", null]) {
          const real = decideFromReading(reading(applied, company), threshold).verdict;
          const simulated = simulateVerdict(
            { confidence: applied, companyKey: company === null ? null : "quillbarrow" },
            threshold,
          );
          expect(
            simulated,
            `applied=${applied} company=${company === null ? "null" : "set"} threshold=${threshold}`,
          ).toBe(real);
        }
      }
    });
  }
});

describe("the measurement-only loose company key", () => {
  it("joins a descriptor-suffixed tracker name to the short name an email signs", () => {
    expect(looseCompanyMatch("Quillbarrow Technologies", "Quillbarrow")).toBe(true);
    expect(looseCompanyMatch("Thistledown Healthcare", "Thistledown")).toBe(true);
  });

  it("strips a descriptor GLUED to the stem, which punctuation folding hides", () => {
    // foldPunctuation deletes periods, so "Marrowfield.ai" arrives as the
    // single token "marrowfieldai" and the token-wise strip cannot see the
    // descriptor at all. This is the shape that made a real tracker row read
    // as a miss until the glued strip existed.
    expect(looseCompanyMatch("Marrowfield.ai", "Marrowfield")).toBe(true);
    expect(looseCompanyMatch("Thistledown.io", "Thistledown")).toBe(true);
  });

  it("refuses the glued strip when it would leave too short a stem", () => {
    // The guard that keeps the glued strip from inventing a match: "Dubai"
    // must not become "dub" and "Radio" must not become "rad".
    expect(looseCompanyMatch("Dubai", "Dub")).toBe(false);
    expect(looseCompanyMatch("Radio", "Rad")).toBe(false);
  });

  it("does not merge two employers that merely share a prefix string", () => {
    // The whole-word guard. Without it "quillbarrow" would swallow
    // "quillbarrowing", which is the direction ed55128's review blocked.
    expect(looseCompanyMatch("Quillbarrow", "Quillbarrowing")).toBe(false);
    expect(looseCompanyMatch("Marrowfield", "Marrow")).toBe(false);
  });

  it("never matches an empty key against anything", () => {
    expect(looseCompanyMatch("", "Quillbarrow")).toBe(false);
    expect(looseCompanyMatch("Quillbarrow", "")).toBe(false);
  });
});

describe("scoreRecall", () => {
  const applied: CreatedApplication[] = [
    app("quillbarrow", "staff platform engineer"),
    app("marrowfield", null),
    app("thistledown", "principal engineer"),
  ];

  it("separates the three match tiers and never silently sums them", () => {
    const tally = scoreRecall(
      [
        row({ companyKey: "quillbarrow", roleKey: "staff platform engineer" }),
        // a4a782c's shape: the import created a row with no title at all,
        // so the title cannot agree even when the application is the same.
        row({ companyKey: "marrowfield", roleKey: "senior backend engineer" }),
        // The name-variant shape: the tracker kept the long legal-ish name.
        row({ companyKey: "thistledown healthcare", roleKey: "data engineer" }),
        row({ companyKey: "bramblewick", roleKey: "site reliability engineer" }),
      ],
      applied,
    );
    expect(tally).toMatchObject({ exact: 1, companyOnly: 1, looseCompany: 1, missed: 1 });
    expect(recallFound(tally)).toBe(3);
    expect(tally.missedRows.map((r) => r.companyKey)).toEqual(["bramblewick"]);
  });

  it("never lets one created row satisfy two tracker applications", () => {
    // THE REGRESSION. A company with two `sent` rows in the tracker for which
    // the import created exactly ONE application. Under the original
    // `found.some(...)` scoring that one row matched the first exactly AND
    // stood as company-only evidence for the second, scoring both as found
    // and overstating recall by a row -- which is what it actually did on
    // Nicole's real export (34/37 reported where 33/37 is honest).
    const tally = scoreRecall(
      [
        row({ companyKey: "quillbarrow", roleKey: "staff platform engineer" }),
        row({ companyKey: "quillbarrow", roleKey: "senior backend engineer" }),
      ],
      [app("quillbarrow", "staff platform engineer")],
    );
    expect(tally).toMatchObject({ exact: 1, companyOnly: 0, looseCompany: 0, missed: 0 });
    // Not `missed`: the employer IS in the import, just only once. The
    // distinction keeps the sender-domain partition from reporting this as
    // "seen and discarded".
    expect(tally.doubleCovered).toBe(1);
    expect(recallFound(tally)).toBe(1);
  });

  it("claims every exact match before any company-only one", () => {
    // If the first tracker row were allowed to consume the exactly-matching
    // created row on the weaker tier, the strict count would report 0 for an
    // artefact of row order rather than a property of the data.
    const found = [app("quillbarrow", "senior backend engineer")];
    const tally = scoreRecall(
      [
        row({ companyKey: "quillbarrow", roleKey: "staff platform engineer" }),
        row({ companyKey: "quillbarrow", roleKey: "senior backend engineer" }),
      ],
      found,
    );
    expect(tally).toMatchObject({ exact: 1, companyOnly: 0, doubleCovered: 1 });
  });

  it("gives two tracker rows two created rows when both exist", () => {
    const tally = scoreRecall(
      [
        row({ companyKey: "quillbarrow", roleKey: "staff platform engineer" }),
        row({ companyKey: "quillbarrow", roleKey: "senior backend engineer" }),
      ],
      [app("quillbarrow", "staff platform engineer"), app("quillbarrow", null)],
    );
    expect(tally).toMatchObject({ exact: 1, companyOnly: 1, doubleCovered: 0, missed: 0 });
    expect(recallFound(tally)).toBe(2);
  });

  it("prefers the strictest tier that applies", () => {
    // Company and role both agree exactly -- it must not be counted in the
    // looser tiers as well.
    const tally = scoreRecall([row({ companyKey: "quillbarrow" })], applied);
    expect(tally.exact).toBe(1);
    expect(tally.companyOnly + tally.looseCompany + tally.missed).toBe(0);
  });
});

describe("dedupePositivesAsRows -- the curve must score ROWS, not messages", () => {
  it("does not let two same-role messages at one company satisfy two tracker rows", () => {
    // THE SECOND REGRESSION, and the more dangerous shape of the first. The
    // live figure scores the application ROWS the import created; the curve
    // scores MESSAGES. Three emails about one application offered
    // scoreRecall three things to consume, so after the consuming fix the
    // live tally read 33/37 while the curve sixty lines below still read
    // 34/37 -- two numbers in one report that had agreed only while both
    // were wrong.
    const positives = [
      { companyKey: "quillbarrow", roleKey: "staff platform engineer" },
      { companyKey: "quillbarrow", roleKey: "staff platform engineer" },
      { companyKey: "quillbarrow", roleKey: "staff platform engineer" },
    ];
    expect(dedupePositivesAsRows(positives)).toHaveLength(1);
    const tally = scoreRecall(
      [
        row({ companyKey: "quillbarrow", roleKey: "staff platform engineer" }),
        row({ companyKey: "quillbarrow", roleKey: "senior backend engineer" }),
      ],
      dedupePositivesAsRows(positives),
    );
    expect(tally).toMatchObject({ exact: 1, companyOnly: 0, doubleCovered: 1, missed: 0 });
    expect(recallFound(tally)).toBe(1);
  });

  it("keeps every no-role message as its own row, because a4a782c does", () => {
    // With no title there is nothing to establish that two of them are the
    // same application, so collapsing them would invent a dedup the import
    // does not perform.
    expect(
      dedupePositivesAsRows([
        { companyKey: "quillbarrow", roleKey: null },
        { companyKey: "quillbarrow", roleKey: null },
      ]),
    ).toHaveLength(2);
  });

  it("drops a positive with no company, because no row can be created from it", () => {
    expect(
      dedupePositivesAsRows([{ companyKey: null, roleKey: "staff platform engineer" }]),
    ).toEqual([]);
  });

  it("keeps two genuinely different titles at one company apart", () => {
    expect(
      dedupePositivesAsRows([
        { companyKey: "quillbarrow", roleKey: "staff platform engineer" },
        { companyKey: "quillbarrow", roleKey: "senior backend engineer" },
      ]),
    ).toHaveLength(2);
  });
});

describe("triagePositives", () => {
  const rows = [
    row({ companyKey: "quillbarrow", status: "sent" }),
    row({ companyKey: "marrowfield", status: "backlog" }),
  ];

  it("calls a positive CONFIRMED only when the company has an applied row", () => {
    const triage = triagePositives([message({ companyKey: "quillbarrow" })], rows, "2027-03-03");
    expect(triage).toMatchObject({ confirmed: 1, ambiguous: 0, undetermined: 0 });
  });

  it("calls a not-yet-applied company AMBIGUOUS, never a false positive", () => {
    const triage = triagePositives([message({ companyKey: "marrowfield" })], rows, "2027-03-03");
    expect(triage).toMatchObject({ confirmed: 0, ambiguous: 1, undetermined: 0 });
  });

  it("calls a company the export never heard of UNDETERMINED, never a false positive", () => {
    const triage = triagePositives([message({ companyKey: "bramblewick" })], rows, "2027-03-03");
    expect(triage).toMatchObject({ confirmed: 0, ambiguous: 0, undetermined: 1 });
  });

  it("matches the company LOOSELY, so a name variant is not read as a new company", () => {
    // FIX 4: a surviving mutation. Switching this function's company
    // comparison from looseCompanyMatch to exact equality used to fail
    // nothing, so the tier that exists precisely to stop a name variant
    // reading as an unknown company was unpinned -- and an unpinned variant
    // match inflates UNDETERMINED, which is the bucket the precision caveat
    // rests on.
    const variantRows = [row({ companyKey: "quillbarrow technologies", status: "sent" })];
    const triage = triagePositives(
      [message({ companyKey: "quillbarrow" })],
      variantRows,
      "2027-03-03",
    );
    expect(triage).toMatchObject({ confirmed: 1, ambiguous: 0, undetermined: 0 });
  });

  it("matches a not-yet-applied company loosely too", () => {
    // The same mutation on the AMBIGUOUS branch: a variant of a backlog
    // company must not be promoted to UNDETERMINED either.
    const triage = triagePositives(
      [message({ companyKey: "marrowfield" })],
      [row({ companyKey: "marrowfield.ai", status: "backlog" })],
      "2027-03-03",
    );
    expect(triage).toMatchObject({ confirmed: 0, ambiguous: 1, undetermined: 0 });
  });

  it("counts how many non-confirmed positives arrived after the export was taken", () => {
    const triage = triagePositives(
      [
        message({ companyKey: "bramblewick", receivedOn: "2027-03-10" }),
        message({ companyKey: "bramblewick", receivedOn: "2027-03-01" }),
      ],
      rows,
      "2027-03-03",
    );
    expect(triage.undetermined).toBe(2);
    expect(triage.nonConfirmedAfterExport).toBe(1);
  });
});

describe("parseTrackerExport", () => {
  it("reduces each row to keys, so no company or role string survives parsing", () => {
    const { exportedAt, rows } = parseTrackerExport(
      JSON.stringify({
        exported_at: "2027-03-03",
        apps: [
          {
            co: "Quillbarrow Systems, Inc.",
            role: "Staff Platform Engineer",
            status: "sent",
            date: "2027-03-02",
            job_url: "NO_URL",
            firstReply: null,
            source: "Company job board",
          },
        ],
      }),
    );
    expect(exportedAt).toBe("2027-03-03");
    expect(rows).toHaveLength(1);
    // companyKey strips the legal form; neither original string is kept.
    expect(rows[0].companyKey).toBe("quillbarrow systems");
    expect(rows[0].roleKey).toBe("staff platform engineer");
    expect(Object.keys(rows[0]).sort()).toEqual([
      "companyKey",
      "date",
      "firstReply",
      "jobUrl",
      "roleKey",
      "source",
      "status",
    ]);
  });

  it("rejects a file that is not a tracker export rather than reporting zeroes", () => {
    expect(() => parseTrackerExport("{}")).toThrow(MeasurementError);
    expect(() => parseTrackerExport("not json")).toThrow(MeasurementError);
  });
});

describe("parseMeasurementArgs", () => {
  it("requires an export path", () => {
    expect(() => parseMeasurementArgs([])).toThrow(MeasurementError);
    expect(() => parseMeasurementArgs(["--export"])).toThrow(MeasurementError);
    expect(() => parseMeasurementArgs(["--wat"])).toThrow(MeasurementError);
  });

  it("takes an optional scan id", () => {
    expect(parseMeasurementArgs(["--export", "/tmp/x.json"])).toEqual({
      exportPath: "/tmp/x.json",
      scanId: null,
    });
    expect(parseMeasurementArgs(["--export", "/tmp/x.json", "--scan", "abc"])).toEqual({
      exportPath: "/tmp/x.json",
      scanId: "abc",
    });
  });
});

describe("the report is aggregates only", () => {
  // The output of this script gets pasted into git-bug comments, and a
  // git-bug comment is a git object. This project has already put a value
  // back into the object database by quoting it in a report about removing
  // it, so the no-row-content property is asserted, not assumed.
  const report = formatMeasurement({
    exportedAt: "2027-03-03",
    rows: [
      row({ companyKey: "quillbarrow", roleKey: "staff platform engineer", status: "sent" }),
      row({ companyKey: "marrowfield", roleKey: "data engineer", status: "backlog" }),
    ],
    messages: [
      message({ companyKey: "quillbarrow", senderDomain: "quillbarrow.example" }),
      message({ verdict: "not_application", companyKey: null, roleKey: null, confidence: 4 }),
      message({
        verdict: "uncertain",
        uncertainReason: "low_confidence",
        confidence: 55,
        companyKey: "bramblewick",
      }),
    ],
    applications: [app("quillbarrow", "staff platform engineer")],
    scanId: "00000000-0000-0000-0000-000000000000",
  });

  it("prints no company, role or sender domain from any row", () => {
    for (const secret of [
      "quillbarrow",
      "marrowfield",
      "bramblewick",
      "staff platform engineer",
      "data engineer",
      ".example",
    ]) {
      expect(report.toLowerCase()).not.toContain(secret);
    }
  });

  it("states the recall figure with its denominator", () => {
    // One applied row, found exactly. The backlog row is not a denominator.
    expect(report).toContain("RECALL:  1 / 1 = 100.0%");
  });

  it("refuses to print a bare precision number", () => {
    expect(report).toContain("PRECISION (only partly measurable)");
    expect(report).toContain("UNDETERMINED");
    expect(report).toContain("WHAT THIS CANNOT MEASURE");
  });

  it("says the not_application bucket cannot be checked for false negatives", () => {
    expect(report).toContain("company is NULL on all 1 not_application messages");
  });
});
