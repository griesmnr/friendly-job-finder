import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { closePool, getPool } from "../src/db/client.js";
import {
  addStatusEvent,
  createApplication,
  createApplicationFromSearch,
  createUser,
  findApplicationMatchesForEmailImport,
  findApplicationsWithoutJobUrlByCompanyAndRole,
  getApplicationStatusHistory,
  listApplicationsForUser,
} from "../src/db/queries.js";
import type { Application } from "../src/db/types.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket ed55128, epic c7015f7 sections 1 and 2: the dedup rule APPLIED,
// against a real Postgres. test/application-match-key.test.ts covers the
// normalisation on its own; this file covers what the two call sites
// actually do with it, which is the half a pure function cannot show.
//
// THE CASE THE TICKET NAMES, IN BOTH ORDERS, is the first describe block:
// "Stripe -- Backend Engineer" imported from email and then found by
// search, and found by search and then turning up in email. Everything
// after it is the boundary of the rule -- what it refuses to merge, and
// what it leaves alone.
//
// Needs a real, migrated Postgres, same as test/applications.test.ts; see
// test/db.test.ts's header for setup.
// --------------------------------------------------------------------------

const pool = getPool();

/** The posting payload is irrelevant to dedup; one shape for every call. */
const POSTING = {
  description: "Build payment infrastructure.",
  location: "Remote",
  locationType: "remote",
  payType: "salary",
  commitment: "full_time",
};

let userCounter = 0;

async function newUser(): Promise<string> {
  userCounter += 1;
  const user = await createUser(`dedup-${userCounter}@example.com`);
  return user.id;
}

/**
 * An application as the email importer will create one: origin 'email', no
 * job_url, no posting snapshot -- the second-class shape epic c7015f7
 * section 1 describes. Given real notes and a real status event, because
 * what an upgrade must NOT destroy is exactly the user's own history.
 */
async function importedApplication(
  userId: string,
  company: string,
  role: string,
): Promise<Application> {
  const application = await createApplication({
    userId,
    company,
    role,
    notes: "[Imported from email 2026-03-02]\nFrom: careers@stripe.com",
    origin: "email",
  });
  await addStatusEvent({
    applicationId: application.id,
    status: "applied",
    source: "email",
    rawNote: "Thanks for applying to Stripe",
  });
  return application;
}

function fromSearch(userId: string, company: string, role: string, jobUrl: string) {
  return createApplicationFromSearch({
    userId,
    company,
    role,
    jobUrl,
    rawNote: "Found by live search.",
    posting: POSTING,
  });
}

async function applicationsOf(userId: string): Promise<Application[]> {
  const page = await listApplicationsForUser(userId, { limit: 50, offset: 0 });
  return page.applications;
}

async function postingDescriptions(applicationId: string): Promise<string[]> {
  const result = await pool.query<{ description: string }>(
    "SELECT description FROM application_postings WHERE application_id = $1",
    [applicationId],
  );
  return result.rows.map((row) => row.description);
}

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM applications LIMIT 0");
    await pool.query("SELECT origin FROM applications LIMIT 0");
    await pool.query("SELECT 1 FROM application_postings LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `application-dedup.test.ts needs a real Postgres migrated past 1798000000000. Checked ${host}/${db} and got: ${(err as Error).message}.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "applications",
    "status_events",
    "application_postings",
  ]);
});

afterAll(async () => {
  await closePool();
});

