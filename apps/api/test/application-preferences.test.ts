import {
  type ApplicationPreferences,
  DISABILITY_STATUS_OPTIONS,
  GENDER_OPTIONS,
  MAX_ANNUAL_SALARY_USD,
  MAX_TRAVEL_PERCENT,
  MAX_YEARS_OF_EXPERIENCE,
  PRONOUN_OPTIONS,
  RACE_OPTIONS,
  VETERAN_STATUS_OPTIONS,
  type VoluntaryDisclosures,
} from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { scrubDatabaseError } from "../src/application-preferences/db-errors.js";
import { DEFAULT_APPLICATION_PREFERENCES } from "../src/application-preferences/routes.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createSession,
  createUser,
  deleteVoluntaryDisclosures,
  dismissApplicationPreferencesNudge,
  findApplicationPreferences,
  findApplicationPreferencesNudgeDismissed,
  findVoluntaryDisclosures,
  upsertVoluntaryDisclosures,
} from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Tests for /application-preferences and its voluntary-disclosures
// sub-resource (ticket 048f161). Like test/preferences.test.ts, these run
// against a REAL, migrated Postgres; see test/db.test.ts's header for setup.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM application_preferences, voluntary_disclosures LIMIT 0");
  } catch (err) {
    throw new Error(
      `application-preferences.test.ts needs a real, migrated Postgres: ${(err as Error).message}. Run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "sessions",
    "application_preferences",
    "voluntary_disclosures",
  ]);
});

afterAll(async () => {
  await closePool();
});

async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

async function newSignedInUser(email: string): Promise<{ id: string; token: string }> {
  const user = await createUser(email);
  return { id: user.id, token: await signInAs(user.id) };
}

const PREFS_URL = "/application-preferences";
const DISCLOSURES_URL = "/application-preferences/voluntary-disclosures";
const NUDGE_DISMISSED_URL = "/application-preferences/nudge-dismissed";
const DISMISS_NUDGE_URL = "/application-preferences/dismiss-nudge";

/** Nicole's own answers from epic c02e645, with every field filled in. */
const NICOLE: ApplicationPreferences = {
  firstName: "Nicole",
  middleName: "Ann",
  lastName: "Example",
  email: "nicole@example.com",
  phone: "+1 555 0100",
  city: "Portland",
  linkedinUrl: "https://www.linkedin.com/in/example",
  githubUrl: "https://github.com/example",
  authorizedToWorkInUs: true,
  requiresSponsorship: false,
  usCitizen: true,
  canStartImmediately: true,
  currentLocation: "Portland, OR",
  willingToRelocate: false,
  officeDaysOk: true,
  maxTravelPercent: 40,
  salaryAsk: "fixed_amount",
  fixedSalaryAskUsd: 140_000,
  minAnnualSalaryUsd: 100_000,
  optInNewsletters: false,
  optInJobAlerts: false,
  optInSms: false,
  optInWhatsapp: false,
  hasOutsideBusiness: false,
  hasNonCompete: false,
  hasGovernmentTiesOrConflicts: false,
  backgroundCheckConsent: true,
  yearsOfExperience: 12,
  skillRatings: { Python: 7, TypeScript: 9 },
  aiToolsUsed: ["Claude Code", "GitHub Copilot"],
  howDidYouHearAboutUs: "LinkedIn",
  resumeUploadConsent: true,
  resumeChoiceConsent: true,
  submissionMode: "prep_only",
};

/**
 * A second complete payload in which EVERY field differs from NICOLE:
 * booleans flipped, nullable answers set to null, numbers and lists
 * changed. Saving NICOLE and then this proves each field is really written
 * on an update, and not only on the first insert.
 */
const EVERYTHING_DIFFERENT: ApplicationPreferences = {
  firstName: "Alex",
  middleName: null,
  lastName: "Other",
  email: null,
  phone: null,
  city: "Austin",
  linkedinUrl: null,
  githubUrl: null,
  authorizedToWorkInUs: false,
  requiresSponsorship: true,
  usCitizen: null,
  canStartImmediately: false,
  currentLocation: null,
  willingToRelocate: true,
  officeDaysOk: false,
  maxTravelPercent: 0,
  salaryAsk: "range_bottom",
  fixedSalaryAskUsd: null,
  minAnnualSalaryUsd: null,
  optInNewsletters: true,
  optInJobAlerts: true,
  optInSms: true,
  optInWhatsapp: true,
  hasOutsideBusiness: true,
  hasNonCompete: true,
  hasGovernmentTiesOrConflicts: true,
  backgroundCheckConsent: false,
  yearsOfExperience: 0,
  skillRatings: { Go: 0 },
  aiToolsUsed: [],
  howDidYouHearAboutUs: null,
  resumeUploadConsent: false,
  resumeChoiceConsent: false,
  submissionMode: "submit_on_behalf",
};

/** Real, non-decline answers for every disclosure field. */
const REAL_DISCLOSURES: VoluntaryDisclosures = {
  race: "black_or_african_american",
  gender: "non_binary",
  veteranStatus: "protected_veteran",
  disabilityStatus: "has_disability",
  pronouns: "they_them",
};

const NO_DISCLOSURES: VoluntaryDisclosures = {
  race: null,
  gender: null,
  veteranStatus: null,
  disabilityStatus: null,
  pronouns: null,
};

type App = ReturnType<typeof buildApp>;

function request(
  app: App,
  method: "GET" | "PUT" | "DELETE" | "POST",
  url: string,
  token: string,
  payload?: unknown,
) {
  return app.inject({
    method,
    url,
    cookies: { [SESSION_COOKIE_NAME]: token },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

/** The raw application_preferences row, for "nothing changed" checks. */
async function rawPreferencesRow(userId: string): Promise<string | null> {
  const result = await pool.query<{ row: string }>(
    "SELECT to_jsonb(t)::text AS row FROM application_preferences t WHERE user_id = $1",
    [userId],
  );
  return result.rows[0]?.row ?? null;
}

describe("authentication", () => {
  it.each([
    ["GET", PREFS_URL],
    ["PUT", PREFS_URL],
    ["GET", DISCLOSURES_URL],
    ["PUT", DISCLOSURES_URL],
    ["DELETE", DISCLOSURES_URL],
    ["GET", NUDGE_DISMISSED_URL],
    ["POST", DISMISS_NUDGE_URL],
  ] as const)("%s %s without a session is 401 and writes nothing", async (method, url) => {
    const app = buildApp({ logger: false });
    const response = await app.inject({
      method,
      url,
      ...(method === "PUT" ? { payload: url === PREFS_URL ? NICOLE : REAL_DISCLOSURES } : {}),
    });
    expect(response.statusCode).toBe(401);
    const counts = await pool.query(
      "SELECT (SELECT count(*) FROM application_preferences)::int AS a, (SELECT count(*) FROM voluntary_disclosures)::int AS d",
    );
    expect(counts.rows[0]).toEqual({ a: 0, d: 0 });
  });
});

describe("GET/PUT /application-preferences", () => {
  it("a user who never saved gets the defaults with configured: false, not a 404", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("fresh@example.com");

    const response = await request(app, "GET", PREFS_URL, token);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ...DEFAULT_APPLICATION_PREFERENCES, configured: false });
    // Spelled out, so the defaults themselves are pinned and not only echoed.
    expect(response.json()).toMatchObject({
      firstName: null,
      authorizedToWorkInUs: null,
      optInNewsletters: false,
      optInJobAlerts: false,
      optInSms: false,
      optInWhatsapp: false,
      backgroundCheckConsent: false,
      resumeUploadConsent: false,
      skillRatings: {},
      aiToolsUsed: [],
      submissionMode: "prep_only",
    });
  });

  it("every field round-trips through PUT and GET, and the response has no internal fields", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("saver@example.com");

    const saved = await request(app, "PUT", PREFS_URL, token, NICOLE);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ ...NICOLE, configured: true });

    const fetched = await request(app, "GET", PREFS_URL, token);
    expect(fetched.statusCode).toBe(200);
    // toEqual on the whole object: no extra keys (userId, createdAt, any
    // disclosure field) and no missing ones.
    expect(fetched.json()).toEqual({ ...NICOLE, configured: true });
  });

  it.each([
    ["https LinkedIn", "linkedinUrl", "https://linkedin.com/in/someone"],
    ["http LinkedIn", "linkedinUrl", "http://linkedin.com/in/someone"],
    ["https GitHub", "githubUrl", "https://github.com/someone"],
    ["http GitHub", "githubUrl", "http://github.com/someone"],
    ["upper-case scheme", "githubUrl", "HTTPS://github.com/someone"],
    ["null LinkedIn", "linkedinUrl", null],
    ["null GitHub", "githubUrl", null],
  ])("accepts a %s value (%s = %s)", async (_name, field, value) => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("urls@example.com");
    const payload = { ...NICOLE, [field]: value };

    const saved = await request(app, "PUT", PREFS_URL, token, payload);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ [field]: value });
  });

  it("a second save overwrites EVERY field (each one differs between the two saves)", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("resaver@example.com");
    // Guard on the test data itself: every key really does differ.
    for (const key of Object.keys(NICOLE) as (keyof ApplicationPreferences)[]) {
      expect(EVERYTHING_DIFFERENT[key], key).not.toEqual(NICOLE[key]);
    }

    expect((await request(app, "PUT", PREFS_URL, token, NICOLE)).statusCode).toBe(200);
    const second = await request(app, "PUT", PREFS_URL, token, EVERYTHING_DIFFERENT);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ ...EVERYTHING_DIFFERENT, configured: true });
    expect((await request(app, "GET", PREFS_URL, token)).json()).toEqual({
      ...EVERYTHING_DIFFERENT,
      configured: true,
    });
  });

  describe("salaryAsk / fixedSalaryAskUsd (ticket a2830b9)", () => {
    it.each(["range_bottom", "range_midpoint", "range_top"] as const)(
      "accepts %s with fixedSalaryAskUsd null, and round-trips it",
      async (salaryAsk) => {
        const app = buildApp({ logger: false });
        const { token } = await newSignedInUser(`salary-${salaryAsk}@example.com`);
        const payload = { ...NICOLE, salaryAsk, fixedSalaryAskUsd: null };

        const saved = await request(app, "PUT", PREFS_URL, token, payload);
        expect(saved.statusCode).toBe(200);
        expect(saved.json()).toMatchObject({ salaryAsk, fixedSalaryAskUsd: null });
        expect((await request(app, "GET", PREFS_URL, token)).json()).toMatchObject({
          salaryAsk,
          fixedSalaryAskUsd: null,
        });
      },
    );

    it("accepts null (not yet chosen), distinct from any of the four real answers", async () => {
      const app = buildApp({ logger: false });
      const { token } = await newSignedInUser("salary-unanswered@example.com");
      const payload = { ...NICOLE, salaryAsk: null, fixedSalaryAskUsd: null };

      const saved = await request(app, "PUT", PREFS_URL, token, payload);
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ salaryAsk: null, fixedSalaryAskUsd: null });
    });

    it("switching from fixed_amount to a non-fixed choice saves fixedSalaryAskUsd as null", async () => {
      const app = buildApp({ logger: false });
      const { token } = await newSignedInUser("salary-switch@example.com");

      const first = await request(app, "PUT", PREFS_URL, token, NICOLE); // fixed_amount, 140000
      expect(first.statusCode).toBe(200);

      const second = await request(app, "PUT", PREFS_URL, token, {
        ...NICOLE,
        salaryAsk: "range_top",
        fixedSalaryAskUsd: null,
      });
      expect(second.statusCode).toBe(200);
      expect(second.json()).toMatchObject({ salaryAsk: "range_top", fixedSalaryAskUsd: null });
      expect((await request(app, "GET", PREFS_URL, token)).json()).toMatchObject({
        salaryAsk: "range_top",
        fixedSalaryAskUsd: null,
      });
    });

    it("minAnnualSalaryUsd ('Never under') saves and round-trips independently of salaryAsk", async () => {
      const app = buildApp({ logger: false });
      const { token } = await newSignedInUser("salary-floor-independent@example.com");
      // A floor of 100k, asking for a fixed 140k -- a deliberately
      // sensible combination this ticket exists to keep possible.
      const payload = {
        ...NICOLE,
        salaryAsk: "fixed_amount" as const,
        fixedSalaryAskUsd: 140_000,
        minAnnualSalaryUsd: 100_000,
      };

      const saved = await request(app, "PUT", PREFS_URL, token, payload);
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({
        salaryAsk: "fixed_amount",
        fixedSalaryAskUsd: 140_000,
        minAnnualSalaryUsd: 100_000,
      });
    });

    // Ticket 5284798 scope addition: this file had NO test at all for the
    // MAX_ANNUAL_SALARY_USD upper bound before this ticket -- the invalid[]
    // table above covers negative/non-numeric fixedSalaryAskUsd/
    // minAnnualSalaryUsd but never a too-large one, and nothing asserted
    // the cap value itself is accepted. This is the enforcement site the
    // consolidation review called the real hazard (apps/web's copy is a
    // pre-flight courtesy only), so the boundary is pinned here precisely.
    it("accepts exactly MAX_ANNUAL_SALARY_USD for both fixedSalaryAskUsd and minAnnualSalaryUsd", async () => {
      const app = buildApp({ logger: false });
      const { token } = await newSignedInUser("salary-fields-exactly-max@example.com");
      const payload = {
        ...NICOLE,
        salaryAsk: "fixed_amount" as const,
        fixedSalaryAskUsd: MAX_ANNUAL_SALARY_USD,
        minAnnualSalaryUsd: MAX_ANNUAL_SALARY_USD,
      };

      const saved = await request(app, "PUT", PREFS_URL, token, payload);
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({
        fixedSalaryAskUsd: MAX_ANNUAL_SALARY_USD,
        minAnnualSalaryUsd: MAX_ANNUAL_SALARY_USD,
      });
    });
  });

  // Ticket 115414f, moved out of the salaryAsk/fixedSalaryAskUsd describe by
  // that ticket's opus review (2026-12-30): these two were appended after the
  // MAX_ANNUAL_SALARY_USD boundary test, which does belong there, and inherited
  // its block by accident -- so every failure reported under a heading neither
  // test touches. The reviewer read that misleading path six times in its own
  // mutation runs before it stopped noticing. No hooks in that describe or its
  // parent, so the move changes nothing but the reported name.
  // Ticket 115414f: finishing 5284798's set (MAX_YEARS_OF_EXPERIENCE and
  // MAX_TRAVEL_PERCENT, now also in packages/shared). The invalid[] table
  // already asserted one-over-the-cap rejected for maxTravelPercent
  // (101) but never for yearsOfExperience (81), and neither boundary's
  // exactly-at-the-cap ACCEPTED case was ever asserted at this
  // enforcement site -- the same gap 5284798's review found for salary.
  it("accepts exactly MAX_YEARS_OF_EXPERIENCE and MAX_TRAVEL_PERCENT", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("experience-and-travel-exactly-max@example.com");
    const payload = {
      ...NICOLE,
      yearsOfExperience: MAX_YEARS_OF_EXPERIENCE,
      maxTravelPercent: MAX_TRAVEL_PERCENT,
    };

    const saved = await request(app, "PUT", PREFS_URL, token, payload);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      yearsOfExperience: MAX_YEARS_OF_EXPERIENCE,
      maxTravelPercent: MAX_TRAVEL_PERCENT,
    });
  });

  it("rejects MAX_YEARS_OF_EXPERIENCE + 1 with a clean 400", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("experience-one-over-max@example.com");
    const payload = { ...NICOLE, yearsOfExperience: MAX_YEARS_OF_EXPERIENCE + 1 };

    const response = await request(app, "PUT", PREFS_URL, token, payload);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "invalid_body", field: "yearsOfExperience" });
  });

  it("trims text, stores blank text as null, and de-duplicates AI tools", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("trim@example.com");

    const response = await request(app, "PUT", PREFS_URL, token, {
      ...NICOLE,
      firstName: "  Nicole  ",
      middleName: "   ",
      currentLocation: "",
      skillRatings: { " Python ": 7 },
      aiToolsUsed: ["Claude", " Claude ", "Cursor"],
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      firstName: "Nicole",
      middleName: null,
      currentLocation: null,
      skillRatings: { Python: 7 },
      aiToolsUsed: ["Claude", "Cursor"],
    });
  });

  it("stores each field with the right column type and the constraints in the schema", async () => {
    const columns = await pool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
    }>(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_name = 'application_preferences'`,
    );
    const byName = Object.fromEntries(columns.rows.map((c) => [c.column_name, c]));
    expect(byName.years_of_experience).toMatchObject({ data_type: "integer", is_nullable: "YES" });
    expect(byName.max_travel_percent).toMatchObject({ data_type: "integer" });
    expect(byName.min_annual_salary_usd).toMatchObject({ data_type: "integer" });
    expect(byName.skill_ratings).toMatchObject({ data_type: "jsonb", is_nullable: "NO" });
    expect(byName.ai_tools_used).toMatchObject({ data_type: "ARRAY", is_nullable: "NO" });
    expect(byName.authorized_to_work_in_us).toMatchObject({
      data_type: "boolean",
      is_nullable: "YES",
    });
    for (const name of [
      "opt_in_newsletters",
      "opt_in_job_alerts",
      "opt_in_sms",
      "opt_in_whatsapp",
      "background_check_consent",
      "resume_upload_consent",
      // 17cb833. A consent, so the same shape as every other one here:
      // NOT NULL, false until given, never null-as-unknown.
      "resume_choice_consent",
    ]) {
      expect(byName[name], name).toMatchObject({ data_type: "boolean", is_nullable: "NO" });
    }
    expect(byName.submission_mode).toMatchObject({ data_type: "text", is_nullable: "NO" });
    expect(byName.salary_ask).toMatchObject({ data_type: "text", is_nullable: "YES" });
    expect(byName.fixed_salary_ask_usd).toMatchObject({ data_type: "integer", is_nullable: "YES" });
    // No disclosure field is commingled into this table, and both fields
    // ticket a2830b9 removed are genuinely gone, not just unused.
    for (const name of [
      "race",
      "gender",
      "veteran_status",
      "disability_status",
      "pronouns",
      "target_location",
      "accepts_posted_salary_midpoint",
    ]) {
      expect(byName[name], name).toBeUndefined();
    }

    // The database itself rejects out-of-range values written directly,
    // not only the route.
    const user = await createUser("constraints@example.com");
    for (const [column, value] of [
      ["submission_mode", "auto_apply"],
      ["years_of_experience", 81],
      ["years_of_experience", -1],
      ["max_travel_percent", 101],
      ["min_annual_salary_usd", -1],
      ["salary_ask", "range_average"],
      ["fixed_salary_ask_usd", -1],
      ["skill_ratings", '{"Python": 11}'],
      ["skill_ratings", '{"Python": 7.5}'],
      ["skill_ratings", '{"Python": "7"}'],
      ["skill_ratings", "[7]"],
      // Array VALUES: a lax-mode jsonpath unwraps these and lets them
      // through, so the CHECK must be strict (fable review of 048f161).
      ["skill_ratings", '{"Python": [7]}'],
      ["skill_ratings", '{"Python": [5, 6]}'],
      ["skill_ratings", '{"Python": []}'],
      ["skill_ratings", '{"Python": {"level": 7}}'],
    ] as const) {
      await expect(
        pool.query(`INSERT INTO application_preferences (user_id, ${column}) VALUES ($1, $2)`, [
          user.id,
          value,
        ]),
        `${column} = ${value}`,
      ).rejects.toMatchObject({ code: "23514" });
    }
    // The strict CHECK still accepts real ratings, the edges, and no skills.
    for (const ratings of ['{"Python": 7}', '{"Python": 0, "Go": 10}', "{}"]) {
      await pool.query("DELETE FROM application_preferences WHERE user_id = $1", [user.id]);
      await pool.query(
        "INSERT INTO application_preferences (user_id, skill_ratings) VALUES ($1, $2)",
        [user.id, ratings],
      );
    }
    // And both submission modes are accepted.
    for (const mode of ["prep_only", "submit_on_behalf"]) {
      await pool.query("DELETE FROM application_preferences WHERE user_id = $1", [user.id]);
      await pool.query(
        "INSERT INTO application_preferences (user_id, submission_mode) VALUES ($1, $2)",
        [user.id, mode],
      );
    }
  });

  it("the salary-ask biconditional CHECK requires fixed_salary_ask_usd exactly when salary_ask is 'fixed_amount'", async () => {
    const user = await createUser("salary-ask-check@example.com");
    await pool.query("DELETE FROM application_preferences WHERE user_id = $1", [user.id]);

    // Rejected: an amount with no choice of 'fixed_amount'.
    await expect(
      pool.query(
        "INSERT INTO application_preferences (user_id, fixed_salary_ask_usd) VALUES ($1, 50000)",
        [user.id],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "application_preferences_fixed_salary_ask_requires_choice",
    });
    await expect(
      pool.query(
        "INSERT INTO application_preferences (user_id, salary_ask, fixed_salary_ask_usd) VALUES ($1, 'range_bottom', 50000)",
        [user.id],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "application_preferences_fixed_salary_ask_requires_choice",
    });
    // Rejected: 'fixed_amount' chosen with no amount.
    await expect(
      pool.query(
        "INSERT INTO application_preferences (user_id, salary_ask) VALUES ($1, 'fixed_amount')",
        [user.id],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "application_preferences_fixed_salary_ask_requires_choice",
    });

    // Accepted: nothing chosen, a non-fixed choice alone, and 'fixed_amount'
    // together with an amount.
    await pool.query("INSERT INTO application_preferences (user_id) VALUES ($1)", [user.id]);
    await pool.query(
      "UPDATE application_preferences SET salary_ask = 'range_midpoint' WHERE user_id = $1",
      [user.id],
    );
    await pool.query(
      "UPDATE application_preferences SET salary_ask = 'fixed_amount', fixed_salary_ask_usd = 140000 WHERE user_id = $1",
      [user.id],
    );
    const row = await pool.query(
      "SELECT salary_ask, fixed_salary_ask_usd FROM application_preferences WHERE user_id = $1",
      [user.id],
    );
    expect(row.rows[0]).toEqual({ salary_ask: "fixed_amount", fixed_salary_ask_usd: 140000 });
  });

  it("keeps each user's preferences to themselves", async () => {
    const app = buildApp({ logger: false });
    const alice = await newSignedInUser("alice@example.com");
    const bob = await newSignedInUser("bob@example.com");

    await request(app, "PUT", PREFS_URL, alice.token, NICOLE);

    expect((await request(app, "GET", PREFS_URL, bob.token)).json()).toEqual({
      ...DEFAULT_APPLICATION_PREFERENCES,
      configured: false,
    });
  });

  it("sends Cache-Control: no-store on every response", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("cache@example.com");
    for (const [method, url, payload] of [
      ["GET", PREFS_URL, undefined],
      ["PUT", PREFS_URL, NICOLE],
      ["PUT", PREFS_URL, { nope: true }],
      ["GET", DISCLOSURES_URL, undefined],
      ["PUT", DISCLOSURES_URL, REAL_DISCLOSURES],
      ["DELETE", DISCLOSURES_URL, undefined],
    ] as const) {
      const response = await request(app, method, url, token, payload);
      expect(response.headers["cache-control"], `${method} ${url}`).toBe("no-store");
    }
  });
});

