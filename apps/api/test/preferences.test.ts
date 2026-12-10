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
  await truncateTestTables(pool, ["users", "search_preferences", "sessions", "resumes"]);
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
