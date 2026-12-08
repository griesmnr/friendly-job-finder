import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { SESSION_COOKIE_NAME } from "../src/auth/config.js";
import { generateToken, hashToken } from "../src/auth/tokens.js";
import { closePool, getPool } from "../src/db/client.js";
import { createSession, createUser } from "../src/db/queries.js";
import { truncateTestTables } from "./helpers/test-db-guard.js";

// --------------------------------------------------------------------------
// Ticket d76418e: raw invalid UTF-8 BYTES on the wire (an actual malformed
// byte sequence in the request body, not a JSON `\u`-escaped lone surrogate
// -- see preferences.test.ts and application-preferences.test.ts for that,
// separate, case) used to be silently decoded to U+FFFD by Fastify's default
// `application/json` content-type parser, before any route code -- or even
// JSON.parse -- ever ran. src/app.ts now registers a custom content-type
// parser (`fatal: true` on a TextDecoder) that rejects this with a clean
// 400 instead, then delegates to Fastify's own default JSON parser.
//
// Most tests here never reach the database: a body the content-type parser
// rejects is rejected before Fastify even runs a route's preHandler, so
// those requests never reach auth. That is also the proof that each check
// lives at the parser layer, not in a route: an UNAUTHENTICATED request
// with a bad body gets 400, not 401, because body parsing happens first.
// The round-trip tests at the bottom do need a real, migrated Postgres
// (same requirements as test/preferences.test.ts).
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
      `json-body-parser.test.ts needs a real, migrated Postgres. Checked ${host}:${port}/${db} and got: ${(err as Error).message}. Fix: run "pnpm --filter @friendly-job-finder/api migrate:up" against it -- see test/db.test.ts's header.`,
    );
  }
});

beforeEach(async () => {
  await truncateTestTables(pool, ["users", "search_preferences", "sessions", "resumes"]);
});

afterAll(async () => {
  await closePool();
});

/** Same shortcut test/preferences.test.ts uses: a session straight through the query layer. */
async function signInAs(userId: string): Promise<string> {
  const token = generateToken();
  await createSession({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

/** 0xC0 0x80 is an invalid (overlong) UTF-8 encoding -- not a valid byte sequence at all. */
function malformedUtf8Payload(fieldName: string): Buffer {
  return Buffer.concat([
    Buffer.from(`{"${fieldName}":["a`),
    Buffer.from([0xc0, 0x80]),
    Buffer.from('b"]}'),
  ]);
}

describe("malformed UTF-8 bytes on the wire are rejected before any route runs", () => {
  it("PUT /preferences with invalid UTF-8 bytes gets 400, not 401 -- proves the parser runs before auth", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      payload: malformedUtf8Payload("titleInclude"),
      // Deliberately no session cookie: a 400 here instead of the usual
      // 401 for an unauthenticated request proves this is rejected at the
      // body-parser layer, before requireSession's preHandler ever runs.
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "invalid_utf8_body" });
  });

  it("PUT /application-preferences with invalid UTF-8 bytes also gets 400 -- the fix is app-wide, not preferences-specific", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/application-preferences",
      headers: { "content-type": "application/json" },
      payload: malformedUtf8Payload("aiToolsUsed"),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "invalid_utf8_body" });
  });

  it("is still rejected when the content-type carries a charset parameter", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json; charset=utf-8" },
      payload: malformedUtf8Payload("titleInclude"),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "invalid_utf8_body" });
  });

  it("still answers Fastify's normal empty-body and invalid-JSON-syntax errors unchanged", async () => {
    const app = buildApp({ logger: false });

    const emptyBody = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      payload: "",
    });
    expect(emptyBody.statusCode).toBe(400);
    expect(emptyBody.json()).toMatchObject({ code: "FST_ERR_CTP_EMPTY_JSON_BODY" });

    const badSyntax = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      payload: "{not valid json",
    });
    expect(badSyntax.statusCode).toBe(400);
    expect(badSyntax.json()).toMatchObject({ code: "FST_ERR_CTP_INVALID_JSON_BODY" });
  });
});

// --------------------------------------------------------------------------
// Ticket 83f9a49: byte order marks. The custom parser decodes with
// `ignoreBOM: true` so a leading BOM reaches Fastify's default parser
// unchanged, and secure-json-parse strips exactly one, as it does on main.
// Codes below were measured against a bare Fastify instance running the
// default application/json parser (the same parser main used before the
// custom one existed): a double BOM and a BOM-only body are both
// FST_ERR_CTP_INVALID_JSON_BODY, and only an empty body is
// FST_ERR_CTP_EMPTY_JSON_BODY.
// --------------------------------------------------------------------------

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

