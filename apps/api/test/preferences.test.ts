import { MAX_ANNUAL_SALARY_USD } from "@friendly-job-finder/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import {
  createAnonymousResumeUpload,
  createSession,
  createUser,
  linkResumeToUser,
  saveResumeAnalysis,
} from "../src/db/queries.js";
import { MAX_SUGGESTED_TITLES } from "../src/resumes/analysis.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Runs against a REAL Postgres, migrated with apps/api's migrate:up -- same
// requirements and reasoning as test/db.test.ts and test/applications.test.ts's
// headers. See test/db.test.ts for setup steps if these fail to connect.
// --------------------------------------------------------------------------

const pool = getPool();

beforeAll(async () => {
  try {
    await pool.query("SELECT 1 FROM search_preferences LIMIT 0");
  } catch (err) {
    const host = process.env.POSTGRES_HOST ?? "localhost";
    const port = process.env.POSTGRES_PORT ?? "5432";
    const db = process.env.POSTGRES_DB ?? "(POSTGRES_DB unset)";
    throw new Error(
      `preferences.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, [
    "users",
    "search_preferences",
    // Ticket 43b1ee8. Listed explicitly even though TRUNCATE ... CASCADE
    // of `users` already reaches it through its foreign key -- so a reader
    // of this list sees every table these tests write to.
    "seen_job_titles",
    "sessions",
    "resumes",
  ]);
});

afterAll(async () => {
  await closePool();
});

/**
 * Establishes a session for a user directly through the query layer,
 * bypassing the Google sign-in flow -- same shortcut test/applications.test.ts
 * uses, for the same reason (sign-in itself is covered by test/auth.test.ts).
 */
async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

const VALID_PAYLOAD = {
  titleInclude: ["Engineer"],
  nearLocations: ["Seattle, WA"],
  remoteOk: true,
  expandNearbyCities: false,
  dataSources: ["greenhouse"],
};

/**
 * What GET /preferences answers after VALID_PAYLOAD has been saved. GET's
 * response shape was identical to a PUT body between ticket 95b350a
 * (which removed the `configured` field ticket 910924a had added) and
 * ticket f1e686b (which brought a `configured` field back, for an
 * unrelated reason -- see routes.ts's toResponse comment). Both PUT's
 * save response and GET's later read answer `configured: true` once a
 * row has been saved, so this is still just an alias for readability at
 * each call site below, not a different shape.
 */
const VALID_PAYLOAD_RESPONSE = {
  ...VALID_PAYLOAD,
  configured: true,
  expandNearbyCities: false,
  nearbyCityWarnings: [],
  minAnnualSalaryUsd: null,
};

describe("GET /preferences", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({ method: "GET", url: "/preferences" });

    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("returns all-empty defaults -- not a 404 -- for a user who has never saved any", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("fresh@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      dataSources: [],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: false,
    });
  });

  it("reports configured: true for a user who saved an intentionally EMPTY titleInclude -- a saved row is the signal, not a non-empty array (ticket f1e686b)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("cleared-and-saved@example.com");
    const token = await signInAs(user.id);

    await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    const response = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(response.json()).toEqual({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      dataSources: [],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });
  });
});

describe("PUT /preferences", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      payload: { titleInclude: ["Engineer"] },
    });

    expect(response.statusCode).toBe(401);
    expect((response.json() as { error: string }).error).toBe("unauthenticated");
  });

  it("saves all 4 fields and GET immediately reflects them", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("saver@example.com");
    const token = await signInAs(user.id);

    const saveResponse = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: ["Staff Engineer", "Senior Backend Engineer"],
        nearLocations: ["Seattle, WA", "Remote"],
        remoteOk: true,
        expandNearbyCities: false,
        dataSources: ["greenhouse", "lever", "ashby"],
      },
    });

    expect(saveResponse.statusCode).toBe(200);
    expect(saveResponse.json()).toEqual({
      titleInclude: ["Staff Engineer", "Senior Backend Engineer"],
      nearLocations: ["Seattle, WA", "Remote"],
      remoteOk: true,
      dataSources: ["greenhouse", "lever", "ashby"],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });

    const getResponse = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });

    expect(getResponse.json()).toEqual({
      titleInclude: ["Staff Engineer", "Senior Backend Engineer"],
      nearLocations: ["Seattle, WA", "Remote"],
      remoteOk: true,
      dataSources: ["greenhouse", "lever", "ashby"],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });
  });

  it("overwrites cleanly on a second save -- a current-state row, not history", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("resaver@example.com");
    const token = await signInAs(user.id);

    await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: ["Engineer"],
        nearLocations: ["Seattle, WA"],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: ["greenhouse"],
      },
    });

    const secondSave = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: ["Product Manager"],
        nearLocations: ["Austin, TX"],
        remoteOk: true,
        expandNearbyCities: false,
        dataSources: ["usajobs"],
      },
    });

    expect(secondSave.statusCode).toBe(200);
    expect(secondSave.json()).toEqual({
      titleInclude: ["Product Manager"],
      nearLocations: ["Austin, TX"],
      remoteOk: true,
      dataSources: ["usajobs"],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });

    // Confirmed against the table directly, not just the route's own
    // response -- proves this is one overwritten row, not two rows ever
    // having existed.
    const rows = (
      await pool.query("SELECT COUNT(*) AS count FROM search_preferences WHERE user_id = $1", [
        user.id,
      ])
    ).rows;
    expect(Number(rows[0].count)).toBe(1);

    const getResponse = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(getResponse.json()).toEqual({
      titleInclude: ["Product Manager"],
      nearLocations: ["Austin, TX"],
      remoteOk: true,
      dataSources: ["usajobs"],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });
  });

  it("allows selecting zero data sources without crashing or rejecting", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("zero-sources@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: ["Engineer"],
        nearLocations: [],
        remoteOk: true,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      titleInclude: ["Engineer"],
      nearLocations: [],
      remoteOk: true,
      dataSources: [],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });
  });

  it("rejects an unknown data source id with a 400, not a silent drop", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-source@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: ["linkedin"],
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_data_sources");
  });

  it("rejects a mix of valid and invalid data source ids -- the whole request, not a partial save", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("mixed-source@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: ["greenhouse", "linkedin", "lever"],
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_data_sources");

    const getResponse = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    // Not even the valid entries (greenhouse, lever) were saved --
    // configured: false proves no row was ever created, not just that
    // these fields are empty.
    expect(getResponse.json()).toEqual({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      dataSources: [],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: false,
    });
  });

  it("rejects a non-array dataSources", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("non-array-source@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: "greenhouse",
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_data_sources");
  });

  it("rejects a non-array titleInclude instead of silently coercing it", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-titles@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: "Engineer",
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_title_include");
  });

  it("rejects a nearLocations entry that is not a string", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-locations@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: ["Seattle, WA", 42],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_near_locations");
  });

  it("rejects an empty-after-trim nearLocations entry", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("blank-location@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: ["   "],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_near_locations");
  });

  it("rejects a non-boolean remoteOk", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bad-remote@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: [],
        remoteOk: "yes",
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_remote_ok");
  });

  it("trims whitespace from title/location chip entries", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("whitespace@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: ["  Engineer  "],
        nearLocations: ["  Seattle, WA  "],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      titleInclude: ["Engineer"],
      nearLocations: ["Seattle, WA"],
      remoteOk: false,
      dataSources: [],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });
  });

  it("dedupes nearLocations entries that are byte-identical after trimming", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("dup-locations@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: ["Seattle", "Seattle", "  Seattle  "],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      titleInclude: [],
      nearLocations: ["Seattle"],
      remoteOk: false,
      dataSources: [],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });
  });

  it("dedupes repeated dataSources entries", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("dup-sources@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: ["lever", "lever"],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      dataSources: ["lever"],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });
  });

  // ------------------------------------------------------------------------
  // Round-4 adversarial review's worst finding: a malformed body silently
  // WIPING a user's real saved preferences instead of being rejected.
  // Every case below first saves real data, then sends the malformed
  // request, then re-reads via GET to prove the real data survived --
  // a 400 alone isn't enough to prove this; the row must be provably
  // untouched.
  // ------------------------------------------------------------------------
  describe("does not wipe existing preferences on a malformed body", () => {
    async function saveValidPreferences(token: string, app: ReturnType<typeof buildApp>) {
      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: VALID_PAYLOAD,
      });
      expect(response.statusCode).toBe(200);
    }

    it("rejects a literal JSON null body with 400, instead of treating it as all-fields-omitted", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("null-body@example.com");
      const token = await signInAs(user.id);
      await saveValidPreferences(token, app);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: "null",
        headers: { "content-type": "application/json" },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_body");

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(getResponse.json()).toEqual(VALID_PAYLOAD_RESPONSE);
    });

    it("rejects a JSON array body with 400", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("array-body@example.com");
      const token = await signInAs(user.id);
      await saveValidPreferences(token, app);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: [],
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_body");

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(getResponse.json()).toEqual(VALID_PAYLOAD_RESPONSE);
    });

    it("rejects a text/plain body with 400 instead of parsing it as all-fields-omitted", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("text-body@example.com");
      const token = await signInAs(user.id);
      await saveValidPreferences(token, app);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: "just some text",
        headers: { "content-type": "text/plain" },
      });

      expect(response.statusCode).toBe(400);

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(getResponse.json()).toEqual(VALID_PAYLOAD_RESPONSE);
    });

    it("rejects snake_case keys (wrong shape) with 400 instead of treating camelCase fields as omitted", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("snake-case-body@example.com");
      const token = await signInAs(user.id);
      await saveValidPreferences(token, app);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          title_include: ["Engineer"],
          near_locations: ["Austin, TX"],
          remote_ok: true,
          data_sources: ["lever"],
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_title_include");

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(getResponse.json()).toEqual(VALID_PAYLOAD_RESPONSE);
    });

    it("rejects a body missing a required field with 400 instead of defaulting it to empty", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("missing-field@example.com");
      const token = await signInAs(user.id);
      await saveValidPreferences(token, app);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["New Title"],
          nearLocations: ["New City"],
          remoteOk: true,
          expandNearbyCities: false,
          // dataSources omitted entirely.
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_data_sources");

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(getResponse.json()).toEqual(VALID_PAYLOAD_RESPONSE);
    });
  });

  // ------------------------------------------------------------------------
  // Round-4 review: no cap at all on entry length/count, and a null byte
  // reached Postgres directly and leaked its raw encoding error as a 500.
  // ------------------------------------------------------------------------
  describe("size and content limits", () => {
    it("rejects a single entry over the per-entry length cap with a clean 400, not a 500", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("huge-title@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["x".repeat(500_000)],
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_title_include");
    });

    it("rejects an array with too many entries with a clean 400, not a 500", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("huge-array@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: Array.from({ length: 50_000 }, (_, i) => `Title ${i}`),
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_title_include");
    });

    it("rejects a null byte in a title with a clean 400, instead of leaking a raw Postgres encoding error as a 500", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("null-byte@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["Engineer\u0000"],
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_title_include");
      expect(JSON.stringify(response.json())).not.toContain("invalid byte sequence");
    });

    it("accepts an entry right at the length cap and an array right at the count cap", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("at-the-cap@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: Array.from({ length: 50 }, (_, i) => `Title ${i}`),
          nearLocations: ["x".repeat(200)],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
        },
      });

      expect(response.statusCode).toBe(200);
      expect((response.json() as { titleInclude: string[] }).titleInclude).toHaveLength(50);
      expect((response.json() as { nearLocations: string[] }).nearLocations[0]).toHaveLength(200);
    });

    it("rejects exactly 200 astral-plane characters (400 UTF-16 code units, but exactly 200 code points) with a clean 400 -- the cap is UTF-16 units, not code points", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("astral-cap@example.com");
      const token = await signInAs(user.id);

      // U+1D400 (Mathematical Alphanumeric Symbols) is an astral-plane character:
      // 1 code point, but 2 UTF-16 code units (surrogate pair).
      // Exactly 200 of these = 200 code points, 400 UTF-16 code units.
      // With the CORRECT UTF-16 metric: 400 > 200 cap, should REJECT.
      // If (incorrectly) using code points: 200 == 200 cap, would ACCEPT.
      // This test proves the actual metric is UTF-16, not code points.
      const astralText = String.fromCodePoint(0x1d400).repeat(200);
      expect(astralText.length).toBe(400); // UTF-16 code units
      expect(Array.from(astralText).length).toBe(200); // Unicode code points

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: [astralText],
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_title_include");
    });
  });

  // ------------------------------------------------------------------------
  // Ticket d76418e (follow-up to 048f161, which found and fixed the same
  // gap in application-preferences/routes.ts's checkText): a lone UTF-16
  // surrogate (not well-formed Unicode, e.g. the string a JSON "\ud800"
  // escape produces, which JSON.parse accepts even though it isn't valid
  // text) used to either reach Postgres and come back as a raw 500, or get
  // silently stored as U+FFFD, depending on which column it hit. This
  // table's title_include/near_locations columns are plain text arrays, so
  // the risk here was silent U+FFFD corruption, not necessarily a 500 --
  // either way, parseStringList now rejects it with a clean 400 before
  // either can happen.
  // ------------------------------------------------------------------------
  describe("lone UTF-16 surrogates (malformed Unicode)", () => {
    it("rejects a lone surrogate in a titleInclude entry with a clean 400", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("surrogate-title@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["Nic\udc00ole Engineer"],
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_title_include");

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(getResponse.json()).toEqual({
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        dataSources: [],
        expandNearbyCities: false,
        nearbyCityWarnings: [],
        minAnnualSalaryUsd: null,
        configured: false,
      });
    });

    it("rejects a lone surrogate in a nearLocations entry with a clean 400", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("surrogate-location@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: [],
          nearLocations: ["Seattle \ud800"],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_near_locations");
    });

    it("a raw JSON body with a \\ud800 escape gets a clean 400, not a 500 and not a silent U+FFFD save", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("surrogate-wire@example.com");
      const token = await signInAs(user.id);

      // Written by hand, so the escape is exactly what a client would
      // send on the wire -- same approach 048f161's equivalent test uses.
      const body = JSON.stringify({
        titleInclude: ["Engineer"],
        nearLocations: [],
        remoteOk: false,
        dataSources: [],
      }).replace('"Engineer"', '"a\\ud800b"');
      expect(body).toContain("\\ud800");

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        headers: { "content-type": "application/json" },
        payload: body,
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_title_include");

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(getResponse.json()).toEqual({
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        dataSources: [],
        expandNearbyCities: false,
        nearbyCityWarnings: [],
        minAnnualSalaryUsd: null,
        configured: false,
      });
    });
  });

  it("response has exactly the known field set, now including minAnnualSalaryUsd -- ticket a452d00 reintroduces a minimum-salary field that ticket 6fd665c had deliberately left out", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("no-salary@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: ["Engineer"],
        nearLocations: [],
        remoteOk: true,
        expandNearbyCities: false,
        dataSources: ["greenhouse"],
        // minAnnualSalaryUsd intentionally omitted -- not required, see
        // parseMinAnnualSalaryUsd's comment.
      },
    });

    expect(Object.keys(response.json() as object).sort()).toEqual([
      "configured",
      "dataSources",
      "expandNearbyCities",
      "minAnnualSalaryUsd",
      "nearLocations",
      "nearbyCityWarnings",
      "remoteOk",
      "titleInclude",
    ]);
    expect(
      (response.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd,
    ).toBeNull();
  });

  it("never returns another user's preferences -- cross-user isolation", async () => {
    const app = buildApp({ logger: false });
    const userA = await createUser("alice-prefs@example.com");
    const userB = await createUser("bob-prefs@example.com");
    const tokenA = await signInAs(userA.id);
    const tokenB = await signInAs(userB.id);

    await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: tokenA },
      payload: {
        titleInclude: ["Alice Title"],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    const responseB = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
    });

    expect(responseB.json()).toEqual({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      dataSources: [],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: false,
    });
  });

  it("never overwrites another user's row -- user B's existing saved preferences survive user A's PUT", async () => {
    const app = buildApp({ logger: false });
    const userA = await createUser("alice-isolation@example.com");
    const userB = await createUser("bob-isolation@example.com");
    const tokenA = await signInAs(userA.id);
    const tokenB = await signInAs(userB.id);

    // B saves real preferences FIRST.
    await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
      payload: {
        titleInclude: ["Bob's Title"],
        nearLocations: ["Bob's City"],
        remoteOk: true,
        expandNearbyCities: false,
        dataSources: ["usajobs"],
      },
    });

    // A then saves their own, unrelated preferences.
    await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: tokenA },
      payload: {
        titleInclude: ["Alice's Title"],
        nearLocations: ["Alice's City"],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: ["greenhouse"],
      },
    });

    // B's own row must be exactly what B saved -- not touched by A's write,
    // not merged with it, not reset to defaults.
    const responseB = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: tokenB },
    });
    expect(responseB.json()).toEqual({
      titleInclude: ["Bob's Title"],
      nearLocations: ["Bob's City"],
      remoteOk: true,
      dataSources: ["usajobs"],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: true,
    });

    const rows = (await pool.query("SELECT COUNT(*) AS count FROM search_preferences")).rows;
    expect(Number(rows[0].count)).toBe(2);
  });

  // --------------------------------------------------------------------------
  // "include nearby cities" (ticket 9cdd004, epic d62da24): the opt-in
  // expandNearbyCities flag persists, and its unresolved-phrase warnings
  // (nearbyCityExpansionWarnings) ride along in the response without being
  // lost. See test/search-filter.test.ts for the flag actually changing
  // match behavior, and test/search-nearby-cities.test.ts for the matching
  // engine's own exhaustive unit tests.
  // --------------------------------------------------------------------------
  describe("expandNearbyCities", () => {
    it("persists true, and GET after reload reflects exactly what was saved", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("expand-on@example.com");
      const token = await signInAs(user.id);

      const saveResponse = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["Engineer"],
          nearLocations: ["Seattle"],
          remoteOk: false,
          expandNearbyCities: true,
          dataSources: [],
        },
      });
      expect(saveResponse.statusCode).toBe(200);
      expect((saveResponse.json() as { expandNearbyCities: boolean }).expandNearbyCities).toBe(
        true,
      );

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect((getResponse.json() as { expandNearbyCities: boolean }).expandNearbyCities).toBe(true);
    });

    it("rejects a request omitting expandNearbyCities with a clean 400 -- ticket eb99ac9 tightens this back to required now that apps/web always sends it", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("expand-omitted@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["Engineer"],
          nearLocations: [],
          remoteOk: false,
          dataSources: [],
          // expandNearbyCities intentionally omitted.
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_expand_nearby_cities");

      // Omitting a required field must never be read as "this is fine,
      // save it anyway, as if the row had never existed" -- same guarantee
      // parseBody's own comment documents for the other required fields.
      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect((getResponse.json() as { configured: boolean }).configured).toBe(false);
    });

    it("rejects a non-boolean expandNearbyCities with a clean 400", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("expand-bad-type@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: [],
          nearLocations: [],
          remoteOk: false,
          expandNearbyCities: "yes",
          dataSources: [],
        },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_expand_nearby_cities");
    });

    it("NEVER SILENT: a resolvable nearLocations entry surfaces no warning when the flag is on", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("expand-clean@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["Engineer"],
          nearLocations: ["Seattle"],
          remoteOk: false,
          expandNearbyCities: true,
          dataSources: [],
        },
      });

      expect((response.json() as { nearbyCityWarnings: string[] }).nearbyCityWarnings).toEqual([]);
    });

    it("NEVER SILENT: an unresolvable nearLocations entry surfaces a warning when the flag is on", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("expand-warns@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["Engineer"],
          nearLocations: ["Timbuktu"],
          remoteOk: false,
          expandNearbyCities: true,
          dataSources: [],
        },
      });

      const warnings = (response.json() as { nearbyCityWarnings: string[] }).nearbyCityWarnings;
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings.join(" ")).toContain("Timbuktu");

      // Still rides along on a later GET, not just the save response.
      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect((getResponse.json() as { nearbyCityWarnings: string[] }).nearbyCityWarnings).toEqual(
        warnings,
      );
    });

    it("NEVER SILENT, PARTIAL FAILURE (ticket 9cdd004 comment #1): a multi-city entry that resolves one city and leaves another ambiguous still surfaces a warning for the unresolved one", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("expand-partial@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["Engineer"],
          // "Seattle" resolves cleanly; "Boston" is ambiguous nationwide
          // (GA, IN, MA) with no state given -- the exact shape flagged in
          // 2a1594a's review as silently dropped before this fix.
          nearLocations: ["Seattle; Boston"],
          remoteOk: false,
          expandNearbyCities: true,
          dataSources: [],
        },
      });

      const warnings = (response.json() as { nearbyCityWarnings: string[] }).nearbyCityWarnings;
      expect(warnings.length).toBeGreaterThan(0);
      expect(warnings.join(" ").toLowerCase()).toContain("boston");
    });

    it("produces no warnings at all when the flag is false, even for an entry that would otherwise warn", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("expand-off-no-warn@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: {
          titleInclude: ["Engineer"],
          nearLocations: ["Timbuktu"],
          remoteOk: false,
          expandNearbyCities: false,
          dataSources: [],
        },
      });

      expect((response.json() as { nearbyCityWarnings: string[] }).nearbyCityWarnings).toEqual([]);
    });
  });

  // --------------------------------------------------------------------------
  // Minimum-salary threshold (ticket a452d00, epic 550f649's child 1):
  // storage + API only. No filtering logic (child 2) and no UI (child 3)
  // yet -- these tests cover exactly the round-trip save/load, null
  // handling, and invalid-input rejection the ticket's acceptance criteria
  // call for.
  // --------------------------------------------------------------------------
  describe("minAnnualSalaryUsd", () => {
    it("round-trips a saved non-negative integer: PUT persists it and a later GET returns the same value", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-roundtrip@example.com");
      const token = await signInAs(user.id);

      const saveResponse = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: 120_000 },
      });

      expect(saveResponse.statusCode).toBe(200);
      expect(
        (saveResponse.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd,
      ).toBe(120_000);

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect((getResponse.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd).toBe(
        120_000,
      );
    });

    it("accepts 0 (a real, meaningful boundary value, not treated as falsy/absent)", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-zero@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: 0 },
      });

      expect(response.statusCode).toBe(200);
      expect((response.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd).toBe(0);
    });

    it("defaults to null when the field is omitted entirely -- never required", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-omitted@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: VALID_PAYLOAD,
      });

      expect(response.statusCode).toBe(200);
      expect(
        (response.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd,
      ).toBeNull();
    });

    it("persists an explicit null, including clearing a previously-saved value back to null", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-clear@example.com");
      const token = await signInAs(user.id);

      await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: 90_000 },
      });

      const clearResponse = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: null },
      });

      expect(clearResponse.statusCode).toBe(200);
      expect(
        (clearResponse.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd,
      ).toBeNull();

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(
        (getResponse.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd,
      ).toBeNull();
    });

    it("rejects a negative number with a clean 400, and does not save it", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-negative@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: -1 },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_min_annual_salary_usd");

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect((getResponse.json() as { configured: boolean }).configured).toBe(false);
    });

    it("rejects a non-integer (fractional) number with a clean 400", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-fraction@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: 100_000.5 },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_min_annual_salary_usd");
    });

    it("rejects a non-numeric type (string) with a clean 400 instead of coercing it", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-string@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: "120000" },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_min_annual_salary_usd");
    });

    it("rejects a value over the upper bound with a clean 400, not a Postgres integer-overflow 500", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-too-big@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: Number.MAX_SAFE_INTEGER },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_min_annual_salary_usd");
    });

    // Ticket 5284798 scope addition: the suite above tested well past the
    // cap (Number.MAX_SAFE_INTEGER) but never the boundary itself. A
    // reviewer mutated the (client-side) check from `> MAX` to `>= MAX` and
    // the mutation survived -- nothing here would have caught an
    // off-by-one that started rejecting the cap value itself.
    it("accepts exactly MAX_ANNUAL_SALARY_USD -- the cap is inclusive", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-exactly-max@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: MAX_ANNUAL_SALARY_USD },
      });

      expect(response.statusCode).toBe(200);
      expect(
        (response.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd,
      ).toBe(MAX_ANNUAL_SALARY_USD);
    });

    it("rejects MAX_ANNUAL_SALARY_USD + 1 with a clean 400", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-max-plus-one@example.com");
      const token = await signInAs(user.id);

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: MAX_ANNUAL_SALARY_USD + 1 },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_min_annual_salary_usd");
    });

    it("does not wipe an existing saved minAnnualSalaryUsd when an unrelated field is rejected", async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("min-salary-survives@example.com");
      const token = await signInAs(user.id);

      await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, minAnnualSalaryUsd: 75_000 },
      });

      const response = await app.inject({
        method: "PUT",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
        payload: { ...VALID_PAYLOAD, remoteOk: "yes", minAnnualSalaryUsd: 999_999 },
      });

      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: string }).error).toBe("invalid_remote_ok");

      const getResponse = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect((getResponse.json() as { minAnnualSalaryUsd: number | null }).minAnnualSalaryUsd).toBe(
        75_000,
      );
    });
  });
});

/**
 * Uploads (directly through the query layer) and links a resume for a
 * user, optionally with an analysis result already stored, and an explicit
 * created_at so "most recent" is deterministic.
 */
async function linkedResume(
  userId: string,
  options: { createdAt: string; suggestedTitles?: string[] },
): Promise<string> {
  const correlationTokenHash = hashToken(generateToken());
  const resume = await createAnonymousResumeUpload({
    correlationTokenHash,
    fileName: "resume.pdf",
    contentType: "application/pdf",
    fileBytes: Buffer.from("%PDF-1.7"),
  });
  await linkResumeToUser(correlationTokenHash, userId);
  await pool.query("UPDATE resumes SET created_at = $2 WHERE id = $1", [
    resume.id,
    options.createdAt,
  ]);
  if (options.suggestedTitles !== undefined) {
    await saveResumeAnalysis(resume.id, {
      suggestedTitles: options.suggestedTitles,
      summary: "summary",
    });
  }
  return resume.id;
}

async function getSuggestedTitles(app: ReturnType<typeof buildApp>, token?: string) {
  return app.inject({
    method: "GET",
    url: "/preferences/suggested-titles",
    ...(token === undefined ? {} : { cookies: { [SESSION_COOKIE_NAME]: token } }),
  });
}

describe("GET /preferences/suggested-titles", () => {
  it("requires authentication: an unauthenticated request gets 401", async () => {
    const app = buildApp({ logger: false });
    const response = await getSuggestedTitles(app);
    expect(response.statusCode).toBe(401);
  });

  it("answers [] (not 403/404) for a user with no resume", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("noresume@example.com");
    const response = await getSuggestedTitles(app, await signInAs(user.id));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ suggestedTitles: [], pending: false });
  });

  it("answers [] with pending:false for an unanalyzed resume whose analysis is NOT running (failed, skipped, or lost to a restart)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("pending@example.com");
    await linkedResume(user.id, { createdAt: "2026-01-01T00:00:00Z" });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    expect(response.json()).toEqual({ suggestedTitles: [], pending: false });
  });

  it("answers the stored titles for an analyzed resume, in order", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("done@example.com");
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer", "Backend Engineer"],
    });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    expect(response.json()).toEqual({
      suggestedTitles: ["Software Engineer", "Backend Engineer"],
      pending: false,
    });
  });

  // ------------------------------------------------------------------
  // TWO RESUMES IN TWO DIFFERENT ANALYSIS STATES -- ticket fcd575c, epic
  // 2876bb5 decision 5. This block replaces a single test that asserted
  // the OPPOSITE ("uses the MOST RECENT resume, even when that one has no
  // suggestions and an older one does", expecting `[]`), because that
  // behaviour turned into a user-visible regression the moment POST
  // /resumes (ticket 0c56e1f) let resumes accumulate instead of one
  // sign-in linking exactly one upload: a first-time user whose first
  // resume HAD been analyzed, who then added a second one, watched their
  // existing chips DISAPPEAR -- not "no new chips", the ones already
  // there vanished, because the newest row was the only one consulted and
  // nothing had analyzed it yet.
  //
  // The fixture every test below needs is deliberately the awkward one:
  // two resumes for one user, in two DIFFERENT analysis states, which no
  // test needed before this ticket.
  // ------------------------------------------------------------------
  it("still answers the ANALYZED resume's titles when a NEWER resume has not been analyzed yet (ticket fcd575c -- adding a second resume used to BLANK the chips)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("two@example.com");
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Old Title"],
    });
    await linkedResume(user.id, { createdAt: "2026-02-01T00:00:00Z" });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    expect(response.json()).toEqual({ suggestedTitles: ["Old Title"], pending: false });
  });

  it("unions titles across every analyzed resume, oldest resume first, deduping exact repeats", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("union@example.com");
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer", "Backend Engineer"],
    });
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      // "Backend Engineer" repeats -- Nicole's own prediction for the
      // common case ("I bet most of them will be the same"), which must
      // change this answer not at all.
      suggestedTitles: ["Backend Engineer", "Platform Engineer"],
    });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    expect(response.json()).toEqual({
      // The genuinely NEW title is OFFERED, and APPENDED -- the two
      // titles already on the user's screen keep their place rather than
      // being replaced or reshuffled by the newer resume.
      suggestedTitles: ["Software Engineer", "Backend Engineer", "Platform Engineer"],
      pending: false,
    });
  });

  it("changes nothing at all when a second resume's titles fully repeat the first's (the predicted common case)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("same-again@example.com");
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer", "Backend Engineer"],
    });
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: ["Backend Engineer", "Software Engineer"],
    });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    expect(response.json()).toEqual({
      suggestedTitles: ["Software Engineer", "Backend Engineer"],
      pending: false,
    });
  });

  it("skips an unanalyzed resume sitting BETWEEN two analyzed ones without blanking or reordering either", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("middle@example.com");
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["First Title"],
    });
    await linkedResume(user.id, { createdAt: "2026-02-01T00:00:00Z" });
    await linkedResume(user.id, {
      createdAt: "2026-03-01T00:00:00Z",
      suggestedTitles: ["Third Title"],
    });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    expect(response.json()).toEqual({
      suggestedTitles: ["First Title", "Third Title"],
      pending: false,
    });
  });

  it("caps the union at twice MAX_SUGGESTED_TITLES, keeping the OLDEST resumes' titles", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("capped@example.com");
    // Three resumes with a full, entirely non-overlapping slate each --
    // 24 unique titles, which is both over the cap and (unlike the cap)
    // over PUT /preferences' own 50-entry titleInclude limit once a few
    // more resumes exist. See MAX_UNION_SUGGESTED_TITLES in
    // src/preferences/routes.ts for why an uncapped answer is one the
    // client cannot even save.
    const slate = (prefix: string) =>
      Array.from({ length: MAX_SUGGESTED_TITLES }, (_, i) => `${prefix} ${i + 1}`);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: slate("Oldest"),
    });
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: slate("Middle"),
    });
    await linkedResume(user.id, {
      createdAt: "2026-03-01T00:00:00Z",
      suggestedTitles: slate("Newest"),
    });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    const body = response.json() as { suggestedTitles: string[]; pending: boolean };
    expect(body.suggestedTitles).toHaveLength(MAX_SUGGESTED_TITLES * 2);
    expect(body.suggestedTitles).toEqual([...slate("Oldest"), ...slate("Middle")]);
    // Two full resumes' worth fit with nothing dropped, which is this
    // ticket's own scenario; the third resume's surplus is what the cap
    // drops, not the titles already on the user's screen.
    expect(body.suggestedTitles).not.toContain("Newest 1");
    expect(body.pending).toBe(false);
  });

  it("never returns another user's suggestions", async () => {
    const app = buildApp({ logger: false });
    const owner = await createUser("owner@example.com");
    const other = await createUser("other@example.com");
    await linkedResume(owner.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Owner Title"],
    });

    const response = await getSuggestedTitles(app, await signInAs(other.id));
    expect(response.json()).toEqual({ suggestedTitles: [], pending: false });
  });

  it("ignores an unlinked (still-anonymous) upload", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("anon@example.com");
    const resume = await createAnonymousResumeUpload({
      correlationTokenHash: hashToken(generateToken()),
      fileName: "resume.pdf",
      contentType: "application/pdf",
      fileBytes: Buffer.from("%PDF-1.7"),
    });
    await saveResumeAnalysis(resume.id, { suggestedTitles: ["Anon"], summary: "s" });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    expect(response.json()).toEqual({ suggestedTitles: [], pending: false });
  });

  it("treats a malformed stored value (not an array of strings) as no suggestions", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("weird@example.com");
    const resumeId = await linkedResume(user.id, { createdAt: "2026-01-01T00:00:00Z" });
    await pool.query(`UPDATE resumes SET suggested_titles = '{"a": 1}'::jsonb WHERE id = $1`, [
      resumeId,
    ]);

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    expect(response.json()).toEqual({ suggestedTitles: [], pending: false });
  });

  it("a malformed stored value on ONE resume contributes no titles, does not hide a sibling resume's, and is not reported as pending", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("weird-sibling@example.com");
    const malformedId = await linkedResume(user.id, { createdAt: "2026-01-01T00:00:00Z" });
    await pool.query(`UPDATE resumes SET suggested_titles = '{"a": 1}'::jsonb WHERE id = $1`, [
      malformedId,
    ]);
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: ["Real Title"],
    });

    const response = await getSuggestedTitles(app, await signInAs(user.id));
    // `pending: false` is the load-bearing half: SOMETHING was stored on
    // the malformed row, so nothing is coming for it -- it must not be
    // counted among the resumes still awaiting analysis.
    expect(response.json()).toEqual({ suggestedTitles: ["Real Title"], pending: false });
  });

  it("answers the union HONESTLY for a user who has already saved preferences -- the never-re-offer gate (ticket f1e686b) is the CLIENT's, not this route's", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("configured-and-asking@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Cleared Title"],
    });
    await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    // NOTE this user was never SERVED the title before clearing it, so
    // ticket 43b1ee8 records no dismissal here and this answer is
    // unchanged by it -- see "a title the user was SERVED and then
    // cleared is never offered again" in the dismissal block below for
    // the same flow with the client's suggestions fetch in it, which is
    // what really happens in the app.
    //
    // Deliberately NOT short-circuited to [] here. apps/web stops ASKING
    // once GET /preferences' `configured` is true (asserted in
    // apps/web/src/pages/PreferencesPage.test.tsx), which is where
    // f1e686b chose to enforce this; see this route's own doc comment for
    // why duplicating that decision here would just be a second place for
    // it to go stale. Pinned as a test so a future reader doesn't mistake
    // this answer for a leak and "fix" it twice.
    const response = await getSuggestedTitles(app, token);
    expect(response.json()).toEqual({ suggestedTitles: ["Cleared Title"], pending: false });
  });

  it("adding and analyzing a NEW resume never writes to search_preferences, so a cleared title stays cleared (ticket f1e686b)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("cleared-then-new-resume@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Dismissed Title"],
    });
    // The user clears every chip and saves -- "cleared stays cleared".
    await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: [],
        nearLocations: [],
        remoteOk: false,
        expandNearbyCities: false,
        dataSources: [],
      },
    });

    // A second resume arrives and its analysis produces the SAME title
    // they dismissed, plus a new one.
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: ["Dismissed Title", "Brand New Title"],
    });

    const preferences = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    const body = preferences.json() as { titleInclude: string[]; configured: boolean };
    // Neither title is anywhere near the user's saved preferences, and
    // `configured` stays true -- which is exactly what keeps the client
    // from ever asking for suggestions again.
    expect(body.titleInclude).toEqual([]);
    expect(body.configured).toBe(true);
  });

  it("does not change GET /preferences' response shape", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("shape@example.com");
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer"],
    });

    const response = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: await signInAs(user.id) },
    });
    expect(response.json()).toEqual({
      titleInclude: [],
      nearLocations: [],
      remoteOk: false,
      dataSources: [],
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
      configured: false,
    });
  });
});

// --------------------------------------------------------------------------
// DISMISSED TITLES -- ticket 43b1ee8, child 1 of design ticket df070c1.
//
// Nicole's rule, in her own words: "if they've deliberately deleted Project
// Manager, you're absolutely right that that shouldn't do it." A title she
// has ever REMOVED is never auto-offered again, whether it arrived as one of
// our suggestions or she typed it herself -- one rule, no provenance
// tracking.
//
// Every test here drives the two real HTTP routes in the order the app
// drives them, because the mechanism is a conversation between them: GET
// /preferences/suggested-titles records what it SERVED, and PUT
// /preferences reads that record to tell "she removed this" from "she never
// saw this". The two failures this block exists to catch are both silent
// and permanent, and they point in opposite directions:
//
//   - a title she deleted comes back (the bug this ticket closes), and
//   - a title she was NEVER SHOWN is marked dismissed and suppressed
//     forever (the bug a cheaper implementation would introduce).
//
// NONE OF THIS IS VISIBLE IN THE RUNNING APP YET, deliberately: ticket
// f1e686b's client-side gate still stops apps/web from fetching
// suggestions at all once a preferences row exists, and it stays until
// df070c1's child 2 replaces it. These tests are the storage half.
// --------------------------------------------------------------------------

/** Saves preferences with just a titleInclude; everything else stays valid and empty. */
async function putTitles(
  app: ReturnType<typeof buildApp>,
  token: string,
  titleInclude: string[],
): Promise<void> {
  const response = await app.inject({
    method: "PUT",
    url: "/preferences",
    cookies: { [SESSION_COOKIE_NAME]: token },
    payload: {
      titleInclude,
      nearLocations: [],
      remoteOk: false,
      expandNearbyCities: false,
      dataSources: [],
    },
  });
  expect(response.statusCode).toBe(200);
}

/** What GET /preferences/suggested-titles answers, titles only. */
async function offeredTitles(app: ReturnType<typeof buildApp>, token: string): Promise<string[]> {
  const response = await getSuggestedTitles(app, token);
  expect(response.statusCode).toBe(200);
  return (response.json() as { suggestedTitles: string[] }).suggestedTitles;
}

/** The user's saved titleInclude, straight from GET /preferences. */
async function savedTitles(app: ReturnType<typeof buildApp>, token: string): Promise<string[]> {
  const response = await app.inject({
    method: "GET",
    url: "/preferences",
    cookies: { [SESSION_COOKIE_NAME]: token },
  });
  return (response.json() as { titleInclude: string[] }).titleInclude;
}

describe("dismissed titles (ticket 43b1ee8)", () => {
  it("records a title removed on the user's FIRST save, where there is no previous row to diff against", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("first-save@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer", "Project Manager"],
    });

    // The client fetches suggestions and auto-fills them into the chip
    // field. This request is what records that she was shown both.
    expect(await offeredTitles(app, token)).toEqual(["Software Engineer", "Project Manager"]);

    // She deletes one chip and saves -- her first save ever. The server
    // sees a titleInclude that simply never contained "Project Manager".
    await putTitles(app, token, ["Software Engineer"]);

    // "Project Manager" is dismissed; "Software Engineer" is not
    // dismissed but is now subtracted too, because she already has it
    // (ticket edda5df) -- nothing left to offer from this resume.
    expect(await offeredTitles(app, token)).toEqual([]);
  });

  it("never re-offers a dismissed title, not even when a NEWLY ANALYZED resume suggests it again", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("new-resume-repeats@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer", "Project Manager"],
    });
    await offeredTitles(app, token);
    await putTitles(app, token, ["Software Engineer"]);

    // A second resume is uploaded and analyzed. It suggests the title she
    // deleted (Nicole's predicted common case -- "I bet most of them will
    // be the same") plus one genuinely new one.
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: ["Project Manager", "Data Analyst"],
    });

    // The new one is offered. The deleted one is not, and this is the
    // assertion df070c1's whole design depends on: child 2 drops whatever
    // this route answers straight into her chip field. "Software
    // Engineer" is also absent, but for a different reason than
    // "Project Manager" -- it is not dismissed, she still has it
    // (ticket edda5df subtracts kept titles too).
    expect(await offeredTitles(app, token)).toEqual(["Data Analyst"]);
  });

  it("still offers a title she NEVER SAW -- analysis finished after her save -- while dismissing the one she did remove", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("analyzed-after-save@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer"],
    });

    // Shown "Software Engineer", she replaces it with her own title.
    expect(await offeredTitles(app, token)).toEqual(["Software Engineer"]);
    await putTitles(app, token, ["Nurse Practitioner"]);

    // Only NOW does a second resume's analysis land, suggesting a title
    // that was not in existence when she saved.
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: ["Software Engineer", "Registered Nurse"],
    });

    // Both halves in one answer: "Software Engineer" was presented and
    // removed, so it stays gone; "Registered Nurse" was never presented,
    // so it is still offered. An implementation that reconstructed
    // dismissals at save time from the union of resumes.suggested_titles
    // would suppress "Registered Nurse" here -- permanently, invisibly,
    // and for a decision she never made.
    expect(await offeredTitles(app, token)).toEqual(["Registered Nurse"]);
  });

  it("dismisses a title she typed HERSELF and later removed, with no suggestion ever involved", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("typed-then-removed@example.com");
    const token = await signInAs(user.id);

    // No resume, no suggestions fetch: she types two titles and saves.
    await putTitles(app, token, ["Hand Typed", "Keeper"]);
    // Then removes one. The previously-saved row is what records this
    // dismissal -- the same two statements, no suggestions needed.
    await putTitles(app, token, ["Keeper"]);

    // A resume arrives later and suggests the title she deleted.
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: ["Hand Typed", "Fresh Idea"],
    });

    // One rule, no provenance: "ever removed" covers a title she typed,
    // not only one we suggested. Keeping the two cases apart would need a
    // provenance column and would produce the surprising case where a
    // title she typed and deleted comes back (df070c1).
    expect(await offeredTitles(app, token)).toEqual(["Fresh Idea"]);
  });

  it("a title the user was SERVED and then cleared is never offered again (f1e686b's rule, now recorded per title)", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("served-then-cleared@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Cleared Title"],
    });

    expect(await offeredTitles(app, token)).toEqual(["Cleared Title"]);
    // Clears every chip and saves. `title <> ALL('{}')` is true for every
    // row, so an empty save dismisses everything she has seen.
    await putTitles(app, token, []);

    expect(await offeredTitles(app, token)).toEqual([]);
    expect(await savedTitles(app, token)).toEqual([]);
  });

  it("lets her change her mind: re-adding a dismissed title by typing it works, survives the next save, and can be dismissed again", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("changed-her-mind@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Project Manager"],
    });
    await offeredTitles(app, token);
    await putTitles(app, token, []);
    expect(await offeredTitles(app, token)).toEqual([]);

    // She types it back in and saves. Her saved row is hers -- a
    // dismissal never edits it.
    await putTitles(app, token, ["Project Manager"]);
    expect(await savedTitles(app, token)).toEqual(["Project Manager"]);
    // The record no longer calls it dismissed, because this table must
    // never contradict her saved row -- un-dismissing is the unsurprising
    // answer rather than leaving a title that is simultaneously saved and
    // dismissed. But the suggestions route now offers [] anyway: she
    // already has "Project Manager" (it is in her saved title_include),
    // so edda5df's kept-title subtraction removes it regardless of its
    // (now un-set) dismissed state -- there is nothing left in the union
    // to confirm the un-dismissal with directly, so the DB assertion
    // below is what actually proves it.
    expect(await offeredTitles(app, token)).toEqual([]);
    const notDismissed = await pool.query<{ dismissed: boolean }>(
      "SELECT dismissed_at IS NOT NULL AS dismissed FROM seen_job_titles WHERE user_id = $1",
      [user.id],
    );
    expect(notDismissed.rows).toEqual([{ dismissed: false }]);

    // THE CASE THAT MUST NOT SURPRISE HER: saving again (she edits an
    // unrelated field) does not make the title she just re-added vanish
    // from her SAVED titles, and does not re-dismiss it.
    await putTitles(app, token, ["Project Manager"]);
    expect(await savedTitles(app, token)).toEqual(["Project Manager"]);
    expect(await offeredTitles(app, token)).toEqual([]);
    const stillNotDismissed = await pool.query<{ dismissed: boolean }>(
      "SELECT dismissed_at IS NOT NULL AS dismissed FROM seen_job_titles WHERE user_id = $1",
      [user.id],
    );
    expect(stillNotDismissed.rows).toEqual([{ dismissed: false }]);

    // Removing it again dismisses it again -- her latest decision wins.
    await putTitles(app, token, []);
    expect(await offeredTitles(app, token)).toEqual([]);
    const dismissedAgain = await pool.query<{ dismissed: boolean }>(
      "SELECT dismissed_at IS NOT NULL AS dismissed FROM seen_job_titles WHERE user_id = $1",
      [user.id],
    );
    expect(dismissedAgain.rows).toEqual([{ dismissed: true }]);
  });

  it("applies the 16-title cap AFTER subtracting BOTH dismissals and kept titles, so neither consumes a slot that could go to something new", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("cap-after-subtraction@example.com");
    const token = await signInAs(user.id);
    const slate = (prefix: string) =>
      Array.from({ length: MAX_SUGGESTED_TITLES }, (_, i) => `${prefix} ${i + 1}`);
    for (const [index, prefix] of ["Oldest", "Middle", "Newest"].entries()) {
      await linkedResume(user.id, {
        createdAt: `2026-0${index + 1}-01T00:00:00Z`,
        suggestedTitles: slate(prefix),
      });
    }

    // 24 titles in the union, 16 served (ticket fcd575c's cap, unchanged).
    const served = await offeredTitles(app, token);
    expect(served).toEqual([...slate("Oldest"), ...slate("Middle")]);

    // She keeps 15 of the 16 and saves, removing exactly one -- so one
    // title is DISMISSED ("Oldest 1") and the other fifteen are KEPT
    // (ticket edda5df: saved in title_include, not dismissed).
    await putTitles(
      app,
      token,
      served.filter((title) => title !== "Oldest 1"),
    );

    // Every one of the 16 she was served a moment ago is gone from this
    // answer now -- one because it is dismissed, fifteen because she
    // already has them -- and the THIRD resume's full slate, previously
    // invisible behind the cap, is what fills the answer instead.
    // Capping BEFORE subtracting would take the union's first 16 (all of
    // which are now either dismissed or kept), subtract from THAT, and
    // answer with nothing -- "Newest" would stay invisible forever even
    // though it is exactly the kind of genuinely new title this ticket
    // exists to surface.
    const after = await offeredTitles(app, token);
    expect(after).toEqual(slate("Newest"));
    for (const title of [...slate("Oldest"), ...slate("Middle")]) {
      expect(after).not.toContain(title);
    }
  });

  it("keeps dismissals per user: one user's deletion never suppresses another's suggestion", async () => {
    const app = buildApp({ logger: false });
    const owner = await createUser("dismisser@example.com");
    const ownerToken = await signInAs(owner.id);
    const other = await createUser("unaffected@example.com");
    const otherToken = await signInAs(other.id);
    for (const user of [owner, other]) {
      await linkedResume(user.id, {
        createdAt: "2026-01-01T00:00:00Z",
        suggestedTitles: ["Shared Title"],
      });
    }

    await offeredTitles(app, ownerToken);
    await putTitles(app, ownerToken, []);

    expect(await offeredTitles(app, ownerToken)).toEqual([]);
    expect(await offeredTitles(app, otherToken)).toEqual(["Shared Title"]);
  });

  it("records exactly what it served, once, and leaves dismissed_at matching the saved titles", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("stored-state@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Keeper", "Removed"],
    });

    await offeredTitles(app, token);
    const firstSeen = await pool.query<{ title: string; first_seen_at: Date }>(
      "SELECT title, first_seen_at FROM seen_job_titles WHERE user_id = $1 ORDER BY title",
      [user.id],
    );
    expect(firstSeen.rows.map((row) => row.title)).toEqual(["Keeper", "Removed"]);

    // Serving the same titles again (the client polls this route while an
    // analysis is running) neither duplicates a row nor moves
    // first_seen_at: the insert is ON CONFLICT DO NOTHING.
    await offeredTitles(app, token);
    const reSeen = await pool.query<{ title: string; first_seen_at: Date }>(
      "SELECT title, first_seen_at FROM seen_job_titles WHERE user_id = $1 ORDER BY title",
      [user.id],
    );
    expect(reSeen.rows).toEqual(firstSeen.rows);

    await putTitles(app, token, ["Keeper", "Typed By Hand"]);

    // The invariant every save maintains: dismissed_at IS NULL for
    // exactly the titles in the saved row, and non-NULL for every other
    // title this user has seen.
    const after = await pool.query<{ title: string; dismissed: boolean }>(
      `SELECT title, dismissed_at IS NOT NULL AS dismissed
         FROM seen_job_titles WHERE user_id = $1 ORDER BY title`,
      [user.id],
    );
    expect(after.rows).toEqual([
      { title: "Keeper", dismissed: false },
      { title: "Removed", dismissed: true },
      { title: "Typed By Hand", dismissed: false },
    ]);
  });

  it("a rejected save records nothing, because it stores nothing", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("rejected-save@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer", "Project Manager"],
    });
    await offeredTitles(app, token);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: {
        titleInclude: ["Software Engineer"],
        nearLocations: [],
        remoteOk: "yes", // invalid
        expandNearbyCities: false,
        dataSources: [],
      },
    });
    expect(response.statusCode).toBe(400);

    // Nothing was saved, so nothing was removed, so nothing is dismissed.
    expect(await offeredTitles(app, token)).toEqual(["Software Engineer", "Project Manager"]);
  });

  it("does not 500, or record, on a stored title PUT /preferences would never accept", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("unstorable-title@example.com");
    const token = await signInAs(user.id);
    const resumeId = await linkedResume(user.id, { createdAt: "2026-01-01T00:00:00Z" });
    // Only reachable for a resumes row written outside saveResumeAnalysis
    // (sanitizeTitles caps every title it stores at MAX_ENTRY_LENGTH) --
    // the same malformed-stored-value class findResumeTitleSuggestionsForUser
    // already handles. A title this long would exceed Postgres's maximum
    // btree index-entry size in seen_job_titles' primary key.
    const huge = "x".repeat(5_000);
    await pool.query(
      "UPDATE resumes SET suggested_titles = $2::jsonb, parsed_summary = 's' WHERE id = $1",
      [resumeId, JSON.stringify([huge, "Normal Title"])],
    );

    // Served, as before this ticket -- the union is unchanged.
    expect(await offeredTitles(app, token)).toEqual([huge, "Normal Title"]);
    const recorded = await pool.query<{ title: string }>(
      "SELECT title FROM seen_job_titles WHERE user_id = $1",
      [user.id],
    );
    expect(recorded.rows.map((row) => row.title)).toEqual(["Normal Title"]);

    // The documented residual: removing the unrecordable one is not
    // remembered (it is offered again), while the normal one beside it is
    // dismissed exactly as any other title would be.
    await putTitles(app, token, []);
    expect(await offeredTitles(app, token)).toEqual([huge]);
  });
});

// --------------------------------------------------------------------------
// KEPT TITLES DO NOT CONSUME THE SUGGESTION CAP -- ticket edda5df.
//
// The bug, measured: GET /preferences/suggested-titles capped the union at
// MAX_UNION_SUGGESTED_TITLES (16) WITHOUT subtracting titles the user
// already has saved (search_preferences.title_include). They are not
// dismissed -- keeping a suggestion writes no row -- so they stayed in the
// union and went on occupying a cap slot forever. A user who kept all 16
// served titles had every slot taken by titles she already had, so a later
// resume's genuinely new 17th title could never be offered.
//
// NICOLE'S DECISION (2026-12-16): do not count kept titles against the
// cap. Serve up to 16 titles she does NOT already have, so a new resume
// can always surface something new. The subtraction matches by
// jobTitleKey, the same normalised key dismissals already use, and runs
// BEFORE the cap -- exactly the shape the dismissal subtraction above
// already has, extended rather than replaced.
//
// "Already has" means her SAVED title_include, not an unsaved client-side
// draft -- this route has no way to see a draft, and this ticket does not
// add one. See src/preferences/routes.ts's route-level comment for the
// consequence that leaves.
// --------------------------------------------------------------------------

describe("kept titles do not consume the suggestion cap (ticket edda5df)", () => {
  it("still offers a genuinely new title from a later resume to a user who kept all 16 titles she was served -- this is the bug", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("keeps-all-16@example.com");
    const token = await signInAs(user.id);
    const slate = (prefix: string) =>
      Array.from({ length: MAX_SUGGESTED_TITLES }, (_, i) => `${prefix} ${i + 1}`);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: slate("First"),
    });
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: slate("Second"),
    });

    // 16 titles served -- exactly the cap -- and she keeps every one of
    // them. Before this ticket, these 16 kept titles would go on
    // occupying every slot forever.
    const served = await offeredTitles(app, token);
    expect(served).toHaveLength(MAX_SUGGESTED_TITLES * 2);
    await putTitles(app, token, served);
    expect(await savedTitles(app, token)).toEqual(served);

    // A third, later resume is analyzed with a genuinely new title.
    await linkedResume(user.id, {
      createdAt: "2026-03-01T00:00:00Z",
      suggestedTitles: ["Brand New Role"],
    });

    // THE BUG this ticket closes: this used to answer [] no matter what
    // a later resume suggested, because the 16 kept titles were still in
    // the union and still consumed the whole cap. Note the fix is
    // PRE-EMPTIVE -- b5ab1b8's client (already merged) only merges-and-
    // highlights for a not-yet-`configured` user, who has no saved titles,
    // so this could not bite today. It bites once df070c1's child 2 serves
    // suggestions to a configured user, for whom an empty answer makes the
    // highlight unable to fire at all -- indistinguishable from "this
    // resume had nothing new to offer".
    expect(await offeredTitles(app, token)).toEqual(["Brand New Role"]);
  });

  it('subtracts a kept title by NORMALISED KEY, not exact text -- a saved "Software Engineer" suppresses an offered "software engineer"', async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("kept-key-match@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer"],
    });
    await putTitles(app, token, ["Software Engineer"]);

    // A later resume suggests a different SPELLING of the exact title she
    // already has -- the real pipeline's own failure mode, since
    // mergeTitleSuggestions (src/resumes/analysis.ts) dedupes
    // case-insensitively only WITHIN one resume -- plus a title she
    // genuinely does not have.
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: ["software engineer", "Data Analyst"],
    });

    // Exact-text matching would offer "software engineer" back to her --
    // it is not byte-identical to her saved "Software Engineer" -- which
    // is exactly the half-fix Nicole's decision comment warns against.
    expect(await offeredTitles(app, token)).toEqual(["Data Analyst"]);
  });

  it("an unsaved draft is invisible to this route: a title only removed from the client's chip field, never saved, is still offered again", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("unsaved-draft@example.com");
    const token = await signInAs(user.id);
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer"],
    });
    await putTitles(app, token, ["Software Engineer"]);

    // She removes the chip in her browser but never saves -- the server
    // never hears about it, by design (see the route's comment for why
    // this ticket does not add a way for the client to report a draft).
    // Her last SAVE still has "Software Engineer", so it is still
    // subtracted: the stale server-side view is the stated consequence,
    // and it self-corrects the moment she actually saves.
    expect(await offeredTitles(app, token)).toEqual([]);
  });
});

// --------------------------------------------------------------------------
// ONE DISMISSAL, EVERY SPELLING -- the fable review's one must-fix on
// ticket 43b1ee8.
//
// The first version of this feature keyed seen_job_titles on the exact
// title text. The reviewer dismissed one form, had a SECOND RESUME suggest
// another, and every variant below came back -- with the dismissed row
// still sitting there beside a fresh, non-dismissed row for the new
// spelling. seen_job_titles is now keyed on jobTitleKey(title)
// (src/validation/jobTitleKey.ts) and the subtraction in GET
// /preferences/suggested-titles matches by that key.
//
// The first row is the one that matters most, and it is NOT hypothetical:
// mergeTitleSuggestions (src/resumes/analysis.ts) dedupes
// case-insensitively only WITHIN one resume, so one resume storing
// "Software Engineer" and another storing "software engineer" is an
// ordinary outcome of the real pipeline, and fcd575c's union -- exact and
// case-sensitive by design, untouched by this ticket -- keeps both.
//
// The DISMISSED form in each pair is deliberately the clean one: a title
// the suggestions endpoint would serve AND record (see isRecordableTitle).
// The LATER form is the odd spelling, because that is the direction the
// bug ran -- a resume analyzed later re-offering what she already deleted.
// --------------------------------------------------------------------------

const SPELLING_VARIANTS: Array<[name: string, dismissed: string, later: string]> = [
  ["case", "Software Engineer", "software engineer"],
  ["trailing period", "Software Engineer", "Software Engineer."],
  ["curly apostrophe", "Developer's Advocate", "Developer’s Advocate"],
  ["accent", "Cafe Manager", "Café Manager"],
  ["NFD encoding of the same visible string", "Caf\u00e9 Manager", "Cafe\u0301 Manager"],
  ["internal double space", "Software Engineer", "Software  Engineer"],
  ["internal no-break space", "Software Engineer", "Software\u00a0Engineer"],
  ["leading and trailing whitespace", "Software Engineer", "  Software Engineer  "],
];

describe("a dismissed title stays dismissed however it is spelled (ticket 43b1ee8)", () => {
  it.each(SPELLING_VARIANTS)(
    "a LATER resume suggesting the %s variant does not resurrect it",
    async (_name, dismissed, later) => {
      const app = buildApp({ logger: false });
      // beforeEach truncates, so one email per case is enough.
      const user = await createUser("variant-suggested@example.com");
      const token = await signInAs(user.id);
      await linkedResume(user.id, {
        createdAt: "2026-01-01T00:00:00Z",
        suggestedTitles: [dismissed],
      });

      // Shown it, she deletes it.
      expect(await offeredTitles(app, token)).toEqual([dismissed]);
      await putTitles(app, token, []);
      expect(await offeredTitles(app, token)).toEqual([]);

      // A second resume's analysis suggests the same job, spelled
      // differently. Exact-text matching offered it again; keying on
      // jobTitleKey does not.
      await linkedResume(user.id, {
        createdAt: "2026-02-01T00:00:00Z",
        suggestedTitles: [later, "Genuinely New"],
      });

      expect(await offeredTitles(app, token)).toEqual(["Genuinely New"]);
    },
  );

  it.each(SPELLING_VARIANTS)(
    "the %s variant is suppressed even when the dismissed form was TYPED, never suggested",
    async (_name, dismissed, later) => {
      const app = buildApp({ logger: false });
      const user = await createUser("variant-typed@example.com");
      const token = await signInAs(user.id);

      // No resume, no suggestion: she types it, then removes it. One rule,
      // no provenance -- the key is recorded either way.
      await putTitles(app, token, [dismissed]);
      await putTitles(app, token, []);

      await linkedResume(user.id, {
        createdAt: "2026-02-01T00:00:00Z",
        suggestedTitles: [later, "Genuinely New"],
      });

      expect(await offeredTitles(app, token)).toEqual(["Genuinely New"]);
    },
  );

  it("keeps ONE row for two spellings of one title, with the first spelling she saw kept for display", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("one-row-two-spellings@example.com");
    const token = await signInAs(user.id);
    // Two resumes, two spellings -- exactly what the real pipeline
    // produces, since each resume only dedupes within itself.
    await linkedResume(user.id, {
      createdAt: "2026-01-01T00:00:00Z",
      suggestedTitles: ["Software Engineer"],
    });
    await linkedResume(user.id, {
      createdAt: "2026-02-01T00:00:00Z",
      suggestedTitles: ["software engineer"],
    });

    // fcd575c's union still offers both, unchanged by this ticket.
    expect(await offeredTitles(app, token)).toEqual(["Software Engineer", "software engineer"]);

    const rows = await pool.query<{ title_key: string; title: string }>(
      "SELECT title_key, title FROM seen_job_titles WHERE user_id = $1",
      [user.id],
    );
    expect(rows.rows).toEqual([{ title_key: "software engineer", title: "Software Engineer" }]);

    // And one deletion covers both, rather than leaving a dismissed row
    // next to a live one for the other spelling -- the exact state the
    // review found.
    await putTitles(app, token, []);
    expect(await offeredTitles(app, token)).toEqual([]);
  });

  it("does not fail when ONE save contains two spellings of the same title", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("two-spellings-one-save@example.com");
    const token = await signInAs(user.id);

    // parseStringList dedupes titleInclude EXACTLY, so both of these
    // really do reach the write path, with one key between them. Without
    // deduping by key, statement 1's ON CONFLICT ... DO UPDATE names the
    // same row twice and Postgres raises "cannot affect row a second
    // time" -- a 500 on an ordinary save.
    await putTitles(app, token, ["Software Engineer", "software engineer"]);
    expect(await savedTitles(app, token)).toEqual(["Software Engineer", "software engineer"]);

    const rows = await pool.query<{ title: string; dismissed: boolean }>(
      `SELECT title, dismissed_at IS NOT NULL AS dismissed
         FROM seen_job_titles WHERE user_id = $1`,
      [user.id],
    );
    expect(rows.rows).toEqual([{ title: "Software Engineer", dismissed: false }]);

    // Removing ONE of the two spellings leaves the other saved, so the
    // shared key is still hers and nothing is dismissed.
    await putTitles(app, token, ["software engineer"]);
    expect(await offeredTitles(app, token)).toEqual([]);
    const after = await pool.query<{ dismissed: boolean }>(
      "SELECT dismissed_at IS NOT NULL AS dismissed FROM seen_job_titles WHERE user_id = $1",
      [user.id],
    );
    expect(after.rows).toEqual([{ dismissed: false }]);
  });
});