describe("PUT /application-preferences validation: rejected with 400, nothing written", () => {
  const invalid: [string, unknown, string | undefined][] = [
    ["a null body", null, undefined],
    ["an array body", [NICOLE], undefined],
    ["a missing key", (({ phone: _, ...rest }) => rest)(NICOLE), "phone"],
    ["an unknown key", { ...NICOLE, nickname: "Nic" }, undefined],
    ["a snake_case key", { ...NICOLE, first_name: "Nicole" }, undefined],
    ["a disclosure field sent to the wrong endpoint", { ...NICOLE, race: "asian" }, undefined],
    [
      "years of experience as a string",
      { ...NICOLE, yearsOfExperience: "12" },
      "yearsOfExperience",
    ],
    ["fractional years of experience", { ...NICOLE, yearsOfExperience: 2.5 }, "yearsOfExperience"],
    ["negative years of experience", { ...NICOLE, yearsOfExperience: -1 }, "yearsOfExperience"],
    ["travel over 100%", { ...NICOLE, maxTravelPercent: 101 }, "maxTravelPercent"],
    ["a negative salary floor", { ...NICOLE, minAnnualSalaryUsd: -1 }, "minAnnualSalaryUsd"],
    ["a salary floor as a string", { ...NICOLE, minAnnualSalaryUsd: "100k" }, "minAnnualSalaryUsd"],
    // Ticket 5284798: this table had no over-the-cap case for either salary
    // field before this ticket, so MAX_ANNUAL_SALARY_USD + 1 was never
    // actually asserted rejected here -- only the unrelated negative/
    // string-typed cases above were.
    [
      "a salary floor one over MAX_ANNUAL_SALARY_USD",
      { ...NICOLE, minAnnualSalaryUsd: MAX_ANNUAL_SALARY_USD + 1 },
      "minAnnualSalaryUsd",
    ],
    ["an unknown submission mode", { ...NICOLE, submissionMode: "auto" }, "submissionMode"],
    ["a null submission mode", { ...NICOLE, submissionMode: null }, "submissionMode"],
    ["an unknown salary ask", { ...NICOLE, salaryAsk: "range_average" }, "salaryAsk"],
    [
      "'fixed_amount' with no fixedSalaryAskUsd",
      { ...NICOLE, salaryAsk: "fixed_amount", fixedSalaryAskUsd: null },
      "fixedSalaryAskUsd",
    ],
    [
      "a fixedSalaryAskUsd without choosing 'fixed_amount'",
      { ...NICOLE, salaryAsk: "range_bottom", fixedSalaryAskUsd: 140_000 },
      "fixedSalaryAskUsd",
    ],
    ["a negative fixed salary amount", { ...NICOLE, fixedSalaryAskUsd: -1 }, "fixedSalaryAskUsd"],
    [
      "a fixed salary amount one over MAX_ANNUAL_SALARY_USD",
      { ...NICOLE, fixedSalaryAskUsd: MAX_ANNUAL_SALARY_USD + 1 },
      "fixedSalaryAskUsd",
    ],
    [
      "a fixed salary amount as a string",
      { ...NICOLE, fixedSalaryAskUsd: "140k" },
      "fixedSalaryAskUsd",
    ],
    ["a skill rating over 10", { ...NICOLE, skillRatings: { Python: 11 } }, "skillRatings"],
    ["a negative skill rating", { ...NICOLE, skillRatings: { Python: -1 } }, "skillRatings"],
    ["a fractional skill rating", { ...NICOLE, skillRatings: { Python: 7.5 } }, "skillRatings"],
    ["a skill rating as a string", { ...NICOLE, skillRatings: { Python: "7" } }, "skillRatings"],
    ["skill ratings as an array", { ...NICOLE, skillRatings: [["Python", 7]] }, "skillRatings"],
    ["a blank skill name", { ...NICOLE, skillRatings: { " ": 5 } }, "skillRatings"],
    [
      "the same skill twice after trimming",
      { ...NICOLE, skillRatings: { Python: 7, " Python": 3 } },
      "skillRatings",
    ],
    ["a null opt-in", { ...NICOLE, optInSms: null }, "optInSms"],
    ["a string opt-in", { ...NICOLE, optInWhatsapp: "no" }, "optInWhatsapp"],
    ["a null consent", { ...NICOLE, resumeUploadConsent: null }, "resumeUploadConsent"],
    // 17cb833: the same strictness on the second consent. A missing field
    // is rejected too, not defaulted, which is what keeps a client from
    // granting or withdrawing it by omission.
    [
      "a null resume-choice consent",
      { ...NICOLE, resumeChoiceConsent: null },
      "resumeChoiceConsent",
    ],
    [
      "a string resume-choice consent",
      { ...NICOLE, resumeChoiceConsent: "true" },
      "resumeChoiceConsent",
    ],
    ["a string yes/no answer", { ...NICOLE, usCitizen: "yes" }, "usCitizen"],
    ["a malformed email", { ...NICOLE, email: "not an email" }, "email"],
    [
      "a javascript: LinkedIn URL",
      { ...NICOLE, linkedinUrl: "javascript:alert(1)" },
      "linkedinUrl",
    ],
    ["a data: LinkedIn URL", { ...NICOLE, linkedinUrl: "data:text/html,hi" }, "linkedinUrl"],
    ["a vbscript: LinkedIn URL", { ...NICOLE, linkedinUrl: "vbscript:msgbox(1)" }, "linkedinUrl"],
    [
      "a bare-host LinkedIn URL",
      { ...NICOLE, linkedinUrl: "linkedin.com/in/example" },
      "linkedinUrl",
    ],
    ["a javascript: GitHub URL", { ...NICOLE, githubUrl: "javascript:alert(1)" }, "githubUrl"],
    ["a data: GitHub URL", { ...NICOLE, githubUrl: "data:text/html,hi" }, "githubUrl"],
    ["a vbscript: GitHub URL", { ...NICOLE, githubUrl: "vbscript:msgbox(1)" }, "githubUrl"],
    ["an ftp GitHub URL", { ...NICOLE, githubUrl: "ftp://github.com/example" }, "githubUrl"],
    ["a control character", { ...NICOLE, city: "Port\u0000land" }, "city"],
    ["an over-long name", { ...NICOLE, lastName: "x".repeat(201) }, "lastName"],
    [
      "exactly 101 astral-plane characters in firstName (101 code points, 202 UTF-16 units)",
      { ...NICOLE, firstName: String.fromCodePoint(0x1d400).repeat(101) },
      "firstName",
    ],
    ["AI tools as a string", { ...NICOLE, aiToolsUsed: "Claude" }, "aiToolsUsed"],
    ["a blank AI tool", { ...NICOLE, aiToolsUsed: ["Claude", ""] }, "aiToolsUsed"],
    // Lone UTF-16 surrogates (not well-formed Unicode). As a skill name this
    // used to reach Postgres and come back as a raw 500 (22P02); in a text
    // column it used to be stored silently as U+FFFD.
    [
      "a lone surrogate in a skill name",
      { ...NICOLE, skillRatings: { "a\ud800": 5 } },
      "skillRatings",
    ],
    ["a lone surrogate in a text field", { ...NICOLE, firstName: "Nic\udc00ole" }, "firstName"],
    ["a lone surrogate in an AI tool", { ...NICOLE, aiToolsUsed: ["\ud800"] }, "aiToolsUsed"],
    ["a lone surrogate in an email", { ...NICOLE, email: "n\ud800@example.com" }, "email"],
    [
      "a lone surrogate in the long text field",
      { ...NICOLE, howDidYouHearAboutUs: "a friend \udbff" },
      "howDidYouHearAboutUs",
    ],
  ];

  it.each(invalid)("%s", async (_name, payload, field) => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("invalid@example.com");
    expect((await request(app, "PUT", PREFS_URL, token, EVERYTHING_DIFFERENT)).statusCode).toBe(
      200,
    );
    const before = await rawPreferencesRow(id);

    const response = await request(app, "PUT", PREFS_URL, token, payload);

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "invalid_body" });
    if (field !== undefined) expect(response.json().field).toBe(field);
    expect(await rawPreferencesRow(id)).toBe(before);
  });
});

