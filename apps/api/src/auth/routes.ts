import type { FastifyInstance } from "fastify";
import {
  consumeMagicLinkToken,
  createMagicLinkToken,
  findOrCreateUserByEmail,
  invalidateUserMagicLinkTokens,
} from "../db/queries.js";
import { EmailNotConfiguredError, type EmailSender, resolveEmailSender } from "../email/sender.js";
import {
  MAGIC_LINK_TTL_MS,
  buildDashboardUrl,
  buildMagicLinkUrl,
  buildSignInErrorUrl,
} from "./config.js";
import { endSession, requireSession, startSession } from "./session.js";
import { generateToken, hashToken } from "./tokens.js";

export interface AuthRoutesOptions {
  /**
   * Overrides the provider sender that would otherwise be resolved from the
   * environment at send time.
   *
   * This is a test seam, and the only one: it lets the suite assert what
   * would have been emailed without any network call, while the default
   * path -- no override -- still exercises the real, lazy
   * resolveEmailSender() so that "email is not configured" is a tested
   * behaviour rather than an untested branch.
   */
  emailSender?: EmailSender;
}

interface MagicLinkBody {
  email: string;
}

interface VerifyQuery {
  token?: string;
}

/**
 * Accepted email shape. Deliberately permissive -- a single "@" with
 * something either side and no whitespace -- because the only thing a
 * stricter regex achieves here is rejecting addresses that are perfectly
 * legal under RFC 5322 (quoted locals, new TLDs, unicode domains). The
 * authoritative validation of "is this a real address you control" is the
 * sign-in link itself: an address that cannot receive the mail cannot sign
 * in. This check exists to catch typos and to keep obvious junk out of the
 * users table.
 */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

const MAGIC_LINK_BODY_SCHEMA = {
  type: "object",
  required: ["email"],
  // additionalProperties: false, combined with Fastify's default Ajv
  // setting removeAdditional: true, means an unexpected field (say a client
  // hopefully posting {"email": ..., "userId": ...}) is STRIPPED from the
  // body before the handler runs rather than rejected with a 400. Worth
  // being clear about since the usual reading of this keyword is "reject":
  // the security-relevant part is that no unknown field can reach the
  // handler, which holds either way. Turning it into a 400 would mean
  // reconfiguring Ajv for the whole instance, which is a decision for every
  // route, not this one.
  additionalProperties: false,
  properties: {
    email: { type: "string", minLength: 3, maxLength: 320 },
  },
} as const;

function buildMagicLinkEmail(signInUrl: string): { subject: string; text: string; html: string } {
  const subject = "Your friendly-job-finder sign-in link";
  const minutes = Math.round(MAGIC_LINK_TTL_MS / 60_000);
  const text = [
    "Click the link below to sign in to friendly-job-finder:",
    "",
    signInUrl,
    "",
    `The link works once and expires in ${minutes} minutes.`,
    "If you did not ask to sign in, you can ignore this email -- nobody can",
    "get into your account without this link.",
  ].join("\n");
  const html = [
    "<p>Click the link below to sign in to friendly-job-finder:</p>",
    `<p><a href="${escapeHtml(signInUrl)}">Sign in to friendly-job-finder</a></p>`,
    `<p>The link works once and expires in ${minutes} minutes.</p>`,
    "<p>If you did not ask to sign in, you can ignore this email &mdash; nobody can get into your account without this link.</p>",
  ].join("\n");
  return { subject, text, html };
}

