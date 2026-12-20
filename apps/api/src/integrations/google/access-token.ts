import { readGoogleTokens, updateGoogleAccessToken } from "../../db/queries.js";
import type { GoogleOAuthConfig } from "./config.js";
import { GoogleReauthRequiredError, exchangeRefreshToken } from "./oauth.js";
import { MAX_TOKEN_LIFETIME_SECONDS, clampExpiresInSeconds } from "./token-lifetime.js";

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
 * Four things here are load-bearing and easy to get subtly wrong, so each
 * is spelled out at its implementation below: the expiry skew, the
 * single-flight guard, the transient/permanent split on failures, and the
 * forced refresh a rejected token asks for (`rejectedAccessToken`, ticket
 * 881ceef).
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
 * Forced refreshes (`rejectedAccessToken`) go through this SAME map rather
 * than around it. That is the whole of ticket 881ceef's first hard part: the
 * obvious implementation of "ignore the cache and exchange" also ignores the
 * dedup, so a 401 arriving while a scheduled refresh is parked at Google
 * would start a second exchange and overwrite its result. A forced caller
 * joins like any other and, in the common case, the refresh it joined is
 * exactly the one it wanted.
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
  /**
   * THE FORCED-REFRESH SIGNAL: the exact access-token value a Google API
   * has just rejected.
   *
   * Set it when a Gmail (or any other Google) call answered 401 using a
   * token this function handed out. It means "the token I used is dead,
   * whatever its stored expiry claims", and it makes this function exchange
   * instead of handing the same dead token back for the rest of its nominal
   * hour. Without it, a user who revokes access in their Google account
   * mid-lifetime gets up to an hour of 401s that no code path re-examines,
   * and `GoogleReauthRequiredError` -- the one signal that means "show this
   * user a re-consent path" -- does not appear until the next scheduled
   * refresh. Ticket 881ceef.
   *
   * WHY THE TOKEN VALUE AND NOT A BOOLEAN `force: true`. The value says
   * WHICH token was rejected, and that is the only thing that separates
   * "nothing has changed since, so exchange" from "someone already
   * exchanged while my request was failing, so take what is stored now".
   * One revocation 401s every Gmail call in flight at once, so the forced
   * calls arrive in a burst; with a boolean, every one of them that arrived
   * after the first refresh landed would start another exchange against a
   * rate-limited endpoint, and a 401 storm would become a refresh storm.
   * Comparing the rejected value with the stored one answers "has a refresh
   * happened since the token I used was issued?" with no flag to reset, no
   * clock, and no extra state -- the stored value IS the generation marker,
   * and the caller already holds its own copy because it just used it.
   *
   * It is compared and nothing else: never logged, never put in a message,
   * never sent anywhere. Asserted in test/google-token-refresh.test.ts.
   *
   * A caller should retry a 401 at most ONCE with this set. If the freshly
   * exchanged token is rejected too, the cause is not token age (a missing
   * scope, say), and retrying further would exchange on every attempt.
   */
  rejectedAccessToken?: string;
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
 * Pass `rejectedAccessToken` to say "the token I just used was rejected,
 * get me a new one" -- see that field. It skips the cache for the token it
 * names, and only for that one: a forced call naming a token that has
 * already been superseded gets the stored replacement with no exchange.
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
  const token = await joinOrStartResolution(input);
  if (input.rejectedAccessToken === undefined || token !== input.rejectedAccessToken) {
    return token;
  }

  // A FORCED caller got its own dead token back, which means the resolution
  // it joined was not a refresh at all: a plain caller was already in flight
  // on a token that still looked fresh, so its resolution was a cache read,
  // and it handed back the very value Gmail has just rejected. Joining was
  // still right -- the alternative is racing it -- but it did not help, so
  // this pass forces the exchange.
  //
  // Exactly one more pass, and it cannot loop: by now there is no entry left
  // for the resolution just awaited (its cleanup runs before it settles), so
  // this call starts its own, which carries `rejectedAccessToken` and must
  // therefore exchange. In the only other case -- something else registered
  // an entry in between -- that entry is newer than the 401 and is joined on
  // its merits, and whatever it returns is returned.
  return await joinOrStartResolution(input);
}

