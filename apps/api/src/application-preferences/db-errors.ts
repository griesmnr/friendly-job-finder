// --------------------------------------------------------------------------
// Scrubbing database errors for the application-preferences routes
// (ticket 048f161).
//
// A raw pg error must never reach a response or a log line from these
// routes, because it can carry the very personal data the routes store:
//
//  - `detail` on a CHECK or NOT NULL violation is "Failing row contains
//    (...)", the ENTIRE row: names, phone, salary floor, or race, gender,
//    veteran and disability status.
//  - `where` on a JSON parse error quotes the input ("JSON data, line 1:
//    ...").
//  - even `message` can quote the input, e.g. 22P02 `invalid input syntax
//    for type integer: "..."`.
//
// Route validation runs first and should stop all of this, so reaching here
// means a bug or schema drift. When it does happen, Fastify's default
// handling would send the error's fields to the client and log it in full.
// So this keeps an ALLOWLIST rather than deleting known-bad fields: the
// SQLSTATE code and the names of the constraint, table and column. Those are
// schema identifiers, never values. Each is also matched against a strict
// pattern, so a field that somehow holds something else is dropped.
// --------------------------------------------------------------------------

export interface ScrubbedDatabaseError {
  /** SQLSTATE, e.g. "23514" for a CHECK violation. */
  code: string | null;
  constraint: string | null;
  table: string | null;
  column: string | null;
}

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
/** An unquoted Postgres identifier (at most 63 bytes). */
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

function pick(err: unknown, key: string, pattern: RegExp): string | null {
  if (typeof err !== "object" || err === null) return null;
  const value = (err as Record<string, unknown>)[key];
  return typeof value === "string" && pattern.test(value) ? value : null;
}

/**
 * Only the parts of `err` that are safe to log or return: no message, no
 * detail, no where, no hint, no row data. Accepts anything (a pg
 * DatabaseError, a connection error, a non-Error throw).
 */
export function scrubDatabaseError(err: unknown): ScrubbedDatabaseError {
  return {
    code: pick(err, "code", SQLSTATE_PATTERN),
    constraint: pick(err, "constraint", IDENTIFIER_PATTERN),
    table: pick(err, "table", IDENTIFIER_PATTERN),
    column: pick(err, "column", IDENTIFIER_PATTERN),
  };
}
