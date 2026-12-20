import { readGoogleTokens, updateGoogleAccessToken } from "../../db/queries.js";
import type { GoogleOAuthConfig } from "./config.js";
import { GoogleReauthRequiredError, exchangeRefreshToken } from "./oauth.js";

/**
 * "Give me a usable Google access token for this user", for every caller
 * that needs to talk to a Google API on a user's behalf.
 *
 * Google's access tokens last about an hour. Sign-in stores one, and until
 * this module existed nothing ever exchanged the refresh token stored next
 * to it -- so any Gmail call made more than an hour after a sign-in would
 * have got a 401, and the symptom ("sync works right after I sign in and
 * then stops") would have looked like a Gmail bug rather than a missing
 * function. Ticket fe288d1.
 *
 * Three things here are load-bearing and easy to get subtly wrong, so each
 * is spelled out at its implementation below: the expiry skew, the
 * single-flight guard, and the transient/permanent split on failures.
 */

/**
 * How close to expiry a cached token has to be before it is refreshed
 * instead of reused.
 *
 * Not zero, because zero means handing out a token with milliseconds left on
 * it: the check and the Google API call it feeds are separated by a database
 * read, a process scheduler and a network round trip, so a token that is
 * valid at the check can easily be dead by the time Gmail sees it. That
 * failure is a 401 on a perfectly healthy grant, and it is intermittent,
 * which is the worst shape a bug can have.
 *
 * Not large either: every second of skew is a second of a perfectly good
 * token thrown away, and a generous skew on a one-hour token is just a
 * standing tax on every caller. 60s is comfortably longer than any request
 * this app makes and about 1.7% of a token's life.
 */
const EXPIRY_SKEW_MS = 60_000;

/**
 * The longest lifetime this module will BELIEVE for an access token,
 * whatever `expires_in` says.
 *
 * Google issues one-hour tokens (3599s) and nothing longer, so a value above
 * this is not a longer-lived token: it is a malformed response. Taken at
 * face value it would be the worst kind of failure -- the dead token stays
 * "valid" in the row until the user signs in again, every Gmail call 401s
 * for that whole time, and there is no code path that re-examines it.
 * Clamping costs nothing when Google is behaving (3599 < 3600) and turns
 * that permanent outage into at most one wasted hour. Found in review of
 * ticket fe288d1.
 */
const MAX_TOKEN_LIFETIME_SECONDS = 3600;

/**
 * Refreshes in flight, keyed by user id.
 *
 * THE CONCURRENCY GUARD. Two Gmail calls for the same user arriving at the
 * same moment -- the status sync and a dashboard request, say -- both find
 * the same expired token, and without this both POST to Google's token
 * endpoint and both write their result back. Nothing crashes; what happens
 * is worse than a crash: two valid-but-different access tokens are written
 * over each other in an order nobody controls, so the row ends up holding
 * whichever one lost the race, with whichever expiry came with it. The
 * second exchange is also pure waste against a rate-limited endpoint.
 *
 * So the whole read-check-refresh-store sequence is deduplicated per user,
 * not merely the HTTP call: deduplicating only the exchange would still let
 * both callers decide independently to refresh, which is the same race one
 * layer down. A second caller arriving while a refresh is in flight awaits
 * the first one's promise and receives the same token.
 *
 * Keyed by user so that two DIFFERENT users never wait on each other -- this
 * is a multi-user app, and a global lock here would serialise every Gmail
 * caller in the process behind one slow refresh.
 *
 * SCOPE OF THIS GUARD, stated honestly: it is per PROCESS. Two API instances,
 * or the API and a separate worker, can still refresh the same user
 * concurrently, and no in-memory map can fix that. That residue is benign,
 * which is why it is not worth a database lock today: Google does not
 * invalidate a refresh token on use and does not revoke previously issued
 * access tokens when it issues another, so both exchanges return working
 * tokens, the write is a single UPDATE statement (never a read-modify-write),
 * and the loser of the race has simply stored a token that works for an hour
 * from its own issue time. The failure mode this map removes -- a torn,
 * mismatched token/expiry pair -- cannot happen either way; what it removes
 * in practice is wasted exchanges. If this app ever runs many API processes,
 * the fix is an advisory lock in this same function, not a bigger map.
 */
const refreshesInFlight = new Map<string, Promise<string>>();

export interface GoogleAccessTokenInput {
  userId: string;
  /**
   * The OAuth client credentials, from readGoogleOAuthConfig(). Passed in
   * rather than read here, so this module -- like the rest of
   * src/integrations/google -- touches no environment at import time and a
   * server with no Google credentials still boots. See ./config.ts.
   */
  config: GoogleOAuthConfig;
}