describe("lone surrogates on the wire", () => {
  it("a raw JSON body with a \\ud800 escape gets a 400, not a 500 and not a U+FFFD save", async () => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("surrogate@example.com");
    // Written by hand, so the escape is exactly what a client would send.
    for (const body of [
      JSON.stringify({ ...NICOLE, skillRatings: {} }).replace(
        '"skillRatings":{}',
        '"skillRatings":{"a\\ud800":5}',
      ),
      JSON.stringify(NICOLE).replace('"firstName":"Nicole"', '"firstName":"a\\ud800"'),
    ]) {
      expect(body).toContain("\\ud800");
      const response = await app.inject({
        method: "PUT",
        url: PREFS_URL,
        cookies: { [SESSION_COOKIE_NAME]: token },
        headers: { "content-type": "application/json" },
        payload: body,
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: "invalid_body" });
    }
    expect(await findApplicationPreferences(id)).toBeNull();
  });
});

describe("database errors are scrubbed before they reach a response or a log", () => {
  it("scrubDatabaseError keeps only the SQLSTATE and schema names", () => {
    // Shaped like a real pg DatabaseError for a CHECK violation.
    const raw = Object.assign(
      new Error('new row for relation "voluntary_disclosures" violates check constraint "x_check"'),
      {
        code: "23514",
        severity: "ERROR",
        detail: "Failing row contains (uuid, black_or_african_american, non_binary).",
        where: 'JSON data, line 1: {"SECRET-SKILL',
        hint: "SECRET-HINT",
        schema: "public",
        table: "voluntary_disclosures",
        column: undefined,
        constraint: "x_check",
        routine: "ExecConstraints",
      },
    );
    const scrubbed = scrubDatabaseError(raw);
    expect(scrubbed).toEqual({
      code: "23514",
      constraint: "x_check",
      table: "voluntary_disclosures",
      column: null,
    });
    const serialized = JSON.stringify(scrubbed);
    for (const leaked of ["black_or_african_american", "non_binary", "SECRET", "Failing row"]) {
      expect(serialized).not.toContain(leaked);
    }
    // A field that does not look like an identifier is dropped, not passed on.
    expect(scrubDatabaseError({ code: "not a code", constraint: "x (Nicole)" })).toEqual({
      code: null,
      constraint: null,
      table: null,
      column: null,
    });
    expect(scrubDatabaseError("boom")).toEqual({
      code: null,
      constraint: null,
      table: null,
      column: null,
    });
  });

  // Reproduces the fable review's scenario: a CHECK in the database that is
  // narrower than the route's validation (schema drift), so a PUT the route
  // accepts fails in Postgres. The extra constraint is added NOT VALID (so
  // existing rows are not checked) and always dropped again.
  it.each([
    {
      name: "voluntary disclosures",
      table: "voluntary_disclosures",
      check: "race IS DISTINCT FROM 'black_or_african_american'",
      url: DISCLOSURES_URL,
      payload: REAL_DISCLOSURES as unknown,
      secrets: Object.values(REAL_DISCLOSURES) as string[],
    },
    {
      name: "application preferences",
      table: "application_preferences",
      check: "first_name IS DISTINCT FROM 'Zebulon'",
      url: PREFS_URL,
      payload: {
        ...NICOLE,
        firstName: "Zebulon",
        lastName: "Quixotically",
        phone: "+1 555 0199",
        skillRatings: { Fortran: 9 },
      } as unknown,
      secrets: ["Zebulon", "Quixotically", "555 0199", "Fortran", "Portland"],
    },
  ])("$name: a real CHECK violation answers a scrubbed 500 and logs no values", async (c) => {
    const constraint = `drift_test_${c.table}_check`;
    const lines: string[] = [];
    const app = buildApp({ logDestination: { write: (line) => lines.push(line) } });
    const { token } = await newSignedInUser("drift@example.com");
    await pool.query(
      `ALTER TABLE ${c.table} ADD CONSTRAINT ${constraint} CHECK (${c.check}) NOT VALID`,
    );
    try {
      const response = await request(app, "PUT", c.url, token, c.payload);
      await app.close();

      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: "database_error",
        message: "The data could not be saved or loaded.",
        constraint,
      });
      expect(response.headers["cache-control"]).toBe("no-store");

      const logged = lines.join("\n");
      // The failure IS logged, with the constraint name and SQLSTATE...
      expect(logged).toContain("application preferences database error");
      expect(logged).toContain(constraint);
      expect(logged).toContain("23514");
      // ...but none of the row's values, and none of pg's raw text.
      for (const text of [response.body, logged]) {
        for (const secret of c.secrets) expect(text).not.toContain(secret);
        expect(text).not.toContain("Failing row");
        expect(text).not.toContain("violates check constraint");
      }
    } finally {
      await pool.query(`ALTER TABLE ${c.table} DROP CONSTRAINT IF EXISTS ${constraint}`);
    }
  });
});

