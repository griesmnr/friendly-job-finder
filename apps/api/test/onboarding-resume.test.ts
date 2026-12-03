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

  it("does not require a real file -- any payload is accepted since this is a stub", async () => {
    const app = buildApp({ logger: false });

    const response = await app.inject({
      method: "POST",
      url: "/onboarding/resume",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from("irrelevant bytes"),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "received" });
  });
});