/**
 * The URL is built from WEB_APP_BASE_URL and a token we just generated, so
 * there is no user-controlled text in it today. Escaped anyway: this is an
 * href interpolated into HTML, and the cost of being wrong later (a
 * configured base URL containing a quote, breaking out of the attribute) is
 * an HTML-injected sign-in email.
 */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthRoutesOptions = {}): void {
  /**
   * NOT rate limited, and that is a known gap rather than an oversight.
   * Anyone who can reach this route can make the service mail an arbitrary
   * address repeatedly (nuisance to that person, and the provider's quota
   * is ours to burn). The fix is a per-IP and per-address limiter, which
   * means a plugin choice and a shared counter store, and it belongs across
   * every public route rather than bolted onto this one -- a separate
   * ticket. Nothing here depends on the limiter existing: the token is
   * still single-use and still expires, and an unrequested sign-in email
   * grants nobody access.
   */
  app.post<{ Body: MagicLinkBody }>(
    "/auth/magic-link",
    { schema: { body: MAGIC_LINK_BODY_SCHEMA } },
    async (request, reply) => {
      // Fastify's Ajv is configured with coerceTypes: 'array' by default,
      // which turns a one-element array into the scalar and a number into
      // its string form, so by here `email` is a string. Checked anyway
      // rather than trusted: this handler's correctness should not depend on
      // a framework default that could change, and the cost is one typeof.
      const raw: unknown = request.body.email;
      const email = typeof raw === "string" ? raw.trim() : "";
      if (!EMAIL_PATTERN.test(email)) {
        return reply
          .code(400)
          .send({ error: "invalid_email", message: "That does not look like an email address." });
      }

      // Resolved BEFORE anything is written. Two reasons: a machine with no
      // email configured should not quietly accumulate user rows for
      // addresses it can never mail, and failing here means no magic-link
      // row is created either.
      let sender: EmailSender;
      try {
        sender = options.emailSender ?? resolveEmailSender();
      } catch (err) {
        if (err instanceof EmailNotConfiguredError) {
          // 500, not 400: the request is fine, the server is not
          // configured. The message names the variables to set -- it comes
          // from resolveEmailSender and contains no secrets.
          request.log.error(
            { err: { type: "EmailNotConfiguredError", message: err.message } },
            "magic-link requested but email is not configured",
          );
          return reply.code(500).send({ error: "email_not_configured", message: err.message });
        }
        throw err;
      }

      const user = await findOrCreateUserByEmail(email);

      // Any link previously mailed to this address stops working now, so an
      // account never has several live sign-in credentials sitting in an
      // inbox at once.
      await invalidateUserMagicLinkTokens(user.id);

      const token = generateToken();
      await createMagicLinkToken({
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + MAGIC_LINK_TTL_MS),
      });

      // buildMagicLinkUrl reads WEB_APP_BASE_URL from the environment and
      // takes no request argument, so the link target cannot be influenced
      // by this request's Origin/Referer (see .env.example and
      // ./config.ts).
      const signInUrl = buildMagicLinkUrl(token);
      const message = buildMagicLinkEmail(signInUrl);

      try {
        await sender.send({ to: user.email, ...message });
      } catch (err) {
        // The provider failed. The token row stays behind and simply
        // expires unused: the raw token never left this function, so
        // nobody can present it, and deleting the row would add a second
        // failure path that could mask this one.
        request.log.error(
          { err: { type: "EmailSendError", message: (err as Error).message } },
          "failed to send the sign-in email",
        );
        return reply.code(502).send({
          error: "email_send_failed",
          message: "Could not send the sign-in email. Please try again.",
        });
      }

      // 202 with an identical body whether or not the address already had
      // an account, so this route cannot be used to find out who is
      // registered.
      return reply.code(202).send({ status: "sent" });
    },
  );

  /**
   * GET because it is the target of a link in an email -- a click is a
   * top-level GET navigation and nothing else is available there.
   *
   * Known limitation, stated rather than hidden: some mail security
   * products (link scanners, "safe links" rewriters) fetch URLs found in
   * mail before the recipient clicks, which spends a single-use token and
   * leaves the user with a dead link. The standard mitigation is an
   * interstitial page that POSTs the token on a real click; that needs a
   * web page, which belongs with the dashboard/sign-in UI ticket, not here.
   */
  app.get<{ Querystring: VerifyQuery }>("/auth/verify", async (request, reply) => {
    const token = request.query.token;

    // Every failure lands on the same place with the same reason code -- an
    // unknown token, a spent one and an expired one are indistinguishable
    // to the caller, so the route gives away nothing to someone guessing.
    if (token === undefined || token === "") {
      return reply.redirect(buildSignInErrorUrl("invalid_link"), 302);
    }

    const consumed = await consumeMagicLinkToken(hashToken(token));
    if (consumed === null) {
      return reply.redirect(buildSignInErrorUrl("invalid_link"), 302);
    }

    await startSession(reply, consumed.userId);

    // Redirect rather than a JSON body: the user got here by clicking a
    // link in their mail client, so the response is rendered as a page. The
    // dashboard route itself is a separate ticket; this is the agreed
    // target for it.
    return reply.redirect(buildDashboardUrl(), 302);
  });

  /**
   * Who am I. Exists both because the web app needs it to decide whether to
   * show a signed-in shell, and because it is the smallest honest exercise
   * of requireSession -- the guard is covered by tests through a real
   * route rather than only in isolation.
   */
  app.get("/auth/session", { preHandler: requireSession }, async (request) => {
    // Non-null assertion is sound: requireSession either set authUser or
    // already replied 401, in which case this handler never runs.
    const user = request.authUser as NonNullable<typeof request.authUser>;
    return { user: { id: user.id, email: user.email } };
  });

  /**
   * Sign out. Included with sign-in rather than deferred because
   * server-side revocation is the stated reason this app uses sessions
   * instead of JWTs (see ./session.ts) -- shipping the session without the
   * one route that revokes it would leave that reasoning unimplemented and
   * give a user whose device is lost no way to invalidate anything.
   *
   * Unguarded on purpose: signing out with an already-invalid cookie should
   * clear the cookie and report success, not 401.
   */
  app.post("/auth/sign-out", async (request, reply) => {
    await endSession(request, reply);
    return reply.code(204).send();
  });
}