describe("the Stripe case, both orders (ticket ed55128)", () => {
  it("import then search: the posting UPGRADES the imported application in place instead of duplicating it", async () => {
    const userId = await newUser();
    const imported = await importedApplication(userId, "Stripe", "Backend Engineer");

    // The company spelling deliberately differs: a board writes the
    // registered name, the email said the brand. That is the fuzzy half of
    // the rule doing the work.
    const created = await fromSearch(
      userId,
      "Stripe, Inc.",
      "Backend Engineer",
      "https://jobs.stripe.com/backend-1",
    );

    // Nothing NEW was created -- that is what null means here.
    expect(created).toBeNull();

    const applications = await applicationsOf(userId);
    expect(applications).toHaveLength(1);
    const upgraded = applications[0];

    // SAME ROW. Not a replacement: the id, the notes, the created_at and
    // the company spelling SHE has are all hers and are untouched.
    expect(upgraded.id).toBe(imported.id);
    expect(upgraded.notes).toBe(imported.notes);
    expect(upgraded.createdAt.getTime()).toBe(imported.createdAt.getTime());
    expect(upgraded.company).toBe("Stripe");

    // What it GAINED: the URL and the posting snapshot -- the two things
    // scoring and tailoring need and an imported application never has.
    expect(upgraded.jobUrl).toBe("https://jobs.stripe.com/backend-1");
    expect(await postingDescriptions(imported.id)).toEqual([POSTING.description]);

    // Provenance does NOT change. It was found in her mailbox and that
    // stays true; what it can DO changed, and that is the posting row
    // above, not this column.
    expect(upgraded.origin).toBe("email");

    // AND NO STATUS EVENT WAS ADDED. She had already applied; a 'backlog'
    // event here would re-open an application she has sent.
    const history = await getApplicationStatusHistory(imported.id);
    expect(history.map((event) => event.status)).toEqual(["applied"]);
  });

  it("search then import: the importer sees the searched application as already tracked and creates nothing", async () => {
    const userId = await newUser();
    const searched = await fromSearch(
      userId,
      "Stripe",
      "Backend Engineer",
      "https://jobs.stripe.com/backend-1",
    );
    expect(searched).not.toBeNull();

    // What the importer asks before it creates anything. Note the row it
    // has to find HAS a job_url and origin 'app', which is exactly why
    // findApplicationsWithoutJobUrlByCompanyAndRole (restricted to
    // job_url IS NULL for ticket 36e2c49's reasons) cannot answer this.
    const matches = await findApplicationMatchesForEmailImport(
      userId,
      "Stripe, Inc.",
      "Backend Engineer",
    );
    expect(matches.map((match) => match.id)).toEqual([searched?.id]);

    // A different company at the same title is NOT a match, and neither is
    // a different title at the same company.
    expect(
      await findApplicationMatchesForEmailImport(userId, "Square", "Backend Engineer"),
    ).toEqual([]);
    expect(
      await findApplicationMatchesForEmailImport(userId, "Stripe", "Frontend Engineer"),
    ).toEqual([]);
  });
});

describe("repeat runs are the normal case, not a backfill (Nicole, 2026-12-20)", () => {
  it("a second search run over the same posting changes nothing at all", async () => {
    const userId = await newUser();
    const imported = await importedApplication(userId, "Stripe", "Backend Engineer");
    await fromSearch(userId, "Stripe", "Backend Engineer", "https://jobs.stripe.com/backend-1");

    // Second run, same posting. The imported row now has the URL, so the
    // unique index resolves this one -- there is nothing left to upgrade.
    const again = await fromSearch(
      userId,
      "Stripe",
      "Backend Engineer",
      "https://jobs.stripe.com/backend-1",
    );

    expect(again).toBeNull();
    const applications = await applicationsOf(userId);
    expect(applications).toHaveLength(1);
    expect(applications[0].id).toBe(imported.id);
    // Exactly one snapshot, not a second one stacked on the first.
    expect(await postingDescriptions(imported.id)).toHaveLength(1);
    expect(await getApplicationStatusHistory(imported.id)).toHaveLength(1);
  });

  it("an upgraded application is not upgraded a second time by a DIFFERENT posting", async () => {
    const userId = await newUser();
    await importedApplication(userId, "Stripe", "Backend Engineer");
    await fromSearch(userId, "Stripe", "Backend Engineer", "https://jobs.stripe.com/backend-1");

    // A genuinely different opening, same company and title. The upgraded
    // row is no longer URL-less, so it is no longer a candidate and this
    // posting gets its own application -- which is right: one application
    // cannot hold two URLs.
    const second = await fromSearch(
      userId,
      "Stripe",
      "Backend Engineer",
      "https://jobs.stripe.com/backend-2",
    );

    expect(second).not.toBeNull();
    expect(await applicationsOf(userId)).toHaveLength(2);
  });

  it("the import-side lookup is a pure read -- asking twice creates nothing", async () => {
    const userId = await newUser();
    await fromSearch(userId, "Stripe", "Backend Engineer", "https://jobs.stripe.com/backend-1");
    await findApplicationMatchesForEmailImport(userId, "Stripe", "Backend Engineer");
    await findApplicationMatchesForEmailImport(userId, "Stripe", "Backend Engineer");
    expect(await applicationsOf(userId)).toHaveLength(1);
  });
});

