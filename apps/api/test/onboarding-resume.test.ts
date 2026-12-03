import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";

describe("POST /onboarding/resume", () => {
  it("accepts a multipart resume upload and returns 200 received", async () => {
    const app = buildApp({ logger: false });

    const boundary = "test-boundary";
    const payload = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="resume"; filename="resume.pdf"',
      "Content-Type: application/pdf",
      "",
      "%PDF-1.4 fake resume bytes for test purposes only",
      `--${boundary}--`,
      "",
    ].join("\r\n");

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "received" });
  });

  it("rejects a payload larger than the route's bodyLimit with 413, not a silent success", async () => {
    const app = buildApp({ logger: false });

    const boundary = "test-boundary";
    const oversizedChunk = "x".repeat(11 * 1024 * 1024); // 11MB > the route's 10MB bodyLimit
    const payload = [
      `--${boundary}`,
      'Content-Disposition: form-data; name="resume"; filename="resume.pdf"',
      "Content-Type: application/pdf",
      "",
      oversizedChunk,
      `--${boundary}--`,
      "",
    ].join("\r\n");

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: {
        "content-type": `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });

    expect(response.statusCode).toBe(413);
  });

  it("415s a non-multipart content type instead of silently accepting it", async () => {
    // Regression guard for the content-type parser being scoped to
    // "multipart/form-data" and not "*": a wildcard parser here would make
    // this (and any other route, present or future) silently accept any
    // content type as a raw Buffer instead of Fastify's normal, correct
    // 415 for an unrecognized one.
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from("irrelevant bytes"),
    });

    expect(response.statusCode).toBe(415);
  });

  it("still parses application/json normally elsewhere (the multipart parser is scoped, not global-wildcard)", async () => {
    // /health is GET-only, so this pokes the same buildApp() instance's
    // JSON handling the way a future JSON POST route would exercise it:
    // Fastify's built-in application/json parser must still run (and
    // still reject malformed JSON) rather than being shadowed by our
    // multipart-only parser.
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: { "content-type": "application/json" },
      payload: "{ not valid json",
    });

    // Reaches Fastify's real JSON parser (proven by the 400 malformed-body
    // error, not a 415 or a silent 200) -- application/json was never
    // affected by narrowing the wildcard parser to multipart/form-data.
    expect(response.statusCode).toBe(400);
  });
});