describe("the configured signal", () => {
  it("is false (and findApplicationPreferences is null) before a save, true after", async () => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("configured@example.com");

    expect(await findApplicationPreferences(id)).toBeNull();
    expect((await request(app, "GET", PREFS_URL, token)).json().configured).toBe(false);

    await request(app, "PUT", PREFS_URL, token, DEFAULT_APPLICATION_PREFERENCES);

    // Saving the all-default answers still counts: the user has saved.
    expect(await findApplicationPreferences(id)).not.toBeNull();
    expect((await request(app, "GET", PREFS_URL, token)).json().configured).toBe(true);
  });

  it("is not made true by saving voluntary disclosures alone, or by another user's save", async () => {
    const app = buildApp({ logger: false });
    const alice = await newSignedInUser("alice@example.com");
    const bob = await newSignedInUser("bob@example.com");

    await request(app, "PUT", DISCLOSURES_URL, alice.token, REAL_DISCLOSURES);
    await request(app, "PUT", PREFS_URL, bob.token, NICOLE);

    expect(await findApplicationPreferences(alice.id)).toBeNull();
    expect((await request(app, "GET", PREFS_URL, alice.token)).json().configured).toBe(false);
  });

  it("stays true after the voluntary disclosures are deleted", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("stays@example.com");
    await request(app, "PUT", PREFS_URL, token, NICOLE);
    await request(app, "PUT", DISCLOSURES_URL, token, REAL_DISCLOSURES);

    await request(app, "DELETE", DISCLOSURES_URL, token);

    expect((await request(app, "GET", PREFS_URL, token)).json().configured).toBe(true);
  });
});