/**
 * Returns a Google access token for this user that is good for at least the
 * next minute, refreshing it first if it is not.
 *
 * Reuses the stored token without any network call when it has life left in
 * it. Exchanges the stored refresh token when it does not, persists the
 * result, and returns it. Concurrent calls for one user share a single
 * exchange.
 *
 * THROWS, and the difference matters to every caller:
 *
 *  * GoogleReauthRequiredError (`requiresReauth === true`) -- the grant
 *    cannot produce a token and never will again: Google rejected the
 *    refresh token (`invalid_grant`, i.e. the user revoked access or Google
 *    invalidated it), there is no grant stored, or there is one with no
 *    refresh token in it. Do NOT retry any of these; the user has to
 *    reconnect their Google account.
 *  * GoogleOAuthError (`requiresReauth === false`) -- Google could not be
 *    reached, timed out, answered 5xx, or answered something unparseable.
 *    Retrying later is reasonable and the user needs to be told nothing.
 *  * SecretDecryptionError (from src/crypto/secrets.ts) -- the stored
 *    envelope will not open, i.e. SECRET_ENCRYPTION_KEY has changed. That is
 *    an operator problem, deliberately not dressed up as either of the above.
 *
 * No token value appears in any of those messages; see oauth.ts.
 */
export async function getGoogleAccessToken(input: GoogleAccessTokenInput): Promise<string> {
  const joined = refreshesInFlight.get(input.userId);
  if (joined !== undefined) {
    return await joined;
  }

  // The entry has to be registered SYNCHRONOUSLY with starting the work:
  // resolveAccessToken() runs up to its first await and returns a pending
  // promise, and nothing else can interleave before the set() below, so a
  // second caller in the same tick cannot miss it. Cleanup hangs off the
  // promise rather than off this caller's finally, so the entry is removed
  // exactly once no matter who awaits it or how it settles.
  const pending = resolveAccessToken(input).finally(() => {
    refreshesInFlight.delete(input.userId);
  });
  refreshesInFlight.set(input.userId, pending);
  return await pending;
}

async function resolveAccessToken(input: GoogleAccessTokenInput): Promise<string> {
  const stored = await readGoogleTokens(input.userId);
  if (stored === null) {
    throw new GoogleReauthRequiredError(
      "no_grant",
      "There is no stored Google grant for this user, so there is no access token to refresh -- they have to connect their Google account.",
    );
  }

  // A null expiry means Google never told us when the token dies (expires_in
  // is optional in RFC 6749 §5.1), so it is treated as already expired: a
  // wasted refresh is cheap, a 401 in the middle of a sync is not. In
  // practice Google always sends expires_in, so this branch costs nothing
  // real; if it ever started firing, the symptom would be one exchange per
  // call rather than a broken feature.
  if (
    stored.accessTokenExpiresAt !== null &&
    stored.accessTokenExpiresAt.getTime() - Date.now() > EXPIRY_SKEW_MS
  ) {
    return stored.accessToken;
  }

  if (stored.refreshToken === null) {
    throw new GoogleReauthRequiredError(
      "no_refresh_token",
      "This user's Google grant has no refresh token stored, so their expired access token cannot be renewed -- they have to grant access again.",
    );
  }

  const refreshed = await exchangeRefreshToken({
    config: input.config,
    refreshToken: stored.refreshToken,
  });

  // Computed from OUR clock at the moment the response arrived, not from any
  // absolute time in it: expires_in is a duration, and the only correct
  // reading of it is "from now". Clamped -- see MAX_TOKEN_LIFETIME_SECONDS.
  const expiresAt =
    refreshed.expiresInSeconds === null
      ? null
      : new Date(
          Date.now() + Math.min(refreshed.expiresInSeconds, MAX_TOKEN_LIFETIME_SECONDS) * 1000,
        );

  const updated = await updateGoogleAccessToken({
    userId: input.userId,
    accessToken: refreshed.accessToken,
    accessTokenExpiresAt: expiresAt,
    refreshToken: refreshed.refreshToken,
  });
  if (updated === null) {
    // The row was deleted while this exchange was in flight -- the user
    // disconnected Gmail. updateGoogleAccessToken deliberately does not
    // recreate it (see that function), and returning the token anyway would
    // hand a caller a live credential for a grant the user has just revoked.
    throw new GoogleReauthRequiredError(
      "no_grant",
      "This user's Google grant was disconnected while their access token was being refreshed, so the refreshed token was discarded.",
    );
  }

  return refreshed.accessToken;
}
