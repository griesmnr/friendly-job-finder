import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

// --------------------------------------------------------------------------
// Ticket d76418e: raw invalid UTF-8 BYTES on the wire (an actual malformed
// byte sequence in the request body, not a JSON `\u`-escaped lone surrogate
// -- see preferences.test.ts and application-preferences.test.ts for that,
// separate, case) used to be silently decoded to U+FFFD by Fastify's default
// `application/json` content-type parser, before any route code -- or even
// JSON.parse -- ever ran. src/app.ts now registers a custom content-type
// parser (`fatal: true` on a TextDecoder) that rejects this with a clean
// 400 instead.
//
// No real Postgres is needed here (unlike preferences.test.ts/
// application-preferences.test.ts): a malformed body is rejected by the
// content-type parser before Fastify even runs a route's preHandler, so
// these requests never reach auth, let alone the database -- which this
// file's first two tests also use as the proof that the fix is at the
// parser layer, not a route-specific check: an UNAUTHENTICATED,
// malformed-body request gets 400, not 401, because body parsing happens
// first; and the fix applies identically to two unrelated routes
// (/preferences and /application-preferences), proving it is a single,
// app-wide fix rather than something duplicated per route.
// --------------------------------------------------------------------------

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

  it("does not affect an ordinary, well-formed multi-byte UTF-8 body -- it parses and reaches the route", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "PUT",
      url: "/preferences",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({
        titleInclude: ["Ingénieur 日本語 🎉"],
        nearLocations: [],
        remoteOk: false,
        dataSources: [],
      }),
    });

    // No session cookie was sent, so this reaches requireSession and gets
    // the normal 401 -- proving the body parsed successfully and the
    // request got past the content-type parser to the route's preHandler,
    // not rejected as malformed.
    expect(response.statusCode).toBe(401);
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