describe("voluntary disclosures: GET/PUT", () => {
  it("a user who never saved gets every answer null (not answered), not 'decline_to_answer'", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("fresh@example.com");

    const response = await request(app, "GET", DISCLOSURES_URL, token);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(NO_DISCLOSURES);
  });

  it("real, non-decline answers round-trip and are stored as given", async () => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("discloser@example.com");

    const saved = await request(app, "PUT", DISCLOSURES_URL, token, REAL_DISCLOSURES);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual(REAL_DISCLOSURES);
    expect((await request(app, "GET", DISCLOSURES_URL, token)).json()).toEqual(REAL_DISCLOSURES);

    const row = await pool.query(
      "SELECT race, gender, veteran_status, disability_status, pronouns FROM voluntary_disclosures WHERE user_id = $1",
      [id],
    );
    expect(row.rows).toEqual([
      {
        race: "black_or_african_american",
        gender: "non_binary",
        veteran_status: "protected_veteran",
        disability_status: "has_disability",
        pronouns: "they_them",
      },
    ]);
  });

  it("every listed option of every field is accepted and round-trips (the schema matches the shared lists)", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("every-option@example.com");
    const lists = {
      race: RACE_OPTIONS,
      gender: GENDER_OPTIONS,
      veteranStatus: VETERAN_STATUS_OPTIONS,
      disabilityStatus: DISABILITY_STATUS_OPTIONS,
      pronouns: PRONOUN_OPTIONS,
    };
    const longest = Math.max(...Object.values(lists).map((list) => list.length));
    for (let i = 0; i < longest; i++) {
      const payload = Object.fromEntries(
        Object.entries(lists).map(([key, list]) => [key, list[i % list.length]]),
      ) as unknown as VoluntaryDisclosures;
      const response = await request(app, "PUT", DISCLOSURES_URL, token, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(200);
      expect((await request(app, "GET", DISCLOSURES_URL, token)).json()).toEqual(payload);
    }
  });

  it("each field is a real choice: one field declined, others answered, others unanswered", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("mixed@example.com");
    const mixed: VoluntaryDisclosures = {
      race: "decline_to_answer",
      gender: "female",
      veteranStatus: null,
      disabilityStatus: "no_disability",
      pronouns: null,
    };

    await request(app, "PUT", DISCLOSURES_URL, token, mixed);

    expect((await request(app, "GET", DISCLOSURES_URL, token)).json()).toEqual(mixed);
  });

  it("an answer can be changed, and changed back to not answered", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("change@example.com");

    await request(app, "PUT", DISCLOSURES_URL, token, REAL_DISCLOSURES);
    await request(app, "PUT", DISCLOSURES_URL, token, NO_DISCLOSURES);

    expect((await request(app, "GET", DISCLOSURES_URL, token)).json()).toEqual(NO_DISCLOSURES);
  });

  it.each([
    ["an unknown option", { ...REAL_DISCLOSURES, race: "martian" }, "race"],
    [
      "a boolean instead of a choice",
      { ...REAL_DISCLOSURES, veteranStatus: true },
      "veteranStatus",
    ],
    [
      "a display label instead of the option id",
      { ...REAL_DISCLOSURES, pronouns: "she/her" },
      "pronouns",
    ],
    ["a missing key", (({ gender: _, ...rest }) => rest)(REAL_DISCLOSURES), "gender"],
    ["an unknown key", { ...REAL_DISCLOSURES, ethnicity: "x" }, undefined],
    ["an application-preferences field", { ...REAL_DISCLOSURES, firstName: "Nicole" }, undefined],
    ["a null body", null, undefined],
  ])("rejects %s with 400 and leaves the saved answers alone", async (_name, payload, field) => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("bad-disclosure@example.com");
    const mixed: VoluntaryDisclosures = { ...NO_DISCLOSURES, gender: "male" };
    await request(app, "PUT", DISCLOSURES_URL, token, mixed);

    const response = await request(app, "PUT", DISCLOSURES_URL, token, payload);

    expect(response.statusCode).toBe(400);
    if (field !== undefined) expect(response.json().field).toBe(field);
    expect(await findVoluntaryDisclosures(id)).toMatchObject(mixed);
  });

  it("the database itself rejects an unlisted value written directly", async () => {
    const user = await createUser("direct@example.com");
    for (const column of ["race", "gender", "veteran_status", "disability_status", "pronouns"]) {
      await expect(
        pool.query(`INSERT INTO voluntary_disclosures (user_id, ${column}) VALUES ($1, 'yes')`, [
          user.id,
        ]),
        column,
      ).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("saving application preferences never touches the disclosures, and vice versa", async () => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("separate@example.com");
    await request(app, "PUT", DISCLOSURES_URL, token, REAL_DISCLOSURES);
    const rawDisclosuresRow = async () =>
      (
        await pool.query<{ row: string }>(
          "SELECT to_jsonb(t)::text AS row FROM voluntary_disclosures t WHERE user_id = $1",
          [id],
        )
      ).rows[0]?.row;

    // Saving preferences leaves the disclosures row byte-for-byte alone
    // (updated_at included).
    const disclosuresBefore = await rawDisclosuresRow();
    expect(disclosuresBefore).toBeDefined();
    expect((await request(app, "PUT", PREFS_URL, token, EVERYTHING_DIFFERENT)).statusCode).toBe(
      200,
    );
    expect(await rawDisclosuresRow()).toBe(disclosuresBefore);

    // And saving disclosures leaves the preferences row byte-for-byte alone.
    const prefsBefore = await rawPreferencesRow(id);
    expect((await request(app, "PUT", DISCLOSURES_URL, token, NO_DISCLOSURES)).statusCode).toBe(
      200,
    );
    expect(await rawPreferencesRow(id)).toBe(prefsBefore);
  });
});