describe("the boundary of the rule: what it refuses to merge (ticket ed55128)", () => {
  it("TWO matching imported applications are ambiguous -- neither is upgraded, and the posting gets its own row", async () => {
    const userId = await newUser();
    const first = await importedApplication(userId, "Stripe", "Backend Engineer");
    const second = await importedApplication(userId, "Stripe, Inc.", "Backend Engineer");

    const created = await fromSearch(
      userId,
      "Stripe",
      "Backend Engineer",
      "https://jobs.stripe.com/backend-1",
    );

    // A new, visible row the user can delete -- rather than a URL silently
    // attached to whichever of the two we guessed.
    expect(created).not.toBeNull();
    expect(created?.origin).toBe("app");

    const applications = await applicationsOf(userId);
    expect(applications).toHaveLength(3);
    const byId = new Map(applications.map((application) => [application.id, application]));
    expect(byId.get(first.id)?.jobUrl).toBeNull();
    expect(byId.get(second.id)?.jobUrl).toBeNull();
    expect(await postingDescriptions(first.id)).toEqual([]);
    expect(await postingDescriptions(second.id)).toEqual([]);
  });

  it("a URL-less MANUAL application is never upgraded, even when it matches", async () => {
    // Ticket 36e2c49's second review round made "a URL-less entry can only
    // ever match a URL-less row" an invariant, because a URL-less manual
    // row may deliberately be a referral for a DIFFERENT opening at the
    // same company and title. Scoping the upgrade to origin 'email' leaves
    // that invariant alone -- and means this ticket changes the behaviour
    // of no row that exists on main today.
    const userId = await newUser();
    const manual = await createApplication({
      userId,
      company: "Stripe",
      role: "Backend Engineer",
      notes: "Referral from a friend -- different team, no posting.",
    });
    expect(manual.origin).toBe("app");

    const created = await fromSearch(
      userId,
      "Stripe",
      "Backend Engineer",
      "https://jobs.stripe.com/backend-1",
    );

    expect(created).not.toBeNull();
    expect(await applicationsOf(userId)).toHaveLength(2);
    const stillManual = (await applicationsOf(userId)).find(
      (application) => application.id === manual.id,
    );
    expect(stillManual?.jobUrl).toBeNull();
  });

  it("a near-miss title is not a match: (Senior) and (Junior) stay two applications", async () => {
    const userId = await newUser();
    const imported = await importedApplication(userId, "Stripe", "Engineer (Senior)");

    const created = await fromSearch(
      userId,
      "Stripe",
      "Engineer (Junior)",
      "https://jobs.stripe.com/junior",
    );

    expect(created).not.toBeNull();
    expect(await applicationsOf(userId)).toHaveLength(2);
    const byId = new Map((await applicationsOf(userId)).map((a) => [a.id, a]));
    expect(byId.get(imported.id)?.jobUrl).toBeNull();
  });

  it("never reaches across users", async () => {
    const mine = await newUser();
    const theirs = await newUser();
    const imported = await importedApplication(theirs, "Stripe", "Backend Engineer");

    const created = await fromSearch(
      mine,
      "Stripe",
      "Backend Engineer",
      "https://jobs.stripe.com/backend-1",
    );

    expect(created).not.toBeNull();
    expect(await applicationsOf(mine)).toHaveLength(1);
    const theirApplications = await applicationsOf(theirs);
    expect(theirApplications).toHaveLength(1);
    expect(theirApplications[0].id).toBe(imported.id);
    expect(theirApplications[0].jobUrl).toBeNull();

    // And the import-side lookup is scoped the same way.
    expect(
      await findApplicationMatchesForEmailImport(mine, "Stripe", "Backend Engineer"),
    ).toHaveLength(1);
    expect(
      (await findApplicationMatchesForEmailImport(mine, "Stripe", "Backend Engineer"))[0].id,
    ).not.toBe(imported.id);
  });
});

