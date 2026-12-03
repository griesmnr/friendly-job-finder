/**
 * Query-string redaction for anything that reaches a log.
 *
 * This exists because of one specific, easy-to-miss leak. A magic-link
 * token has to travel in a URL -- it arrives as a link someone clicks in an
 * email, so there is nowhere else to put it -- and Fastify's request
 * logging writes `req.url` verbatim, query string included. With default
 * logging, every single sign-in would therefore print a live, unspent
 * credential into stdout, which in any real deployment means a log
 * aggregator, a retained file, and anyone with read access to either. The
 * token is hashed in the database precisely so that storage reads are
 * worthless; leaving the raw value in the logs would hand back exactly what
 * the hashing was protecting.
 *
 * Applied as the `req` log serializer in buildApp(), so it covers request
 * logs, response logs and error logs for every route at once -- present and
 * future -- rather than relying on each new route to remember.
 */

/**
 * Parameter names whose values must never be logged.
 *
 * Matched case-insensitively. Kept deliberately broader than today's one
 * route: `token` is what /auth/verify uses, and the rest are the names a
 * future route is likely to reach for, so adding one of them later cannot
 * quietly reintroduce the leak.
 */
export const SENSITIVE_QUERY_PARAMS: readonly string[] = [
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "code",
  "secret",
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
