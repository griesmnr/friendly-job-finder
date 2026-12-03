import type { FastifyInstance } from "fastify";
import {
  consumeMagicLinkToken,
  createMagicLinkToken,
  findOrCreateUserByEmail,
  invalidateUserMagicLinkTokens,
  isMagicLinkTokenPending,
} from "../db/queries.js";
import { EmailNotConfiguredError, type EmailSender, resolveEmailSender } from "../email/sender.js";
import {
  MAGIC_LINK_RATE_LIMIT_MAX,
  MAGIC_LINK_RATE_LIMIT_WINDOW,
  MAGIC_LINK_TTL_MS,
  buildDashboardUrl,
  buildMagicLinkUrl,
  buildSignInErrorUrl,
  buildVerifyFormAction,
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

interface VerifyBody {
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

/**
 * The one-button confirmation page GET /auth/verify renders.
 *
 * Minimal on purpose: no JavaScript (so it works with scripting off and has
 * no bundle to serve), no external stylesheet, font or image (so nothing
 * can leak the token-bearing URL through a Referer header), and no shared
 * markup with apps/web. The only interactive element is a submit button,
 * because a submit button is precisely what an automated link scanner will
 * not press.
 *
 * `token` arrives from the query string, so it is caller-controlled text
 * going into an HTML attribute: escaped, not interpolated raw. (The handler
 * also only renders this page for a token that is currently valid, which
 * makes arbitrary reflected junk unlikely -- but "unlikely to be reachable"
 * is not a reason to skip escaping.)
 */
function renderConfirmPage(token: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Sign in to friendly-job-finder</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    background: Canvas; color: CanvasText;
  }
  main { max-width: 26rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
  p { margin: 0 0 1.5rem; }
  button {
    font: inherit; font-weight: 600; cursor: pointer;
    padding: 0.7rem 1.4rem; border: 0; border-radius: 0.5rem;
    background: #1f6feb; color: #fff;
  }
  small { display: block; margin-top: 1.5rem; opacity: 0.7; }
</style>
</head>
<body>
<main>
  <h1>Sign in to friendly-job-finder</h1>
  <p>You asked for a sign-in link. Confirm below to finish signing in.</p>
  <form method="post" action="${escapeHtml(buildVerifyFormAction())}">
    <input type="hidden" name="token" value="${escapeHtml(token)}">
    <button type="submit">Confirm sign-in</button>
  </form>
  <small>This link can only be used once.</small>
</main>
</body>
</html>
`;
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthRoutesOptions = {}): void {
  /**
   * Rate limited per-IP (see MAGIC_LINK_RATE_LIMIT_MAX/_WINDOW in
   * ./config.ts for the limit chosen and why per-IP rather than per-email).
   * `config.rateLimit` works because app.ts registers @fastify/rate-limit
   * with `global: false` -- it is otherwise a no-op, and only applies here
   * because this route opts in.
   *
   * A request blocked by the limiter never reaches this handler, so it
   * gets @fastify/rate-limit's own 429 response, not the 202 below. That
   * response is a flat "too many requests" with no mention of IP, email, or
   * account state -- it reveals nothing beyond "you are sending too many
   * requests", which is strictly less than the normal 202 already reveals
   * (nothing about account existence, since that response is identical
   * either way).
   *
   * Nothing below depends on the limiter existing: the token is still
   * single-use and still expires, and an unrequested sign-in email grants
   * nobody access. This closes a cost/nuisance gap, not an auth one.
   */
  app.post<{ Body: MagicLinkBody }>(
    "/auth/magic-link",
    {
      schema: { body: MAGIC_LINK_BODY_SCHEMA },
      config: {
        rateLimit: {
          max: MAGIC_LINK_RATE_LIMIT_MAX,
          timeWindow: MAGIC_LINK_RATE_LIMIT_WINDOW,
          // Explicit even though it matches @fastify/rate-limit's own
          // default: the key this route throttles on is the connection's
          // address, never anything derived from the request body, so a
          // request that fails body validation (bad/missing email) still
          // counts against the same per-IP bucket as a valid one.
          //
          // request.ip is only a meaningful per-client key if Fastify is
          // told to trust and parse a proxy's X-Forwarded-For -- which
          // today it is not (no `trustProxy` option is set anywhere this
          // app is built). Right now that's harmless: nothing sits in
          // front of this app and there's no browser-facing sign-in UI yet
          // that would hit this route through one. But apps/web's
          // vite.config.ts already documents that production runs behind a
          // reverse proxy, and the moment that's true here too, EVERY
          // request from EVERY user will arrive from the proxy's one
          // address, request.ip will be that same address for all of
          // them, and this limiter silently becomes a single shared
          // 10-requests/minute cap for the whole userbase -- a
          // self-inflicted DoS, not a per-user guard. Whoever wires up the
          // reverse proxy MUST also configure Fastify's `trustProxy`
          // (https://fastify.dev/docs/latest/Reference/Server/#trustproxy)
          // correctly for the proxy topology in front of it, or this
          // keyGenerator needs to change with it.
          keyGenerator: (request) => request.ip,
          // @fastify/rate-limit throws whatever this returns, and Fastify's
          // error handling reads the status code off a `statusCode`
          // property on the thrown value -- omit it and a blocked request
          // gets a 500 instead of a 429 (easy to miss because the body
          // still looks right). `context.statusCode` is the plugin's own
          // 429. The resulting body is {statusCode, error, message} --
          // NOT the plain {error, message} shape every other error on this
          // route uses (invalid_email, email_not_configured,
          // email_send_failed): statusCode can't be dropped without losing
          // the real 429, so this is the one error body in this codebase
          // that carries it. Kept `error`/`message` matching the house
          // style anyway, rather than the plugin's default plain-text
          // Error message, so callers get a parseable reason code too.
          errorResponseBuilder: (_request, context) => ({
            statusCode: context.statusCode,
            error: "rate_limited",
            message: "Too many sign-in requests. Please wait a bit and try again.",
          }),
        },
      },
    },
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
   * The emailed link's target. It renders a confirmation page and
   * deliberately does NOT spend the token.
   *
   * This is not caution about a theoretical problem. Managed mail tenants
   * run link scanners -- Microsoft Defender for Office 365 Safe Links,
   * Google's equivalent, and most mail security gateways -- which fetch
   * every URL in a message to check it for malware, before the recipient
   * has done anything. If the fetch itself spent the token, the user's
   * actual click would land on "this link has already been used", and it
   * would do so for everyone on such a tenant: a large fraction of real
   * users, failing in a way they cannot work around.
   *
   * The fix is that consuming requires a POST, which only arrives when a
   * person submits the form below. Scanners issue GETs; they do not fill in
   * and submit HTML forms. No JavaScript is involved, so the page works
   * with scripting disabled.
   *
   * This page is a stopgap in plain server-rendered HTML -- no apps/web
   * dependency, and nothing the sign-in UI ticket needs to inherit or
   * match. When that ticket builds a real page, it can own this step and
   * this handler can shrink to a redirect into it.
   */
  app.get<{ Querystring: VerifyQuery }>("/auth/verify", async (request, reply) => {
    const token = request.query.token;

    // Every failure lands on the same place with the same reason code -- an
    // unknown token, a spent one and an expired one are indistinguishable
    // to the caller, so the route gives away nothing to someone guessing.
    if (token === undefined || token === "") {
      return reply.redirect(buildSignInErrorUrl("invalid_link"), 302);
    }

    // Read-only check: it decides whether to show the button or the "this
    // link is no longer valid" redirect. It is NOT authorisation -- the
    // POST re-checks atomically while spending the token, so a token that
    // expires or gets used in between still fails there.
    const pending = await isMagicLinkTokenPending(hashToken(token));
    if (!pending) {
      return reply.redirect(buildSignInErrorUrl("invalid_link"), 302);
    }

    return (
      reply
        .code(200)
        .header("content-type", "text/html; charset=utf-8")
        // The page body carries a live token: keep it out of shared caches
        // and out of the browser's back/forward cache store on disk.
        .header("cache-control", "no-store")
        // Nothing is loaded from anywhere and no script runs: say so, so a
        // future edit that adds either has to change this line too.
        .header(
          "content-security-policy",
          `default-src 'none'; style-src 'unsafe-inline'; form-action ${buildVerifyFormAction()}`,
        )
        // The URL in the address bar contains the token; do not hand it to
        // anything the user navigates to next.
        .header("referrer-policy", "no-referrer")
        .send(renderConfirmPage(token))
    );
  });

  /**
   * Where signing in actually happens: spends the token (atomically, once)
   * and establishes the session. Reached only by submitting the form above.
   */
  app.post<{ Body: VerifyBody }>("/auth/verify", async (request, reply) => {
    // Cheap, config-free CSRF guard. Browsers label a cross-site form
    // submission `Sec-Fetch-Site: cross-site`, so refusing that one value
    // blocks login-CSRF (a third-party page silently POSTing ITS token to
    // sign a visitor into the attacker's account) while leaving same-origin
    // submissions, and clients that send no such header at all, alone.
    // Deliberately not an Origin check against WEB_APP_BASE_URL: that
    // breaks every sign-in whenever the configured origin and the browser's
    // real one disagree, which is a worse failure than the one it prevents.
    if (request.headers["sec-fetch-site"] === "cross-site") {
      return reply
        .code(403)
        .send({ error: "cross_site_blocked", message: "Sign-in must start from this site." });
    }

    const raw: unknown = request.body?.token;
    const token = typeof raw === "string" ? raw : "";
    if (token === "") {
      return reply.redirect(buildSignInErrorUrl("invalid_link"), 303);
    }

    const consumed = await consumeMagicLinkToken(hashToken(token));
    if (consumed === null) {
      return reply.redirect(buildSignInErrorUrl("invalid_link"), 303);
    }

    await startSession(reply, consumed.userId);

    // 303, not 302: the browser must follow this with a GET of the
    // dashboard rather than re-POSTing to it. The dashboard route itself is
    // a separate ticket; this is the agreed target for it.
    return reply.redirect(buildDashboardUrl(), 303);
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
