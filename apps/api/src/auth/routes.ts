import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  SecretDecryptionError,
  SecretEncryptionNotConfiguredError,
  assertSecretEncryptionConfigured,
  secretEquals,
} from "../crypto/secrets.js";
import {
  deleteGoogleOAuthToken,
  findGoogleConnection,
  findOrCreateUserByEmail,
  findPendingResumeByCorrelationTokenHash,
  findSearchPreferences,
  findSessionUser,
  findUserByEmail,
  linkPendingResumeToUser,
  readGoogleTokens,
  upsertGoogleOAuthToken,
  userHasResume,
} from "../db/queries.js";
import {
  GMAIL_READONLY_SCOPE,
  GOOGLE_CALLBACK_PATH,
  GOOGLE_SIGN_IN_PATH,
  type GoogleOAuthConfig,
  GoogleOAuthNotConfiguredError,
  readGoogleOAuthConfig,
} from "../integrations/google/config.js";
import {
  GoogleEmailUnverifiedError,
  type GoogleIdentity,
  GoogleIdentityError,
  GoogleOAuthError,
  GoogleTokenResponse,
  buildAuthorizationUrl,
  createPkcePair,
  createStateValue,
  grantedScopes,
  revokeGoogleToken,
} from "../integrations/google/oauth.js";
import type { ResumeAnalysisScheduler } from "../resumes/analysis.js";
import { RESUME_TOKEN_COOKIE_NAME } from "../resumes/config.js";
import {
  OAUTH_STATE_COOKIE_NAME,
  OAUTH_VERIFIER_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  type SignInErrorReason,
  buildDashboardUrl,
  buildPreferencesUrl,
  buildSignInErrorUrl,
  oauthTransactionCookieOptions,
} from "./config.js";
import { endSession, requireSession, startSession } from "./session.js";
import { hashToken } from "./tokens.js";

/**
 * Sign-in, sign-out, and the Gmail grant that is the same thing as
 * sign-in.
 *
 * This app has exactly ONE way in: Google's OAuth 2.0 authorization code
 * flow, asking for identity (openid/email/profile) and Gmail read access in
 * a single consent screen. That is the whole point of ticket 3036c3d --
 * the product is a Gmail-based status tracker, so every real user has to
 * grant mailbox access anyway, and making them sign in by some other means
 * first was friction for nothing.
 *
 * What survived from the magic-link implementation this replaced, unchanged:
 * the `sessions` table, the opaque-token-in-an-HttpOnly-cookie session
 * mechanism (./session.ts), and `requireSession`. Those never cared how a
 * session was created -- only the creation step changed, from "spend a
 * single-use emailed token" to "verify a Google OAuth callback".
 *
 * ON RATE LIMITING. The magic-link route was rate limited because each
 * request cost real money and real email-provider quota, and anyone could
 * fire it at anyone's address. Neither of these routes has that shape, so
 * @fastify/rate-limit has been removed along with the route it existed for:
 *
 *  * GET /auth/google does no I/O at all -- it generates two random values,
 *    sets two cookies and redirects. Hammering it costs a redirect.
 *  * GET /auth/google/callback rejects anything without a matching
 *    state cookie BEFORE making any outbound call, so a flood of forged
 *    callbacks costs a cookie comparison each, not a request to Google.
 *
 * If a limiter is ever wanted here, note the trap documented at
 * app.ts's registerAuthRoutes call site: these routes are defined inside
 * their own app.register() wrapper precisely so a plugin registered before
 * them has finished booting first.
 */

/** The query string Google sends to the callback (RFC 6749 §4.1.2 / §4.1.2.1). */
interface GoogleCallbackQuery {
  code?: string;
  state?: string;
  /** Present instead of `code` when the user declined or Google refused. */
  error?: string;
  /** Google's own human-readable detail. Logged, never shown or trusted. */
  error_description?: string;
  /** Space-delimited granted scopes; authoritative copy comes from the token response. */
  scope?: string;
}

/**
 * Everything the sign-in flow needs from the environment, resolved in one
 * place so GET /auth/google can refuse BEFORE sending anyone to Google.
 *
 * That ordering is the point. Checking the encryption key only in the
 * callback would mean a user reads a consent screen, hands this app
 * permanent read access to their mailbox, comes back, and only then gets an
 * error -- with a live Google grant they never benefited from and have to
 * go and revoke by hand. Resolving both up front turns that into a plain
 * "not configured" page before anything has been granted.
 */
function resolveSignInConfig(): GoogleOAuthConfig {
  const config = readGoogleOAuthConfig();
  // Checks that SECRET_ENCRYPTION_KEY is present and decodes to a usable
  // AES-256 key, without handing this module the key itself. Nothing is
  // encrypted here; the real seal happens in the callback.
  assertSecretEncryptionConfigured();
  return config;
}