describe("two overlapping search runs cannot both claim one imported application", () => {
  it("exactly one upgrades it; the other falls through and creates its own row", async () => {
    const userId = await newUser();
    const imported = await importedApplication(userId, "Stripe", "Backend Engineer");

    // Two DIFFERENT postings for the same company and title, started
    // together. Both read the same single candidate; the `AND job_url IS
    // NULL` on the UPDATE is what stops both from taking it.
    const [a, b] = await Promise.all([
      fromSearch(userId, "Stripe", "Backend Engineer", "https://jobs.stripe.com/backend-a"),
      fromSearch(userId, "Stripe", "Backend Engineer", "https://jobs.stripe.com/backend-b"),
    ]);

    // One upgraded (null) and one inserted (non-null), in either order.
    expect([a, b].filter((result) => result === null)).toHaveLength(1);

    const applications = await applicationsOf(userId);
    expect(applications).toHaveLength(2);
    const upgraded = applications.find((application) => application.id === imported.id);
    expect(upgraded?.origin).toBe("email");
    // It took exactly one of the two URLs, and kept its own history.
    expect(["https://jobs.stripe.com/backend-a", "https://jobs.stripe.com/backend-b"]).toContain(
      upgraded?.jobUrl,
    );
    expect(await postingDescriptions(imported.id)).toHaveLength(1);
    expect(await getApplicationStatusHistory(imported.id)).toHaveLength(1);
  });

  it("overlapping runs for the SAME URL: one upgrade, no error, one row, one snapshot", async () => {
    // The implementer tested two different URLs; the fable review asked
    // for the same URL, which is the realistic case (two source pipelines
    // in one run both surfacing the same posting). The loser's UPDATE sees
    // job_url already set, affects zero rows, falls through to the INSERT,
    // and the unique index turns that into a null.
    const userId = await newUser();
    const imported = await importedApplication(userId, "Stripe", "Backend Engineer");
    const url = "https://jobs.stripe.com/backend-same";

    const results = await Promise.allSettled([
      fromSearch(userId, "Stripe", "Backend Engineer", url),
      fromSearch(userId, "Stripe, Inc.", "Backend Engineer", url),
      fromSearch(userId, "STRIPE", "backend engineer", url),
    ]);

    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    expect(results.map((result) => (result.status === "fulfilled" ? result.value : "x"))).toEqual([
      null,
      null,
      null,
    ]);
    const applications = await applicationsOf(userId);
    expect(applications).toHaveLength(1);
    expect(applications[0].id).toBe(imported.id);
    expect(applications[0].jobUrl).toBe(url);
    expect(await postingDescriptions(imported.id)).toHaveLength(1);
  });
});