describe("voluntary disclosures: independent delete", () => {
  it("DELETE removes the disclosures row and leaves application preferences byte-for-byte intact", async () => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("wipe@example.com");
    await request(app, "PUT", PREFS_URL, token, NICOLE);
    await request(app, "PUT", DISCLOSURES_URL, token, REAL_DISCLOSURES);
    const prefsBefore = await rawPreferencesRow(id);
    expect(prefsBefore).not.toBeNull();

    const response = await request(app, "DELETE", DISCLOSURES_URL, token);

    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");
    // The row itself is gone (a real delete, not cleared columns).
    const rows = await pool.query("SELECT 1 FROM voluntary_disclosures WHERE user_id = $1", [id]);
    expect(rows.rows).toEqual([]);
    expect((await request(app, "GET", DISCLOSURES_URL, token)).json()).toEqual(NO_DISCLOSURES);
    // Everything else: untouched, including updated_at.
    expect(await rawPreferencesRow(id)).toBe(prefsBefore);
    expect((await request(app, "GET", PREFS_URL, token)).json()).toEqual({
      ...NICOLE,
      configured: true,
    });
  });

  it("only deletes the signed-in user's disclosures", async () => {
    const app = buildApp({ logger: false });
    const alice = await newSignedInUser("alice@example.com");
    const bob = await newSignedInUser("bob@example.com");
    await request(app, "PUT", DISCLOSURES_URL, alice.token, REAL_DISCLOSURES);
    await request(app, "PUT", DISCLOSURES_URL, bob.token, REAL_DISCLOSURES);

    await request(app, "DELETE", DISCLOSURES_URL, alice.token);

    expect((await request(app, "GET", DISCLOSURES_URL, bob.token)).json()).toEqual(
      REAL_DISCLOSURES,
    );
  });

  it("is 204 when there is nothing to delete, and works without any application preferences", async () => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("nothing@example.com");

    expect((await request(app, "DELETE", DISCLOSURES_URL, token)).statusCode).toBe(204);

    await request(app, "PUT", DISCLOSURES_URL, token, REAL_DISCLOSURES);
    expect((await request(app, "DELETE", DISCLOSURES_URL, token)).statusCode).toBe(204);
    expect((await request(app, "DELETE", DISCLOSURES_URL, token)).statusCode).toBe(204);
    expect(await findVoluntaryDisclosures(id)).toBeNull();
    expect(await findApplicationPreferences(id)).toBeNull();
  });

  it("deleteVoluntaryDisclosures reports whether a row existed", async () => {
    const user = await createUser("query@example.com");
    expect(await deleteVoluntaryDisclosures(user.id)).toBe(false);
    await upsertVoluntaryDisclosures(user.id, REAL_DISCLOSURES);
    expect(await deleteVoluntaryDisclosures(user.id)).toBe(true);
    expect(await findVoluntaryDisclosures(user.id)).toBeNull();
  });

  it("deleting the user removes both tables' rows (ON DELETE CASCADE)", async () => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("cascade@example.com");
    await request(app, "PUT", PREFS_URL, token, NICOLE);
    await request(app, "PUT", DISCLOSURES_URL, token, REAL_DISCLOSURES);

    await pool.query("DELETE FROM users WHERE id = $1", [id]);

    expect(await findApplicationPreferences(id)).toBeNull();
    expect(await findVoluntaryDisclosures(id)).toBeNull();
  });
});

