import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type EmailMessage,
  EmailNotConfiguredError,
  EmailSendError,
  parseFromAddress,
  resolveEmailSender,
} from "../src/email/sender.js";

// No network: the global fetch is stubbed in every test that gets as far as
// sending. Nothing in this file reaches a provider.

const MESSAGE: EmailMessage = {
  to: "nicole@example.com",
  subject: "Your friendly-job-finder sign-in link",
  text: "http://localhost:5173/api/auth/verify?token=RAW-TOKEN-VALUE",
  html: '<a href="http://localhost:5173/api/auth/verify?token=RAW-TOKEN-VALUE">Sign in</a>',
};

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function stubFetch(response: Response): CapturedCall[] {
  const calls: CapturedCall[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return response;
  });
  return calls;
}

function okResponse(): Response {
  return new Response("", { status: 202 });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveEmailSender", () => {
  it("throws lazily, naming both keys, when neither provider is configured", () => {
    expect(() => resolveEmailSender({})).toThrow(EmailNotConfiguredError);
    try {
      resolveEmailSender({ MAGIC_LINK_FROM_EMAIL: "login@example.com" });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as Error).message).toContain("SENDGRID_API_KEY");
      expect((err as Error).message).toContain("RESEND_API_KEY");
    }
  });

  it("treats a whitespace-only key as unset", () => {
    expect(() =>
      resolveEmailSender({
        SENDGRID_API_KEY: "   ",
        RESEND_API_KEY: "",
        MAGIC_LINK_FROM_EMAIL: "login@example.com",
      }),
    ).toThrow(EmailNotConfiguredError);
  });

  it("throws, naming the variable, when MAGIC_LINK_FROM_EMAIL is missing", () => {
    expect(() => resolveEmailSender({ RESEND_API_KEY: "re_key" })).toThrow(/MAGIC_LINK_FROM_EMAIL/);
  });

  it("prefers SendGrid when both keys are set -- .env.example's documented contract", async () => {
    const calls = stubFetch(okResponse());
    const sender = resolveEmailSender({
      SENDGRID_API_KEY: "sg_key",
      RESEND_API_KEY: "re_key",
      MAGIC_LINK_FROM_EMAIL: "Friendly Job Finder <login@example.com>",
    });

    expect(sender.provider).toBe("sendgrid");

    await sender.send(MESSAGE);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.sendgrid.com/v3/mail/send");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer sg_key");
    const body = JSON.parse(calls[0].init.body as string);
    expect(body.personalizations).toEqual([{ to: [{ email: "nicole@example.com" }] }]);
    expect(body.from).toEqual({ email: "login@example.com", name: "Friendly Job Finder" });
    expect(body.content.map((part: { type: string }) => part.type)).toEqual([
      "text/plain",
      "text/html",
    ]);
  });

  it("uses Resend when only its key is set", async () => {
    const calls = stubFetch(okResponse());
    const sender = resolveEmailSender({
      RESEND_API_KEY: "re_key",
      MAGIC_LINK_FROM_EMAIL: "Friendly Job Finder <login@example.com>",
    });

    expect(sender.provider).toBe("resend");

    await sender.send(MESSAGE);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.resend.com/emails");
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe("Bearer re_key");
    const body = JSON.parse(calls[0].init.body as string);
    // Resend takes the display-name form verbatim.
    expect(body.from).toBe("Friendly Job Finder <login@example.com>");
    expect(body.to).toEqual(["nicole@example.com"]);
  });

  it("raises EmailSendError on a provider rejection without echoing the sign-in link", async () => {
    // The request body contains a live token. An error path that pastes a
    // whole response (or request) into a message that then gets logged is
    // precisely how that token ends up in a log file.
    vi.stubGlobal("fetch", async () => {
      return new Response(
        JSON.stringify({
          errors: [{ message: "The from address does not match a verified Sender Identity" }],
        }),
        { status: 403 },
      );
    });
    const sender = resolveEmailSender({
      SENDGRID_API_KEY: "sg_key",
      MAGIC_LINK_FROM_EMAIL: "login@example.com",
    });

    await expect(sender.send(MESSAGE)).rejects.toThrow(EmailSendError);
    await expect(sender.send(MESSAGE)).rejects.toThrow(/HTTP 403/);
    await expect(sender.send(MESSAGE)).rejects.toThrow(/verified Sender Identity/);
    try {
      await sender.send(MESSAGE);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect((err as Error).message).not.toContain("RAW-TOKEN-VALUE");
    }
  });

  it("raises EmailSendError when the provider cannot be reached at all", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("getaddrinfo ENOTFOUND api.resend.com");
    });
    const sender = resolveEmailSender({
      RESEND_API_KEY: "re_key",
      MAGIC_LINK_FROM_EMAIL: "login@example.com",
    });

    await expect(sender.send(MESSAGE)).rejects.toThrow(EmailSendError);
  });

  it("survives a non-JSON error body", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response("<html>502 Bad Gateway</html>", { status: 502 }),
    );
    const sender = resolveEmailSender({
      RESEND_API_KEY: "re_key",
      MAGIC_LINK_FROM_EMAIL: "login@example.com",
    });

    await expect(sender.send(MESSAGE)).rejects.toThrow(/HTTP 502/);
  });
});

describe("parseFromAddress", () => {
  it("splits the display-name form SendGrid needs", () => {
    expect(parseFromAddress("Friendly Job Finder <login@example.com>")).toEqual({
      email: "login@example.com",
      name: "Friendly Job Finder",
    });
  });

  it("strips surrounding quotes from the display name", () => {
    expect(parseFromAddress('"Friendly, Job Finder" <login@example.com>')).toEqual({
      email: "login@example.com",
      name: "Friendly, Job Finder",
    });
  });

  it("passes a bare address through", () => {
    expect(parseFromAddress("  login@example.com  ")).toEqual({ email: "login@example.com" });
  });

  it("omits an empty display name rather than sending name: ''", () => {
    expect(parseFromAddress("<login@example.com>")).toEqual({ email: "login@example.com" });
  });
});