describe("the upgrade path when this user ALREADY tracks the posting's URL (fable review of ed55128)", () => {
  it("does not throw, reports the posting as already tracked (null), and leaves the imported row as a visible duplicate", async () => {
    // How this arises: a searched row holds URL X under one title; the
    // posting is later rendered under another title (board edit, or the
    // confirmation email's wording); the importer cannot match the searched
    // row under the new title and creates an imported row for it; the next
    // run finds X under the new title and picks the imported row as its
    // one candidate. Before the fix the UPDATE raised 23505 inside the
    // transaction, which runJobSearch recorded as a failed posting -- on
    // every run, forever.
    const userId = await newUser();
    const url = "https://jobs.stripe.com/backend-retitled";
    const searched = await fromSearch(userId, "Stripe", "Backend Engineer", url);
    expect(searched).not.toBeNull();
    const imported = await importedApplication(userId, "Stripe", "Senior Backend Engineer");

    const result = await fromSearch(userId, "Stripe", "Senior Backend Engineer", url);

    expect(result).toBeNull();
    const applications = await applicationsOf(userId);
    expect(applications).toHaveLength(2);
    const byId = new Map(applications.map((application) => [application.id, application]));
    // The searched row keeps the URL; the imported row is untouched and
    // still URL-less -- two visible rows, not a silent merge and not an
    // error.
    expect(byId.get(searched?.id ?? "")?.jobUrl).toBe(url);
    expect(byId.get(imported.id)?.jobUrl).toBeNull();
    expect(await postingDescriptions(imported.id)).toEqual([]);
    expect(await getApplicationStatusHistory(imported.id)).toHaveLength(1);
  });
});

// --------------------------------------------------------------------------
// NICOLE'S MEASURED SHAPES (ticket ed55128, comment #1), built synthetic as
// comment #2 requires: an eleven-role company, the three prefix pairs, and
// a URL-less population. None of these rows are hers; the shapes are.
// --------------------------------------------------------------------------

const ELEVEN_ROLES: readonly string[] = [
  "Staff Software Engineer, Backend",
  "Staff Software Engineer, Platform",
  "Senior Software Engineer, Payments",
  "Senior Software Engineer, Risk",
  "Senior Software Engineer, Identity",
  "Software Engineer, Growth",
  "Software Engineer, Merchant Tools",
  "Engineering Manager, Checkout",
  "Engineering Manager, Data Platform",
  "Principal Engineer",
  "Principal Engineer, Infrastructure",
];

const PREFIX_PAIRS: Array<[company: string, short: string, long: string]> = [
  ["Healthtrack", "Staff Engineer", "Staff Engineer, Automation"],
  ["Counterweight Health", "Senior Software Engineer", "Senior Software Engineer, Agentic AI"],
  ["Gitstack", "Senior Backend Engineer", "Senior Backend Engineer, Core DevOps: Artifact Central"],
];