describe("GET /application-preferences/nudge-dismissed and POST /application-preferences/dismiss-nudge (ticket df4a5db)", () => {
  it("a user who has never dismissed gets { dismissed: false }, not a 404", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("never-dismissed@example.com");

    const response = await request(app, "GET", NUDGE_DISMISSED_URL, token);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ dismissed: false });
  });

  it("dismissing sets the flag, and it is then reflected on a later GET -- the 'persists across a reload' contract", async () => {
    const app = buildApp({ logger: false });
    const { id, token } = await newSignedInUser("dismisser@example.com");

    const dismissResponse = await request(app, "POST", DISMISS_NUDGE_URL, token);
    expect(dismissResponse.statusCode).toBe(200);
    expect(dismissResponse.json()).toEqual({ dismissed: true });

    // A brand-new request with the same session -- simulating a reload --
    // still sees it, because this is read from the database, not from
    // anything held in memory for this one request/response cycle.
    const laterGet = await request(app, "GET", NUDGE_DISMISSED_URL, token);
    expect(laterGet.statusCode).toBe(200);
    expect(laterGet.json()).toEqual({ dismissed: true });

    // And the underlying query function the route calls agrees.
    expect(await findApplicationPreferencesNudgeDismissed(id)).toBe(true);
  });

  it("is idempotent: dismissing twice is not an error and leaves the flag true", async () => {
    const app = buildApp({ logger: false });
    const { token } = await newSignedInUser("idempotent@example.com");

    expect((await request(app, "POST", DISMISS_NUDGE_URL, token)).statusCode).toBe(200);
    const second = await request(app, "POST", DISMISS_NUDGE_URL, token);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ dismissed: true });
  });

  it("is independent of applicationPreferencesConfigured in both directions", async () => {
    const app = buildApp({ logger: false });

    // Dismissing never creates an application_preferences row, i.e. never
    // flips `configured` on as a side effect.
    const { id: dismisserId, token: dismisserToken } = await newSignedInUser(
      "dismiss-only@example.com",
    );
    await request(app, "POST", DISMISS_NUDGE_URL, dismisserToken);
    expect((await request(app, "GET", PREFS_URL, dismisserToken)).json()).toMatchObject({
      configured: false,
    });
    expect(await findApplicationPreferences(dismisserId)).toBeNull();

    // And saving application preferences never dismisses the nudge as a
    // side effect -- the two signals are OR'd by the dashboard, not coupled
    // server-side.
    const { id: saverId, token: saverToken } = await newSignedInUser("save-only@example.com");
    await request(app, "PUT", PREFS_URL, saverToken, NICOLE);
    expect((await request(app, "GET", NUDGE_DISMISSED_URL, saverToken)).json()).toEqual({
      dismissed: false,
    });
    expect(await findApplicationPreferencesNudgeDismissed(saverId)).toBe(false);
  });

  it("only dismisses the signed-in user's own nudge", async () => {
    const app = buildApp({ logger: false });
    const alice = await newSignedInUser("alice-nudge@example.com");
    const bob = await newSignedInUser("bob-nudge@example.com");

    await request(app, "POST", DISMISS_NUDGE_URL, alice.token);

    expect((await request(app, "GET", NUDGE_DISMISSED_URL, alice.token)).json()).toEqual({
      dismissed: true,
    });
    expect((await request(app, "GET", NUDGE_DISMISSED_URL, bob.token)).json()).toEqual({
      dismissed: false,
    });
  });

  it("dismissApplicationPreferencesNudge/findApplicationPreferencesNudgeDismissed round-trip directly", async () => {
    const user = await createUser("query-nudge@example.com");
    expect(await findApplicationPreferencesNudgeDismissed(user.id)).toBe(false);
    await dismissApplicationPreferencesNudge(user.id);
    expect(await findApplicationPreferencesNudgeDismissed(user.id)).toBe(true);
  });
});
