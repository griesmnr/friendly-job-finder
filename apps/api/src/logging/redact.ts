/**
 * Query-string redaction for anything that reaches a log.
 *
 * This exists because of one specific, easy-to-miss leak: a credential that
 * has no choice but to travel in a URL, in a request Fastify logs by
 * default. Fastify's request logging writes `req.url` verbatim, query
 * string included, so without this every such request prints a live
 * credential into stdout -- which in any real deployment means a log
 * aggregator, a retained file, and anyone with read access to either.
 *
 * Today that credential is the OAuth AUTHORIZATION CODE on GET
 * /auth/google/callback. It is short-lived and single-use, but while it
 * lives it is redeemable: anyone holding it, together with this app's
 * client id and secret, can exchange it for an access token and a
 * long-lived refresh token for that user's mailbox. (It is also bound to a
 * PKCE verifier that lives only in the user's cookie, so a logged code
 * alone is not sufficient -- but "not sufficient on its own" is not a
 * reason to print a credential.) The same reasoning previously applied to
 * the emailed sign-in token this replaced.
 *
 * Applied as the `req` log serializer in buildApp(), so it covers request
 * logs, response logs and error logs for every route at once -- present and
 * future -- rather than relying on each new route to remember.
 *
 * NOTE what this does NOT cover: anything logged outside `req.url`. Keeping
 * tokens out of error messages and log fields is a separate discipline
 * enforced at the places that build them -- see describeOAuthError in
 * src/integrations/google/oauth.ts, which extracts only the two standard
 * OAuth error fields rather than echoing a request or response body.
 */

/**
 * Parameter names whose values must never be logged.
 *
 * Matched case-insensitively. Kept deliberately broader than the routes
 * that exist: `code` and `state` are what the OAuth callback carries, the
 * rest are the names a future route is likely to reach for, so adding one
 * of them later cannot quietly reintroduce the leak.
 *
 * `state` is included even though it is a CSRF nonce rather than a bearer
 * credential. It is compared against an HttpOnly cookie, so knowing it
 * grants nothing on its own -- but it is also of no diagnostic value in a
 * log line, and redacting it costs nothing.
 */
export const SENSITIVE_QUERY_PARAMS: readonly string[] = [
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "code",
  "code_verifier",
  "state",
  "secret",
  "client_secret",
  "password",
  "api_key",
  "apikey",
];

const REDACTED = "REDACTED";

/**
 * Returns `url` with the value of any sensitive query parameter replaced.
 *
 * The path is left intact (it is the useful part of a log line) and the
 * parameter NAMES are left intact, so a log still shows that a token was
 * presented -- only the value is gone.
 */
export function redactSensitiveQuery(url: string): string {
  const queryStart = url.indexOf("?");
  if (queryStart === -1) {
    return url;
  }

  const path = url.slice(0, queryStart);
  const query = url.slice(queryStart + 1);

  // Hand-split on & and = rather than URLSearchParams: round-tripping
  // through URLSearchParams re-encodes every other parameter in the line
  // (and drops a trailing "?"), which makes logs disagree with the URL that
  // was actually requested. Splitting touches only the values we replace.
  const redacted = query
    .split("&")
    .map((pair) => {
      if (pair === "") {
        return pair;
      }
      const separator = pair.indexOf("=");
      const name = separator === -1 ? pair : pair.slice(0, separator);
      const isSensitive = SENSITIVE_QUERY_PARAMS.includes(
        decodeQueryName(name).toLowerCase().trim(),
      );
      if (!isSensitive) {
        return pair;
      }
      return `${name}=${REDACTED}`;
    })
    .join("&");

  return `${path}?${redacted}`;
}

/**
 * Percent-decodes a parameter NAME for comparison only (the output is never
 * logged), so that `%74oken=...` is recognised as `token`. Malformed
 * encodings fall back to the raw name instead of throwing -- a log
 * serializer that can throw would take down request logging.
 */
function decodeQueryName(name: string): string {
  try {
    return decodeURIComponent(name.replace(/\+/g, " "));
  } catch {
    return name;
  }
}