describe("Nicole's measured shapes, synthetic (ticket ed55128 comment #1)", () => {
  it("eleven imported roles at one company: a posting for one upgrades exactly that one and leaves ten untouched", async () => {
    const userId = await newUser();
    const imported: Application[] = [];
    for (const role of ELEVEN_ROLES) {
      imported.push(await importedApplication(userId, "Elevenfold", role));
    }
    expect(await applicationsOf(userId)).toHaveLength(11);

    // Company spelled the registered way by the board, brand by the email.
    const target = imported[6];
    const created = await fromSearch(
      userId,
      "Elevenfold, Inc.",
      ELEVEN_ROLES[6],
      "https://jobs.elevenfold.example/merchant-tools",
    );
    expect(created).toBeNull();

    const applications = await applicationsOf(userId);
    expect(applications).toHaveLength(11);
    for (const application of applications) {
      if (application.id === target.id) {
        expect(application.jobUrl).toBe("https://jobs.elevenfold.example/merchant-tools");
        expect(await postingDescriptions(application.id)).toHaveLength(1);
      } else {
        // The URL-less population stays URL-less: a company-only rule
        // would have had eleven candidates and this ticket's rule had one.
        expect(application.jobUrl).toBeNull();
        expect(await postingDescriptions(application.id)).toEqual([]);
      }
    }

    // The import side sees one match per role, never eleven.
    for (const [index, role] of ELEVEN_ROLES.entries()) {
      const matches = await findApplicationMatchesForEmailImport(userId, "Elevenfold", role);
      expect(matches.map((match) => match.id)).toEqual([imported[index].id]);
    }
  });

  for (const [company, short, long] of PREFIX_PAIRS) {
    it(`prefix pair at ${company}: importing the SHORT title and searching the LONG one are two applications`, async () => {
      const userId = await newUser();
      const imported = await importedApplication(userId, company, short);

      const created = await fromSearch(
        userId,
        company,
        long,
        `https://jobs.example/${company}/long`,
      );

      expect(created).not.toBeNull();
      expect(created?.role).toBe(long);
      const applications = await applicationsOf(userId);
      expect(applications).toHaveLength(2);
      expect(applications.find((a) => a.id === imported.id)?.jobUrl).toBeNull();
      expect(await postingDescriptions(imported.id)).toEqual([]);
      // And the import side, asked about the LONG title, does not find the
      // short row.
      expect(await findApplicationMatchesForEmailImport(userId, company, long)).toHaveLength(1);
      expect((await findApplicationMatchesForEmailImport(userId, company, long))[0].id).toBe(
        created?.id,
      );
    });

    it(`prefix pair at ${company}: importing the LONG title and searching the SHORT one are two applications`, async () => {
      const userId = await newUser();
      const imported = await importedApplication(userId, company, long);

      const created = await fromSearch(
        userId,
        company,
        short,
        `https://jobs.example/${company}/short`,
      );

      expect(created).not.toBeNull();
      expect(created?.role).toBe(short);
      expect(await applicationsOf(userId)).toHaveLength(2);
      expect((await applicationsOf(userId)).find((a) => a.id === imported.id)?.jobUrl).toBeNull();
      // The import side, asked about the SHORT title, finds only the
      // searched short row -- not the imported long one.
      const matches = await findApplicationMatchesForEmailImport(userId, company, short);
      expect(matches.map((match) => match.id)).toEqual([created?.id]);
    });
  }

  it("the import-side lookup finds an existing URL-less application by its match key (epic c7015f7: importing twice does not create duplicates)", async () => {
    // 21% of Nicole's rows have no URL, so the import side can never lean
    // on one. The second-import path cannot be exercised until the importer
    // exists; this test verifies the lookup finds the row the key would match.
    const userId = await newUser();
    const imported = await importedApplication(userId, "Stripe", "Backend Engineer");
    expect(imported.jobUrl).toBeNull();

    const matches = await findApplicationMatchesForEmailImport(
      userId,
      "Stripe, Inc.",
      "Backend Engineer",
    );
    expect(matches.map((match) => match.id)).toEqual([imported.id]);
    expect(await applicationsOf(userId)).toHaveLength(1);
  });
});

// --------------------------------------------------------------------------
// TICKET a4a782c: an application whose ROLE IS UNKNOWN, at the two call
// sites, against a real Postgres.
//
// test/application-match-key.test.ts pins the predicate and
// test/email-import.test.ts proves two such emails reach the dashboard as two
// rows through the real routes. This file is the middle layer ed55128's own
// review found missing for the prefix pairs: proof that the CALL SITES
// honour the rule, which a pure-function test cannot show.
// --------------------------------------------------------------------------

/**
 * An imported application with NO job title, inserted the way
 * approveEmailImportCandidate inserts one.
 *
 * Raw SQL rather than createApplication, and that is deliberate on both
 * counts: createApplication's `role` is still `string`, because POST
 * /applications is a user typing a row she knows the title of and widening it
 * would be a product change this ticket does not make -- so the ONLY writer
 * of a null role is the approve path, and this mirrors its statement. The
 * approve path itself is exercised end to end in test/email-import.test.ts.
 */
