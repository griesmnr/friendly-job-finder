import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createSession, createUser } from "../src/db/queries.js";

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
  await pool.query("TRUNCATE users, search_preferences, sessions RESTART IDENTITY CASCADE");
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
        dataSources: ["greenhouse", "lever", "ashby"],
      },
    });

    expect(saveResponse.statusCode).toBe(200);
    expect(saveResponse.json()).toEqual({
      titleInclude: ["Staff Engineer", "Senior Backend Engineer"],
      nearLocations: ["Seattle, WA", "Remote"],
      remoteOk: true,
      dataSources: ["greenhouse", "lever", "ashby"],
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
        dataSources: ["usajobs"],
      },
    });

    expect(secondSave.statusCode).toBe(200);
    expect(secondSave.json()).toEqual({
      titleInclude: ["Product Manager"],
      nearLocations: ["Austin, TX"],
      remoteOk: true,
      dataSources: ["usajobs"],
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
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      titleInclude: ["Engineer"],
      nearLocations: [],
      remoteOk: true,
      dataSources: [],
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
        dataSources: ["linkedin"],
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
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: string }).error).toBe("invalid_title_include");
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
        dataSources: [],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      titleInclude: ["Engineer"],
      nearLocations: ["Seattle, WA"],
      remoteOk: false,
      dataSources: [],
    });
  });

  it("never leaks a min_salary field anywhere in the response -- that field was removed from this ticket's scope", async () => {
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
        dataSources: ["greenhouse"],
      },
    });

    expect(Object.keys(response.json() as object).sort()).toEqual([
      "dataSources",
      "nearLocations",
      "remoteOk",
      "titleInclude",
    ]);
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
    });
  });
});