/**
 * Ticket 8749d39: does this request carry a session cookie for a user who
 * is actually, currently signed in? Returns that user, or null.
 *
 * Deliberately NOT `requireSession` (./session.ts) -- that hook answers a
 * missing/invalid session with a 401 and stops the request, which is
 * exactly wrong here: GET /auth/google must accept EITHER a signed-in
 * session (this check) OR a brand-new visitor with no session at all (the
 * resume-cookie gate below). Looked up the same way requireSession does --
 * cookie present, hashed, matched against a live, unexpired `sessions` row
 * -- just without the "else 401" behaviour bolted on.
 */
async function findValidSessionUser(
  request: FastifyRequest,
): Promise<Awaited<ReturnType<typeof findSessionUser>>> {
  const token = request.cookies[SESSION_COOKIE_NAME];
  if (token === undefined || token === "") {
    return null;
  }
  return findSessionUser(hashToken(token));
}

/**
 * Ticket 3d76870: how GET /auth/google admitted this sign-in attempt, carried
 * through Google's redirect round trip to the callback.
 *
 *  * "gated" -- the resume gate (95e99a7) was ENFORCED for this attempt: a
 *    resume correlation cookie matching a pending upload was required and
 *    checked moments before the redirect to Google. That happens when there
 *    is no valid session, OR when there is one but its user has zero linked
 *    resumes (a pre-95e99a7 legacy account, or one whose link missed on an
 *    earlier attempt -- such a user is 403'd by requireResume everywhere,
 *    so re-uploading on the splash page is their only way back in). A
 *    resume cookie that is still present at the callback is this attempt's
 *    own upload and is honoured -- linked, and allowed to justify creating a
 *    new account -- however many resumes the account already has from
 *    earlier sessions. This is the ordinary "session expired / signed out,
 *    re-upload to sign back in" path, the brand-new-visitor path, and the
 *    signed-in-but-resume-less recovery path.
 *
 *  * "session" -- a valid session already existed AND its user already has
 *    at least one resume, so the gate was BYPASSED (8749d39's
 *    reconnect/re-grant path) and no upload was asked for. Any resume cookie
 *    that happens to be in the browser was never validated as belonging to
 *    this attempt -- typically a leftover from some unrelated, abandoned
 *    upload -- and the callback ignores it entirely: it neither links it nor
 *    lets it justify creating an account. That holds even when a different
 *    Google account picked on the consent screen has zero resumes: the
 *    callback's signal is "was the gate enforced for THIS attempt", decided
 *    once here, never re-inferred from whichever account Google returns.
 *
 * Why the OAuth `state` value and not a separate cookie: state already is
 * the per-attempt record. It is set HttpOnly by this server alongside the
 * PKCE verifier, has the same TTL, is cleared at the callback, and is
 * compared in constant time against Google's echo -- so the mode cannot be
 * altered without failing the CSRF check, and it cannot go missing
 * independently of the attempt it describes (a separate cookie could, and
 * would then need a guessed default). Revealing to Google which of two
 * entry paths was taken discloses nothing of value.
 */
type SignInMode = "gated" | "session";

/**
 * "." is not in the base64url alphabet createStateValue draws from, so the
 * split below is unambiguous.
 */
const STATE_MODE_SEPARATOR = ".";

function encodeState(random: string, mode: SignInMode): string {
  return `${random}${STATE_MODE_SEPARATOR}${mode}`;
}

/**
 * Reads the mode back out of a state value. Returns null for anything that
 * does not end in exactly one recognised mode -- the callback treats that as
 * an unusable attempt rather than guessing which path it came from.
 */
function readStateMode(state: string): SignInMode | null {
  const at = state.lastIndexOf(STATE_MODE_SEPARATOR);
  if (at <= 0) {
    return null;
  }
  const mode = state.slice(at + 1);
  return mode === "gated" || mode === "session" ? mode : null;
}

/**
 * Maps a configuration failure to a 500 that names the variable to set.
 *
 * 500, not 400: the request is fine, the server is not configured. The
 * messages come from the config modules and contain no secrets -- only
 * variable names and the console URL to get them from.
 */
function replyNotConfigured(
  request: FastifyRequest,
  reply: FastifyReply,
  err: Error,
): FastifyReply {
  request.log.error(
    { err: { type: err.name, message: err.message } },
    "Google sign-in was requested but is not configured",
  );
  return reply.code(500).send({ error: "google_not_configured", message: err.message });
}

function isNotConfigured(err: unknown): err is Error {
  return (
    err instanceof GoogleOAuthNotConfiguredError ||
    err instanceof SecretEncryptionNotConfiguredError
  );
}

/** Clears both half-transaction cookies. Safe to call when neither is set. */
function clearTransactionCookies(reply: FastifyReply): void {
  const { path } = oauthTransactionCookieOptions();
  reply.clearCookie(OAUTH_STATE_COOKIE_NAME, { path });
  reply.clearCookie(OAUTH_VERIFIER_COOKIE_NAME, { path });
}