async function importedApplicationWithUnknownRole(
  userId: string,
  company: string,
): Promise<Application> {
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO applications (user_id, company, role, notes, job_url, origin)
     VALUES ($1, $2, NULL, NULL, NULL, 'email')
     RETURNING id::text AS id`,
    [userId, company],
  );
  await addStatusEvent({
    applicationId: inserted.rows[0].id,
    status: "applied",
    source: "email",
    rawNote: "Imported from email (application_confirmation)",
  });
  const found = (await applicationsOf(userId)).find((a) => a.id === inserted.rows[0].id);
  if (found === undefined) throw new Error("unknown-role fixture did not round-trip");
  return found;
}

describe("an unknown role matches nothing, at both call sites (ticket a4a782c)", () => {
  it("the import side asked about a NULL role finds nothing, even when an unknown-role row for that company exists", async () => {
    const userId = await newUser();
    const existing = await importedApplicationWithUnknownRole(userId, "Affirm");
    expect(existing.role).toBeNull();

    // THE MERGE TRAP at the call site: this returning the existing row is
    // what would make the importer count the second email as already tracked
    // and create nothing for it.
    expect(await findApplicationMatchesForEmailImport(userId, "Affirm", null)).toEqual([]);
    // Including under a company spelling that folds to the same key -- the
    // form the collision would actually take.
    expect(await findApplicationMatchesForEmailImport(userId, "Affirm, Inc.", null)).toEqual([]);
  });

  it("the import side asked about a NULL role finds nothing even when a REAL-role row exists for that company", async () => {
    const userId = await newUser();
    await importedApplication(userId, "Affirm", "Staff Engineer");
    expect(await findApplicationMatchesForEmailImport(userId, "Affirm", null)).toEqual([]);
  });

  it("an unknown-role row is not found by a search for a REAL role at the same company", async () => {
    const userId = await newUser();
    await importedApplicationWithUnknownRole(userId, "Affirm");
    expect(await findApplicationMatchesForEmailImport(userId, "Affirm", "Staff Engineer")).toEqual(
      [],
    );
  });

  // ------------------------------------------------------------------
  // THE TICKET'S "a real role arrives later" CASE, STATED AND TESTED.
  //
  // THE ANSWER: it does NOT upgrade the unknown-role row. The search inserts
  // its own application and the two sit side by side as a visible duplicate.
  //
  // WHY, rather than merely what: nothing here knows the found posting is the
  // job the untitled email was about. The employer may well have several
  // openings -- Affirm appears eleven times in Nicole's real export, every
  // one a different role -- so upgrading would write this posting's URL and
  // scoring snapshot onto an application it may not describe, irreversibly
  // and with no sign anything happened. A second row she can see is the
  // recoverable error; see applicationMatchKey.ts's header on which way the
  // rule errs, and 945e806 for the delete endpoint that does not exist yet.
  // ------------------------------------------------------------------
  it("a search that finds a REAL role for a company with an unknown-role row creates a SECOND application and upgrades nothing", async () => {
    const userId = await newUser();
    const unknown = await importedApplicationWithUnknownRole(userId, "Affirm");

    const created = await fromSearch(
      userId,
      "Affirm",
      "Staff Engineer",
      "https://jobs.affirm.example/staff-1",
    );

    // A NEW row, not null -- null here would mean the upgrade path claimed it.
    expect(created).not.toBeNull();
    expect(created?.role).toBe("Staff Engineer");
    expect(created?.origin).toBe("app");
    expect(await applicationsOf(userId)).toHaveLength(2);

    // The unknown-role row is untouched in every respect that matters: still
    // URL-less, still titleless, still carrying its own history, and with no
    // posting snapshot stolen from the searched row.
    const after = (await applicationsOf(userId)).find((a) => a.id === unknown.id);
    expect(after?.jobUrl).toBeNull();
    expect(after?.role).toBeNull();
    expect(after?.origin).toBe("email");
    expect(await postingDescriptions(unknown.id)).toEqual([]);
    expect((await getApplicationStatusHistory(unknown.id)).map((e) => e.status)).toEqual([
      "applied",
    ]);
    // And the searched row got its own snapshot, so it is scoreable.
    expect(await postingDescriptions(created?.id ?? "")).toEqual([POSTING.description]);
  });

  it("an unknown-role row does not become an AMBIGUOUS candidate either -- a real match beside it still upgrades", async () => {
    // The distinction between "matches nothing" and "matches everything". If
    // a null role matched loosely instead of not at all, this search would
    // see two candidates, call it ambiguous, and insert a third row rather
    // than upgrading the one application it genuinely belongs to.
    const userId = await newUser();
    await importedApplicationWithUnknownRole(userId, "Affirm");
    const titled = await importedApplication(userId, "Affirm", "Staff Engineer");

    const result = await fromSearch(
      userId,
      "Affirm",
      "Staff Engineer",
      "https://jobs.affirm.example/staff-1",
    );

    // null => it upgraded in place rather than inserting.
    expect(result).toBeNull();
    expect(await applicationsOf(userId)).toHaveLength(2);
    const upgraded = (await applicationsOf(userId)).find((a) => a.id === titled.id);
    expect(upgraded?.jobUrl).toBe("https://jobs.affirm.example/staff-1");
    expect(await postingDescriptions(titled.id)).toEqual([POSTING.description]);
  });

  it("two unknown-role rows for one company are two applications, and a later search upgrades neither", async () => {
    const userId = await newUser();
    const first = await importedApplicationWithUnknownRole(userId, "Affirm");
    const second = await importedApplicationWithUnknownRole(userId, "Affirm");
    expect(first.id).not.toBe(second.id);

    const created = await fromSearch(
      userId,
      "Affirm",
      "Staff Engineer",
      "https://jobs.affirm.example/staff-1",
    );

    expect(created).not.toBeNull();
    const applications = await applicationsOf(userId);
    expect(applications).toHaveLength(3);
    expect(applications.filter((a) => a.role === null).map((a) => a.jobUrl)).toEqual([null, null]);
  });

  it("the tracker import's matcher cannot claim an unknown-role row either", async () => {
    // findApplicationsWithoutJobUrlByCompanyAndRole compares in SQL, and
    // `lower(btrim(NULL)) = ...` is NULL rather than true -- so a tracker
    // entry carrying a real title cannot absorb an untitled row. Already
    // correct without a change, and asserted here so it stays that way: a
    // COALESCE or IS NOT DISTINCT FROM "fix" would break it silently.
    const userId = await newUser();
    const unknown = await importedApplicationWithUnknownRole(userId, "Affirm");
    expect(
      await findApplicationsWithoutJobUrlByCompanyAndRole(userId, "Affirm", "Staff Engineer"),
    ).toEqual([]);
    // And the row is still there and still untitled.
    expect((await applicationsOf(userId)).map((a) => a.id)).toEqual([unknown.id]);
  });

  it("rows that DO have a role are unaffected: the Stripe case still behaves exactly as ed55128 left it", async () => {
    const userId = await newUser();
    const imported = await importedApplication(userId, "Stripe", "Backend Engineer");
    // An unknown-role row at the SAME company, present throughout, to show it
    // neither blocks nor is chosen by the upgrade.
    await importedApplicationWithUnknownRole(userId, "Stripe");

    const result = await fromSearch(
      userId,
      "Stripe, Inc.",
      "Backend Engineer",
      "https://jobs.stripe.com/backend-1",
    );

    expect(result).toBeNull();
    const upgraded = (await applicationsOf(userId)).find((a) => a.id === imported.id);
    expect(upgraded?.jobUrl).toBe("https://jobs.stripe.com/backend-1");
    expect(await postingDescriptions(imported.id)).toEqual([POSTING.description]);
    expect(await applicationsOf(userId)).toHaveLength(2);
  });
});
