// Transactional email sending for magic-link sign-in.
//
// The contract here is the one .env.example documents, not a new one:
//
//   * The provider is chosen by WHICH API KEY IS SET, not by a separate
//     provider variable. SENDGRID_API_KEY wins if both are set, else
//     RESEND_API_KEY is used, else this throws -- naming both.
//   * Nothing is constructed at import or at server start. resolveSender()
//     runs inside the POST /auth/magic-link handler, so a machine that has
//     never configured email still boots, still serves every other route,
//     still builds and still passes the test suite, and fails only on that
//     one route, at request time, with a message that says what to set.
//
// Both providers are called over their plain HTTPS APIs with the global
// fetch rather than through an SDK: one POST each, no auth dance, and it
// keeps two vendor SDKs (and their transitive dependency trees) out of a
// service whose entire use of email is "send one short message".

/** Thrown when email is not configured. Maps to a clear 500 at the route. */
export class EmailNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailNotConfiguredError";
  }
}

/** Thrown when a configured provider rejected or failed the send. */
export class EmailSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailSendError";
  }
}

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailSender {
  readonly provider: "sendgrid" | "resend";
  send(message: EmailMessage): Promise<void>;
}

/** How long to wait on a provider's HTTP API before giving up. */
const SEND_TIMEOUT_MS = 10_000;

interface FromAddress {
  email: string;
  name?: string;
}

/**
 * Splits MAGIC_LINK_FROM_EMAIL into parts. .env.example documents the value
 * as either a bare address or RFC 5322 display-name form
 * ("YourApp <login@yourdomain.com>"): Resend takes that string as-is, but
 * SendGrid's API wants `{ email, name }`, so it has to be split.
 */
export function parseFromAddress(raw: string): FromAddress {
  const match = raw.trim().match(/^(.*)<\s*([^<>\s]+)\s*>$/);
  if (match) {
    const name = match[1]
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .trim();
    return name === "" ? { email: match[2] } : { email: match[2], name };
  }
  return { email: raw.trim() };
}

/**
 * Pulls the human-readable complaint out of a provider's error response.
 *
 * Deliberately NOT "include the response body": the request body we just
 * sent contains the sign-in link, raw token and all, and an error path that
 * echoes a whole response back into an exception message (which is then
 * logged) is exactly how a secret ends up in a log file. This takes only
 * the provider's own error fields, and caps the length.
 */
function describeProviderError(provider: string, status: number, body: string): string {
  let detail = "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object") {
      const record = parsed as Record<string, unknown>;
      // SendGrid: { errors: [{ message, field }] }. Resend: { name, message }.
      const candidate = record.errors ?? record.message ?? record.name;
      if (candidate !== undefined) {
        detail = typeof candidate === "string" ? candidate : JSON.stringify(candidate);
      }
    }
  } catch {
    // Non-JSON error body (a proxy's HTML page, say) -- status alone it is.
  }
  const suffix = detail === "" ? "" : `: ${detail.slice(0, 300)}`;
  return `${provider} rejected the sign-in email with HTTP ${status}${suffix}`;
}

async function postJson(url: string, apiKey: string, payload: unknown): Promise<Response> {
  try {
    return await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    // Network failure/timeout. The cause's message is a DNS or socket
    // error, never our payload, so it is safe to surface.
    throw new EmailSendError(
      `could not reach the email provider at ${url}: ${(err as Error).message}`,
    );
  }
}

function createSendGridSender(apiKey: string, from: FromAddress): EmailSender {
  return {
    provider: "sendgrid",
    async send(message: EmailMessage): Promise<void> {
      const response = await postJson("https://api.sendgrid.com/v3/mail/send", apiKey, {
        personalizations: [{ to: [{ email: message.to }] }],
        from,
        subject: message.subject,
        content: [
          { type: "text/plain", value: message.text },
          { type: "text/html", value: message.html },
        ],
      });

      if (!response.ok) {
        throw new EmailSendError(
          describeProviderError("sendgrid", response.status, await response.text()),
        );
      }
    },
  };
}

function createResendSender(apiKey: string, fromHeader: string): EmailSender {
  return {
    provider: "resend",
    async send(message: EmailMessage): Promise<void> {
      const response = await postJson("https://api.resend.com/emails", apiKey, {
        from: fromHeader,
        to: [message.to],
        subject: message.subject,
        text: message.text,
        html: message.html,
      });

      if (!response.ok) {
        throw new EmailSendError(
          describeProviderError("resend", response.status, await response.text()),
        );
      }
    },
  };
}

/**
 * Builds the sender for whichever provider is configured.
 *
 * Call this at send time, never at startup -- that laziness is the
 * documented contract (.env.example), not an accident of where the call
 * happens to sit.
 *
 * @param env defaults to process.env; parameterised so tests can exercise
 *            each configuration without mutating global state.
 */
export function resolveEmailSender(env: NodeJS.ProcessEnv = process.env): EmailSender {
  const sendGridKey = env.SENDGRID_API_KEY?.trim();
  const resendKey = env.RESEND_API_KEY?.trim();
  const fromRaw = env.MAGIC_LINK_FROM_EMAIL?.trim();

  if (!sendGridKey && !resendKey) {
    throw new EmailNotConfiguredError(
      "Cannot send the sign-in email: neither SENDGRID_API_KEY nor RESEND_API_KEY is set. Set one of them (see .env.example) -- SENDGRID_API_KEY takes precedence if both are set. Every other route works without these, so the server starts regardless.",
    );
  }

  if (!fromRaw) {
    throw new EmailNotConfiguredError(
      'Cannot send the sign-in email: MAGIC_LINK_FROM_EMAIL is not set. It has no default -- both providers require the From: address to be verified with them first (see .env.example). Set it to the verified address, e.g. "YourApp <login@yourdomain.com>".',
    );
  }

  // SendGrid wins when both keys are present. This ordering is the
  // documented contract in .env.example; do not "improve" it.
  if (sendGridKey) {
    return createSendGridSender(sendGridKey, parseFromAddress(fromRaw));
  }
  // resendKey is non-empty here: the guard above returned if both were empty.
  return createResendSender(resendKey as string, fromRaw);
}