describe("byte order marks match Fastify's default JSON parser", () => {
  it("a double-BOM body gets 400 FST_ERR_CTP_INVALID_JSON_BODY, as Fastify's default parser does", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      payload: Buffer.concat([BOM, BOM, Buffer.from('{"titleInclude":[]}')]),
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "FST_ERR_CTP_INVALID_JSON_BODY" });
  });

  it("a BOM-only body gets 400 FST_ERR_CTP_INVALID_JSON_BODY, as Fastify's default parser does", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      payload: BOM,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: "FST_ERR_CTP_INVALID_JSON_BODY" });
  });

  it("a single BOM before a well-formed body gets past the parser (401 from auth, not 400) -- control case", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      payload: Buffer.concat([
        BOM,
        Buffer.from('{"titleInclude":[],"nearLocations":[],"remoteOk":false,"dataSources":[]}'),
      ]),
    });

    expect(response.statusCode).toBe(401);
  });

  it("an authenticated PUT then GET /preferences with a single leading BOM saves and reads back the exact data", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("bom@example.com");
    const token = await signInAs(user.id);
    const prefs = {
      titleInclude: ["Engineer"],
      nearLocations: ["Zürich, CH"],
      remoteOk: true,
      expandNearbyCities: false,
      dataSources: ["greenhouse"],
    };

    const put = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload: Buffer.concat([BOM, Buffer.from(JSON.stringify(prefs), "utf8")]),
    });
    expect(put.statusCode).toBe(200);

    const get = await app.inject({
      method: "GET",
      url: "/preferences",
      cookies: { [SESSION_COOKIE_NAME]: token },
    });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({
      ...prefs,
      configured: true,
      expandNearbyCities: false,
      nearbyCityWarnings: [],
      minAnnualSalaryUsd: null,
    });
  });
});

// --------------------------------------------------------------------------
// Prototype-poisoning protection. Fastify's default JSON parser uses
// secure-json-parse, which rejects `__proto__` and `constructor.prototype`
// keys. An earlier revision of the custom parser in src/app.ts called plain
// JSON.parse() and silently lost that protection app-wide (found by opus
// review: these exact bodies got 200 from an authenticated PUT
// /preferences). These bodies are written as raw strings on purpose:
// JSON.stringify never emits an own `__proto__` key.
// --------------------------------------------------------------------------

const POISONED_BODIES: ReadonlyArray<[label: string, body: string]> = [
  [
    "top-level __proto__",
    '{"__proto__":{"polluted":1},"titleInclude":[],"nearLocations":[],"remoteOk":false,"dataSources":[]}',
  ],
  [
    "top-level constructor.prototype",
    '{"constructor":{"prototype":{"polluted":1}},"titleInclude":[],"nearLocations":[],"remoteOk":false,"dataSources":[]}',
  ],
  ["nested __proto__", '{"titleInclude":[],"nested":{"__proto__":{"polluted":1}}}'],
];

describe("prototype-poisoning keys in a JSON body are rejected, as with Fastify's default parser", () => {
  for (const [method, url] of [
    ["PUT", "/preferences"],
    ["POST", "/search/run"],
  ] as const) {
    for (const [label, body] of POISONED_BODIES) {
      it(`${method} ${url} with ${label} gets 400 before auth runs`, async () => {
        const app = buildApp({ logger: false });

        const response = await app.inject({
          method,
          url,
          headers: { "content-type": "application/json" },
          payload: body,
        });

        // Unauthenticated: without parser-level protection this would be a
        // 401 from requireSession, not a 400.
        expect(response.statusCode).toBe(400);
        expect(response.json()).toMatchObject({ code: "FST_ERR_CTP_INVALID_JSON_BODY" });
        expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      });
    }

    it(`${method} ${url} with a clean body gets past the parser (401, not 400) -- control case`, async () => {
      const app = buildApp({ logger: false });

      const response = await app.inject({
        method,
        url,
        headers: { "content-type": "application/json" },
        payload: '{"titleInclude":[],"nearLocations":[],"remoteOk":false,"dataSources":[]}',
      });

      expect(response.statusCode).toBe(401);
    });
  }

  it("an AUTHENTICATED PUT /preferences with __proto__ gets 400 and saves nothing", async () => {
    const app = buildApp({ logger: false });
    const user = await createUser("poison@example.com");
    const token = await signInAs(user.id);

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      cookies: { [SESSION_COOKIE_NAME]: token },
      payload:
        '{"__proto__":{"polluted":1},"titleInclude":["Engineer"],"nearLocations":[],"remoteOk":true,"dataSources":["greenhouse"]}',
    });

    expect(response.statusCode).toBe(400);
    const saved = await pool.query("SELECT 1 FROM search_preferences WHERE user_id = $1", [
      user.id,
    ]);
    expect(saved.rowCount).toBe(0);
  });
});

describe("well-formed multi-byte UTF-8 survives a real save-then-read round trip", () => {
  const MULTIBYTE = {
    titleInclude: ["Ingénieur 日本語 🎉", "Développeur Ünïcödé"],
    nearLocations: ["Zürich, CH", "東京"],
    remoteOk: true,
    expandNearbyCities: false,
    dataSources: ["greenhouse"],
  };

  for (const contentType of ["application/json", "application/json; charset=utf-8"]) {
    it(`PUT then GET /preferences returns the exact text (content-type: ${contentType})`, async () => {
      const app = buildApp({ logger: false });
      const user = await createUser("unicode@example.com");
      const token = await signInAs(user.id);

      const put = await app.inject({
        method: "PUT",
        url: "/preferences",
        headers: { "content-type": contentType },
        cookies: { [SESSION_COOKIE_NAME]: token },
        // Sent as explicit UTF-8 bytes, so what the parser decodes is
        // exactly what a browser would put on the wire.
        payload: Buffer.from(JSON.stringify(MULTIBYTE), "utf8"),
      });
      expect(put.statusCode).toBe(200);

      const get = await app.inject({
        method: "GET",
        url: "/preferences",
        cookies: { [SESSION_COOKIE_NAME]: token },
      });
      expect(get.statusCode).toBe(200);
      expect(get.json()).toEqual({
        ...MULTIBYTE,
        configured: true,
        expandNearbyCities: false,
        nearbyCityWarnings: [],
        minAnnualSalaryUsd: null,
      });
      expect(get.body).not.toContain("�");
    });
  }
});
