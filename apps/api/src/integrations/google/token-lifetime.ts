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
export const MAX_TOKEN_LIFETIME_SECONDS = 3600;

/**
 * Clamps an `expires_in` value from Google's token response to a safe range.
 *
 * Both bounds matter:
 * - Floor (Math.max with 0): Protects against finite huge NEGATIVE values,
 *   which pass Number.isFinite but would produce an Invalid Date and a raw
 *   pg error.
 * - Ceiling (Math.min with MAX_TOKEN_LIFETIME_SECONDS): Protects against
 *   bogus large values that would make a dead token look valid until the
 *   next sign-in.
 *
 * Non-finite values are passed through unchanged so the caller can handle
 * them (they become null expiry).
 *
 * @param expiresInSeconds The `expires_in` value from Google, potentially
 *   any number or non-finite value
 * @returns The clamped value, or the same value if non-finite
 */
export function clampExpiresInSeconds(expiresInSeconds: number): number {
  // Preserve non-finite values: they are handled by the caller as null expiry
  if (!Number.isFinite(expiresInSeconds)) {
    return expiresInSeconds;
  }

  // Apply both floor and ceiling
  return Math.min(Math.max(expiresInSeconds, 0), MAX_TOKEN_LIFETIME_SECONDS);
}