export interface AuthRouteOptions {
  /** Starts title-suggestion analysis for a resume once it is linked (ticket c025609). */
  resumeAnalysis: ResumeAnalysisScheduler;
}

export function registerAuthRoutes(app: FastifyInstance, options: AuthRouteOptions): void {
  /**
   * Starts sign-in: redirects to Google's consent screen.
   *
   * A GET, and a plain top-level navigation rather than a fetch, because
   * the browser has to actually leave this origin for accounts.google.com.
   * apps/web links to it with a real <a href> for the same reason (see
   * apps/web/src/pages/SplashPage.tsx).
   *
   * GATE (ticket 95e99a7): resume upload comes FIRST now, and is required
   * -- a visitor with no resume on file cannot reach Google at all. The
   * splash page already disables its "Sign in with Google" link until an
   * upload succeeds (apps/web/src/pages/SplashPage.tsx), but THIS check,
   * not that disabled attribute, is the actual gate: a disabled link is a
   * UI nicety that stops nothing on its own (view source, curl, a stale
   * tab, a race between the two requests), so sign-in has to refuse on its
   * own authority too. The disabled button and this check are two views of
   * the same server-side truth, not two independent mechanisms -- the
   * client calls the resume endpoint and then simply enables a link that
   * points here; whether this route accepts the resulting request is
   * decided here, every time, regardless of what the client believed.
   *
   * EXCEPTION (ticket 8749d39): the resume gate above only makes sense for
   * a brand-new, not-yet-signed-in visitor going through the pre-auth
   * resume-upload-then-link flow. An ALREADY-signed-in user hitting this
   * same route -- via 3f76583's "Reconnect Gmail" / "Grant Gmail access"
   * links, shown when a connection was disconnected or Gmail's scope was
   * declined -- is doing a RE-auth of an existing account, not a sign-up:
   * their resume was already linked at their original sign-in, so they
   * would always fail the resume check and bounce in a loop (see that
   * ticket for the concrete failure). A valid session cookie is checked
   * FIRST, before the resume cookie is even looked at, and short-circuits
   * straight to Google if present AND its user already has a linked resume
   * -- no resume-cookie requirement at all for this case. A
   * missing/invalid/expired session cookie, or a valid one whose user has
   * zero resumes (ticket 3d76870), falls through to the unchanged
   * resume-gate logic below.
   */
  app.get(GOOGLE_SIGN_IN_PATH, async (request, reply) => {
    let config: GoogleOAuthConfig;
    try {
      config = resolveSignInConfig();
    } catch (err) {
      if (isNotConfigured(err)) {
        return replyNotConfigured(request, reply, err);
      }
      throw err;
    }

    // Ticket 3d76870: the bypass is for signed-in users who already HAVE a
    // resume (the reconnect/re-grant case it exists for). A signed-in user
    // with zero resumes is gated exactly like a new visitor: their only way
    // past requireResume is to upload on the splash page and sign in again,
    // and that upload must be validated here and linked at the callback.
    const sessionUser = await findValidSessionUser(request);
    const requiresGate = sessionUser === null || !(await userHasResume(sessionUser.id));
    if (requiresGate) {
      const resumeToken = request.cookies[RESUME_TOKEN_COOKIE_NAME];
      if (resumeToken === undefined || resumeToken === "") {
        request.log.warn("sign-in was requested with no resume correlation cookie");
        return reply.redirect(buildSignInErrorUrl("resume_required"), 302);
      }
      const pendingResume = await findPendingResumeByCorrelationTokenHash(hashToken(resumeToken));
      if (pendingResume === null) {
        // The cookie is present but matches no row -- garbage, forged, or a
        // token from a resume the OAuth cookie's own TTL outlived. Same
        // outcome as "no cookie at all": the browser has no resume this app
        // can find.
        request.log.warn(
          "sign-in was requested with a resume correlation cookie matching no upload",
        );
        return reply.redirect(buildSignInErrorUrl("resume_required"), 302);
      }
    }

    // Ticket 3d76870: record WHETHER the gate above ran for this attempt, so
    // the callback can tell a resume cookie this gate just validated from a
    // leftover one it never looked at. See SignInMode.
    const state = encodeState(createStateValue(), requiresGate ? "gated" : "session");
    const pkce = createPkcePair();
    const cookieOptions = oauthTransactionCookieOptions();

    // Both values live ONLY in these cookies -- there is no server-side
    // half-transaction table. That is deliberate: the alternative (a DB row
    // per sign-in attempt) buys nothing here, because the browser that
    // comes back has to prove it is the same browser that left, and holding
    // an HttpOnly cookie is exactly that proof. It also means an abandoned
    // attempt leaves no row to clean up.
    reply.setCookie(OAUTH_STATE_COOKIE_NAME, state, cookieOptions);
    reply.setCookie(OAUTH_VERIFIER_COOKIE_NAME, pkce.verifier, cookieOptions);

    const authorizationUrl = buildAuthorizationUrl({
      config,
      state,
      codeChallenge: pkce.challenge,
    });

    return (
      reply
        // Nothing about a sign-in attempt may be cached: the response
        // carries two single-use secrets in Set-Cookie headers.
        .header("cache-control", "no-store")
        .redirect(authorizationUrl, 302)
    );
  });

  /**
   * Where Google sends the browser back. This is the route that actually
   * signs someone in.
   *
   * Every failure path ends in a redirect to the web app's splash page with
   * an `?error=` reason (see SignInErrorReason in ./config.ts) rather than a
   * JSON error body, because the thing on the other end of this request is
   * a browser mid-navigation, not a fetch() call. The reason codes are
   * coarse on purpose: the detail goes to the server log, not into a URL
   * that lands in browser history and any proxy in between.
   */
  app.get<{ Querystring: GoogleCallbackQuery }>(GOOGLE_CALLBACK_PATH, async (request, reply) => {
    // Cleared unconditionally and first: whatever happens below, this
    // attempt is over, and leaving a usable state/verifier pair in the
    // browser would let a failed attempt's cookies be replayed against a
    // later forged callback.
    clearTransactionCookies(reply);
    reply.header("cache-control", "no-store");

    const fail = (reason: SignInErrorReason): FastifyReply =>
      // 302, not 303: the inbound request is already a GET, so there is no
      // method to downgrade.
      reply.redirect(buildSignInErrorUrl(reason), 302);

    // 1. Did Google itself refuse, or did the user say no?
    const googleError = request.query.error;
    if (googleError !== undefined && googleError !== "") {
      // error_description is attacker-influenceable in principle (it
      // arrives in a query string), so it is logged as data and never
      // interpolated into a response.
      request.log.warn(
        { googleError, googleErrorDescription: request.query.error_description },
        "Google returned an error instead of an authorization code",
      );
      // access_denied is RFC 6749 §4.1.2.1's code for "the resource owner
      // denied the request" -- the user clicking Cancel. Not a failure.
      return fail(googleError === "access_denied" ? "sign_in_cancelled" : "sign_in_failed");
    }

    // 2. Is this browser the one that started the attempt?
    const expectedState = request.cookies[OAUTH_STATE_COOKIE_NAME];
    const codeVerifier = request.cookies[OAUTH_VERIFIER_COOKIE_NAME];
    const presentedState = request.query.state;

    if (
      expectedState === undefined ||
      expectedState === "" ||
      codeVerifier === undefined ||
      codeVerifier === ""
    ) {
      // No cookies: the attempt expired (OAUTH_TRANSACTION_TTL_MS), the
      // cookies were cleared, or this callback was reached without going
      // through GET /auth/google at all -- which is also what a forged
      // callback from a third-party page looks like.
      request.log.warn("Google callback arrived without a sign-in attempt cookie");
      return fail("sign_in_expired");
    }

    if (
      presentedState === undefined ||
      presentedState === "" ||
      !secretEquals(presentedState, expectedState)
    ) {
      // THE CSRF check. Without it, an attacker could complete their own
      // authorization at Google and then trick a victim's browser into
      // loading the resulting callback URL, logging the victim into the
      // ATTACKER's account -- after which anything the victim does in
      // "their" account is visible to the attacker. Compared in constant
      // time. Lengths are NOT fixed: each value is a fixed-length base64url
      // random part plus a ".gated" or ".session" suffix (ticket 3d76870),
      // so secretEquals' up-front length check can reveal only which of
      // those two suffixes the expected state carries -- one bit the
      // attacker can already read off the authorization URL -- and nothing
      // about the random part, which is what the check actually protects.
      request.log.warn("Google callback state did not match the sign-in attempt cookie");
      return fail("sign_in_expired");
    }

    // Ticket 3d76870: was the resume gate enforced for THIS attempt? Read
    // from the cookie copy, which after the check above is identical to the
    // presented one. A state with no recognisable mode can only be an
    // attempt started by a build that predates this field (at most
    // OAUTH_TRANSACTION_TTL_MS ago) -- refused as expired, before any
    // outbound call, rather than guessed at: guessing "gated" would
    // reintroduce the leftover-cookie bug, guessing "session" would silently
    // drop a legitimate upload.
    const signInMode = readStateMode(expectedState);
    if (signInMode === null) {
      request.log.warn("Google callback state carried no recognisable sign-in mode");
      return fail("sign_in_expired");
    }
    // The resume cookie, ONLY if this attempt's gate actually validated it.
    // On the "session" path it is treated exactly as if it were absent.
    const rawResumeToken = request.cookies[RESUME_TOKEN_COOKIE_NAME];
    const attemptResumeToken =
      signInMode === "gated" && rawResumeToken !== undefined && rawResumeToken !== ""
        ? rawResumeToken
        : null;
    if (signInMode === "session" && rawResumeToken !== undefined && rawResumeToken !== "") {
      request.log.info(
        "ignoring a resume correlation cookie on an already-signed-in sign-in attempt -- the resume gate was not enforced for it, so it is not this attempt's upload",
      );
    }

    const code = request.query.code;
    if (code === undefined || code === "") {
      request.log.warn("Google callback arrived with neither an error nor a code");
      return fail("sign_in_failed");
    }

    // 3. Configuration. Re-resolved rather than captured at registration
    // time: the credentials may have been set since the server started, and
    // nothing here should hold them in a closure for the process's life.
    let config: GoogleOAuthConfig;
    try {
      config = resolveSignInConfig();
    } catch (err) {
      if (isNotConfigured(err)) {
        return replyNotConfigured(request, reply, err);
      }
      throw err;
    }

    // 4. Redeem the code. This is the first and only outbound call made on
    // behalf of an unauthenticated caller, and it happens only after the
    // state check above has established that this really is a sign-in this
    // app started.
    let tokens: GoogleTokenResponse;
    try {
      tokens = await GoogleTokenResponse.exchangeAuthorizationCode({
        config,
        code,
        codeVerifier,
      });
    } catch (err) {
      if (err instanceof GoogleOAuthError) {
        request.log.error(
          { err: { type: err.name, message: err.message } },
          "could not exchange the Google authorization code for tokens",
        );
        return fail("sign_in_failed");
      }
      throw err;
    }

    // From here on the user HAS granted access, so every failure path also
    // hands the grant back (see abandonGrant) instead of leaving a live
    // mailbox-read permission attached to this app that nothing on our side
    // can use or even see.
    const abandonGrant = async (why: string): Promise<void> => {
      try {
        await revokeGoogleToken(tokens.refreshToken ?? tokens.accessToken);
        request.log.info({ why }, "revoked the Google grant for an abandoned sign-in");
      } catch (err) {
        // Best effort only. The user can always revoke from
        // https://myaccount.google.com/permissions, and failing to revoke
        // must not change what the user sees -- they are already being
        // redirected to an error.
        request.log.warn(
          { why, err: { type: (err as Error).name, message: (err as Error).message } },
          "could not revoke the Google grant for an abandoned sign-in",
        );
      }
    };

    // 5. Who is this? Claims only, read off the ID token that came back in
    // the token response. `tokens` is a GoogleTokenResponse, which only
    // GoogleTokenResponse.exchangeAuthorizationCode can construct -- that
    // is what makes the ID token's provenance (and therefore skipping its
    // signature check) sound; see readVerifiedIdentity's comment.
    let identity: GoogleIdentity;
    try {
      identity = tokens.readVerifiedIdentity(config.clientId);
    } catch (err) {
      if (err instanceof GoogleIdentityError) {
        request.log.error(
          { err: { type: err.name, message: err.message } },
          "Google's id_token did not carry a usable, verified identity",
        );
        await abandonGrant(err.name);
        return fail(
          err instanceof GoogleEmailUnverifiedError ? "email_unverified" : "sign_in_failed",
        );
      }
      throw err;
    }

    const scopes = grantedScopes(tokens.scope);
    const gmailGranted = scopes.includes(GMAIL_READONLY_SCOPE);

    // Set as the very first thing inside the try block below, so that
    // reaching the code AFTER that try/catch (which only happens when the
    // try did not throw) guarantees this is assigned -- see the non-null
    // assertion on it below for why that's sound.
    let signedInUserId: string | undefined;

    try {
      // 6. The account. findOrCreateUserByEmail is reused exactly as the
      // magic-link flow used it -- Google's VERIFIED email claim slots into
      // the same place the emailed address did, and normalisation lives in
      // that one function.
      //
      // Ticket 8749d39 (review round 1): find-or-CREATE is only safe to run
      // unconditionally when the only way to reach this callback at all was
      // GET /auth/google's resume gate (95e99a7) -- which guaranteed that
      // ANY brand-new account created here had a pending resume waiting to
      // be linked a few lines down. That stopped being true the moment this
      // ticket let an already-signed-in session skip that gate: a signed-in
      // user who picks a DIFFERENT Google account on the consent screen
      // (an ordinary misclick, not a crafted request) now reaches this
      // exact line with a verified identity for an email this app has never
      // seen and no resume cookie to go with it. find-or-create would
      // happily create a fresh, resume-less account for that other address
      // and sign the original user into it instead of themselves -- the
      // very "no account without a resume" invariant 95e99a7 exists to
      // guarantee, defeated through a normal UI click.
      //
      // So: look up by email first, WITHOUT creating. An existing account
      // (the ordinary returning-user and reconnect/re-grant cases, exactly
      // what this ticket is for) is used as-is, no resume involved. Only
      // when no account exists yet is a resume checked for -- the same
      // "matches a pending, unlinked upload" check GET /auth/google itself
      // runs -- and a new account is created ONLY if that check passes.
      // Anything else (no account, no resume) is refused here exactly like
      // a genuinely new, no-resume visitor already is, rather than handed a
      // new account.
      //
      // Ticket 3d76870: "a resume" here means THIS attempt's resume
      // (attemptResumeToken), never a leftover cookie on the "session"
      // path. Otherwise the wrong-account misclick above, landing on a
      // brand-new address while some unrelated abandoned upload's cookie
      // sits in the browser, would mint an account for that address on the
      // strength of an upload nobody made for it.
      const existingUser = await findUserByEmail(identity.email);
      if (existingUser === null) {
        const pendingResume =
          attemptResumeToken !== null
            ? await findPendingResumeByCorrelationTokenHash(hashToken(attemptResumeToken))
            : null;
        if (pendingResume === null) {
          request.log.warn(
            { email: identity.email },
            "Google callback resolved to an email with no existing account and no resume linked for this attempt -- refusing to create a new account",
          );
          await abandonGrant("no_account_no_resume");
          return fail("resume_required");
        }
      }
      const user = existingUser ?? (await findOrCreateUserByEmail(identity.email));
      signedInUserId = user.id;

      // 7. The grant. Tokens are encrypted inside this call; no plaintext
      // token is ever handed to the database layer as a storable value.
      await upsertGoogleOAuthToken({
        userId: user.id,
        googleSubject: identity.subject,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessTokenExpiresAt:
          tokens.expiresInSeconds === null
            ? null
            : new Date(Date.now() + tokens.expiresInSeconds * 1000),
        scope: tokens.scope,
      });

      // 7.5. The resume (ticket 95e99a7). GET /auth/google above already
      // required a resume correlation cookie matching a pending upload
      // before it would even redirect to Google, so the cookie is expected
      // to still be here and still match -- but re-checked for real rather
      // than assumed, since several minutes of user time (reading a
      // consent screen, maybe signing into Google itself) separate that
      // check from this one. A miss here is NOT treated as a sign-in
      // failure: it does not undo anything already done above, because the
      // dashboard's own gate (requireResume, src/resumes/routes.ts) runs a
      // fresh "does this user have a resume" check on every request
      // regardless of how a resume did or didn't get linked here, and will
      // catch it. The miss is still logged, since it should be rare given
      // GET /auth/google's own check moments earlier.
      //
      // Ticket 3d76870: only on the "gated" path (see SignInMode). There,
      // the cookie is linked regardless of how many resumes the account
      // already has -- a returning user whose session lapsed had to upload
      // again to get past the gate, and that upload is theirs. On the
      // "session" path the gate never ran, so attemptResumeToken is null and
      // any resume cookie in the browser is left alone: not linked, and not
      // cleared either, since it was never this attempt's to consume.
      if (attemptResumeToken !== null) {
        const linkedResumeId = await linkPendingResumeToUser(
          hashToken(attemptResumeToken),
          user.id,
        );
        if (linkedResumeId === null) {
          request.log.warn(
            { userId: user.id },
            "signed in with no resume linked -- the resume correlation cookie matched no pending upload at callback time",
          );
        } else {
          // Title suggestions (ticket c025609). Started here, and only
          // here: this is the first point the upload belongs to a real,
          // Google-authenticated user, and linkPendingResumeToUser returns
          // an id for a given resume at most once, so a replayed or retried
          // callback cannot trigger a second paid call. Not awaited --
          // sign-in neither waits for nor can fail because of it.
          options.resumeAnalysis.schedule(linkedResumeId);
        }
        // Consumed either way: a resume cookie has no further use once this
        // sign-in attempt has resolved one way or the other.
        reply.clearCookie(RESUME_TOKEN_COOKIE_NAME, { path: "/" });
      } else if (signInMode === "gated") {
        request.log.warn(
          { userId: user.id },
          "signed in with no resume correlation cookie present at callback time",
        );
      }

      // 8. The session, through the unchanged session-creation path.
      await startSession(reply, user.id);

      request.log.info(
        {
          userId: user.id,
          gmailReadonlyGranted: gmailGranted,
          refreshTokenStored: tokens.refreshToken !== null,
        },
        "signed in with Google",
      );
    } catch (err) {
      // A storage failure after a successful exchange: the user consented
      // and we cannot keep it. Hand the grant back rather than silently
      // holding permissions we did not record.
      request.log.error(
        { err: { type: (err as Error).name, message: (err as Error).message } },
        "could not complete Google sign-in after a successful token exchange",
      );
      await abandonGrant("storage_failed");
      return fail("sign_in_failed");
    }

    // Non-null assertion is sound: the try block above sets this as its
    // very first statement, and reaching this line means that try did not
    // throw (every throwing path returns from inside the catch above).
    const userId = signedInUserId as string;

    // 9. Where to land (ticket b2c6b89). findSearchPreferences(userId)
    // returns null specifically when no search_preferences row has ever
    // been written for this user (see that function's own doc comment) --
    // a fresh sign-in with no saved preferences yet goes to /preferences
    // instead of straight to a dashboard with nothing configured. This
    // mirrors the same check apps/web's SplashPage runs on mount via
    // GET /auth/session for a user who navigates to "/" after already
    // being signed in.
    //
    // DELIBERATELY ITS OWN try/catch, separate from the storage one above
    // (adversarial review finding on this ticket): by this point the
    // session cookie has already been set and the Google grant already
    // stored successfully. Folding this lookup into the storage try would
    // mean a transient DB hiccup on THIS query alone -- after everything
    // that actually matters already succeeded -- triggers abandonGrant()
    // (revoking the just-stored grant) and redirects to an error page,
    // while the already-set session cookie still goes out on that same
    // response. The user would land signed in, with Gmail access just
    // revoked out from under them, and no explanation on screen (worse
    // still with SplashPage's own mount-time redirect, ticket b2c6b89:
    // landing on "/?error=sign_in_failed" with a valid session and a
    // linked resume immediately bounces onward before the error banner is
    // ever seen). A failure here is a lookup failure, not a sign-in
    // failure, and it falls back to the dashboard -- which already runs
    // its own access checks on every load -- rather than undoing anything.
    let landingUrl = buildDashboardUrl();
    try {
      const preferences = await findSearchPreferences(userId);
      landingUrl = preferences === null ? buildPreferencesUrl() : buildDashboardUrl();
    } catch (err) {
      request.log.error(
        { err: { type: (err as Error).name, message: (err as Error).message }, userId },
        "could not check saved search preferences after an otherwise-successful Google sign-in -- defaulting to the dashboard",
      );
    }

    // 302, not 303: the inbound request is a GET already.
    return reply.redirect(landingUrl, 302);
  });

  /**
   * Who am I. Exists both because the web app needs it to decide whether to
   * show a signed-in shell, and because it is the smallest honest exercise
   * of requireSession -- the guard is covered by tests through a real
   * route rather than only in isolation.
   *
   * `gmail` reports whether the stored grant can actually read mail. It is
   * here rather than on a route of its own because every caller that wants
   * it already calls this, and because it is the honest answer to "am I
   * signed in": with Google-only sign-in, a session whose grant no longer
   * includes gmail.readonly is signed in but cannot do the one thing this
   * app is for.
   *
   * `hasResume` and `preferencesConfigured` (ticket b2c6b89) exist so
   * apps/web's SplashPage can run the exact same landing-page decision
   * tree as the OAuth callback (see that route above) for a signed-in user
   * who navigates to "/" directly instead of just finishing sign-in --
   * both places have to agree, so both are driven off the same two
   * queries. `hasResume` reuses userHasResume, the same check
   * requireResume runs on every gated request (src/resumes/routes.ts).
   * `preferencesConfigured` is `findSearchPreferences(userId) !== null`,
   * NOT a check of that row's field contents -- see that query's own doc
   * comment for why "never saved" and "saved all-empty" are deliberately
   * different things at this layer, unlike at GET /preferences' route
   * layer.
   */
  app.get("/auth/session", { preHandler: requireSession }, async (request) => {
    // Non-null assertion is sound: requireSession either set authUser or
    // already replied 401, in which case this handler never runs.
    const user = request.authUser as NonNullable<typeof request.authUser>;
    const [connection, hasResume, preferences] = await Promise.all([
      findGoogleConnection(user.id),
      userHasResume(user.id),
      findSearchPreferences(user.id),
    ]);

    return {
      user: { id: user.id, email: user.email },
      gmail: {
        connected: connection !== null,
        // Reported separately from `connected` because they genuinely
        // differ: a user can grant identity and untick Gmail on Google's
        // consent screen, which is a connection that cannot read mail.
        readonlyGranted:
          connection !== null && grantedScopes(connection.scope).includes(GMAIL_READONLY_SCOPE),
      },
      hasResume,
      preferencesConfigured: preferences !== null,
    };
  });

  /**
   * Disconnects Gmail: revokes the grant at Google and forgets the stored
   * tokens.
   *
   * WHAT THIS DELIBERATELY DOES NOT DO is end the session. Since sign-in
   * and Gmail access are now the same grant, "disconnect" could plausibly
   * mean "sign me out too", and the ticket flagged the interaction. The
   * choice made here, and the reasoning:
   *
   *  * The user's DATA -- their applications and status history -- lives in
   *    this app's Postgres, not in Google. Revoking the Google grant
   *    destroys none of it.
   *  * So ending the session would be gratuitous: it would throw the user
   *    out of a page full of their own data to prove a point about a
   *    permission.
   *  * And it would not even be a lockout, because signing in again is
   *    always available -- Google will simply ask for consent again. That
   *    is the honest shape of "disconnect" here: tracking stops until you
   *    reconnect, and nothing else changes.
   *
   * This is a product decision with a defensible engineering default, NOT a
   * fact: if Nicole wants disconnect to mean "sign out as well", or to be
   * worded as "stop tracking my mail", that is a one-line change here plus
   * copy. Flagged to the PM in this ticket's report.
   *
   * CSRF: the session cookie is SameSite=Lax (./config.ts), so a browser
   * will not attach it to a cross-site POST, which is already the defence.
   * The Sec-Fetch-Site check below is defence in depth against that
   * reasoning being wrong somewhere -- it costs one header comparison, and
   * clients that send no such header are left alone.
   */
  app.post("/auth/google/disconnect", { preHandler: requireSession }, async (request, reply) => {
    if (request.headers["sec-fetch-site"] === "cross-site") {
      return reply
        .code(403)
        .send({ error: "cross_site_blocked", message: "This action must start from this site." });
    }

    const user = request.authUser as NonNullable<typeof request.authUser>;

    let tokens: Awaited<ReturnType<typeof readGoogleTokens>>;
    try {
      tokens = await readGoogleTokens(user.id);
    } catch (err) {
      if (
        err instanceof SecretDecryptionError ||
        err instanceof SecretEncryptionNotConfiguredError
      ) {
        // The row exists but cannot be opened -- a rotated or wrong
        // SECRET_ENCRYPTION_KEY. We cannot revoke what we cannot read, but
        // the user asked us to stop holding it, so the row goes anyway and
        // the response says plainly that Google was not told.
        request.log.error(
          { err: { type: err.name, message: err.message }, userId: user.id },
          "stored Google tokens could not be decrypted, deleting them without revoking",
        );
        await deleteGoogleOAuthToken(user.id);
        return reply.code(200).send({
          status: "disconnected",
          revokedAtGoogle: false,
          message:
            "Gmail is disconnected here, but we could not tell Google to revoke it. Remove this app's access at https://myaccount.google.com/permissions.",
        });
      }
      throw err;
    }

    if (tokens === null) {
      // Idempotent: disconnecting something already disconnected is a
      // success, not a 404. The web app can call this without first
      // checking.
      return reply.code(200).send({ status: "not_connected", revokedAtGoogle: false });
    }

    // The refresh token when there is one: revoking it revokes the whole
    // grant, access tokens included. Revoking only the access token would
    // leave the long-lived credential alive.
    let revokedAtGoogle = false;
    try {
      revokedAtGoogle = await revokeGoogleToken(tokens.refreshToken ?? tokens.accessToken);
    } catch (err) {
      request.log.error(
        { err: { type: (err as Error).name, message: (err as Error).message }, userId: user.id },
        "Google refused or could not be reached for a token revocation",
      );
    }

    // Deleted even when the revoke failed, and this ordering is deliberate.
    // The alternative -- keep the row so the revoke can be retried -- means
    // continuing to hold a mailbox credential the user has explicitly asked
    // us to drop, which is the worse of the two failures. The response says
    // truthfully that Google was not told, and points at the page where the
    // user can finish the job.
    await deleteGoogleOAuthToken(user.id);

    return reply.code(200).send(
      revokedAtGoogle
        ? { status: "disconnected", revokedAtGoogle: true }
        : {
            status: "disconnected",
            revokedAtGoogle: false,
            message:
              "Gmail is disconnected here, but Google did not confirm the revocation. Remove this app's access at https://myaccount.google.com/permissions.",
          },
    );
  });

  /**
   * Sign out. Included with sign-in rather than deferred because
   * server-side revocation is the stated reason this app uses sessions
   * instead of JWTs (see ./session.ts) -- shipping the session without the
   * one route that revokes it would leave that reasoning unimplemented and
   * give a user whose device is lost no way to invalidate anything.
   *
   * Signing out does NOT touch the Google grant: the stored tokens stay, so
   * signing back in does not have to re-ask for mailbox access, and the
   * tracker keeps working while the user is away. Dropping the grant is
   * what POST /auth/google/disconnect is for.
   *
   * Unguarded on purpose: signing out with an already-invalid cookie should
   * clear the cookie and report success, not 401.
   */
  app.post("/auth/sign-out", async (request, reply) => {
    await endSession(request, reply);
    return reply.code(204).send();
  });
}