/**
 * Awaits the refresh already running for this user, or starts one.
 *
 * NOT async, and that is the single-flight guard rather than an accident of
 * style: the get() and the set() below have to happen in one synchronous
 * run, because resolveAccessToken() returns a pending promise at its first
 * await and nothing else can interleave before the set(), so a second caller
 * in the same tick cannot miss the entry. An `await` anywhere between them
 * would reopen exactly the window the map exists to close.
 *
 * Cleanup hangs off the promise rather than off any caller's finally, so the
 * entry is removed exactly once no matter who awaits it or how it settles --
 * and always before the promise the callers are awaiting settles, which is
 * what lets getGoogleAccessToken's second pass start a fresh resolution
 * instead of rejoining the one it has just seen through.
 */
function joinOrStartResolution(input: GoogleAccessTokenInput): Promise<string> {
  const joined = refreshesInFlight.get(input.userId);
  if (joined !== undefined) {
    return joined;
  }

  const pending = resolveAccessToken(input).finally(() => {
    refreshesInFlight.delete(input.userId);
  });
  refreshesInFlight.set(input.userId, pending);
  return pending;
}

async function resolveAccessToken(input: GoogleAccessTokenInput): Promise<string> {
  const stored = await readGoogleTokens(input.userId);
  if (stored === null) {
    throw new GoogleReauthRequiredError(
      "no_grant",
      "There is no stored Google grant for this user, so there is no access token to refresh -- they have to connect their Google account.",
    );
  }

  // THE 401 GUARD, and the reason a 401 storm cannot become a refresh storm
  // (ticket 881ceef's second hard part).
  //
  // A rejected token suppresses the cache only while the row still holds
  // that same token. If it holds a different one, a refresh has already
  // happened SINCE the rejected token was issued -- by the scheduled path or
  // by whichever 401 got here first -- and the correct answer is that newer
  // token, with no second exchange. One revocation rejects every Gmail call
  // in flight, so this branch is what the rest of that burst lands on.
  //
  // Stated as a comparison rather than a "refresh happened" flag because a
  // flag cannot order the refresh against the token the caller actually
  // used: a refresh that finished BEFORE this caller's token was issued must
  // not satisfy it, and one that finished after must. The stored value
  // answers both at once, needs no reset, and stays correct across restarts.
  const storedTokenWasRejected =
    input.rejectedAccessToken !== undefined && stored.accessToken === input.rejectedAccessToken;

  // A null expiry means Google never told us when the token dies (expires_in
  // is optional in RFC 6749 §5.1), so it is treated as already expired: a
  // wasted refresh is cheap, a 401 in the middle of a sync is not. In
  // practice Google always sends expires_in, so this branch costs nothing
  // real; if it ever started firing, the symptom would be one exchange per
  // call rather than a broken feature.
  if (
    !storedTokenWasRejected &&
    stored.accessTokenExpiresAt !== null &&
    stored.accessTokenExpiresAt.getTime() - Date.now() > EXPIRY_SKEW_MS
  ) {
    return stored.accessToken;
  }

  // Reached by a forced caller too, and deliberately: a grant with no
  // refresh token can serve its cached token until it dies (see the test
  // that insists on that), but once Google has rejected that token there is
  // nothing left to renew it with, and re-consent is the only way out. The
  // answer is the typed error, not the dead token.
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
  // reading of it is "from now". Clamped to both a floor (Math.max with 0)
  // and ceiling (Math.min with MAX_TOKEN_LIFETIME_SECONDS).
  const expiresAt =
    refreshed.expiresInSeconds === null
      ? null
      : new Date(Date.now() + clampExpiresInSeconds(refreshed.expiresInSeconds) * 1000);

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
