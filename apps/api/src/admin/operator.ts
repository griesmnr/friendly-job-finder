/**
 * THE OPERATOR GATE (ticket 18aefc8, epic cc203ca).
 *
 * Nicole, 2026-12-26, on being offered "an endpoint only I know about":
 * "you can make an endpoint only i know about if u want" -- taken, with one
 * deliberate upgrade over a merely-unlinked path: an unlinked path is
 * obscurity, not access control. Any authenticated friend who guessed or
 * stumbled on the URL would get the operator's spend data, and ApplyBot is
 * being built multi-user from the start, so there WILL be friends with
 * valid sessions.
 *
 * So the gate is session auth (requireSession, unchanged) PLUS one more
 * check: does the signed-in user's own identity match a single operator
 * identity named by configuration. Not a role or permission system --
 * Nicole's own prior comment on this ticket: "inventing one for a single
 * reporting route is a much bigger decision than this ticket," and the
 * project has none today.
 *
 * THE VARIABLE IS OPERATOR_EMAIL, NOT OPERATOR_USER_ID -- argued here
 * because the ticket asked for the choice to be argued, not just made:
 *
 *  - A user's `id` is a DB-generated UUID that does not exist until that
 *    person has signed in at least once (findOrCreateUserByEmail,
 *    src/db/queries.ts). An id-based gate has a bootstrap problem on every
 *    fresh deploy: set the var -> you don't have a value yet -> deploy
 *    anyway -> sign in -> go read your own id back out of the database ->
 *    set the var for real -> redeploy. An email-based gate has no such
 *    step: Nicole knows her own email before she has ever opened the app,
 *    because it is the Google account she will sign in with.
 *  - This app already keys identity on email, not id, everywhere a human
 *    ever types one in: findOrCreateUserByEmail is the one place a User
 *    row gets created, keyed on the normalized (trim + lowercase) email
 *    from the Google ID token. Matching OPERATOR_EMAIL against the same
 *    normalized form `users.email` already holds is matching like against
 *    like, not introducing a second identity scheme next to it.
 *  - A leaked OPERATOR_EMAIL value is far less sensitive than a leaked
 *    bearer token or shared secret would be: it is Nicole's own sign-in
 *    email, already known to her, not a new credential that has to be
 *    minted, stored and rotated. (It is still not nothing -- see the
 *    normalization note below -- so it is read from the environment, never
 *    accepted from a request.)
 *
 * ABSENT BY DEFAULT, AND ABSENCE MEANS 404 -- not merely "nobody passes the
 * check". Read at REQUEST TIME, not at route-registration time, same lazy-
 * configuration contract src/integrations/google/config.ts already uses
 * for GOOGLE_CLIENT_ID/SECRET: the route is always registered (so
 * `pnpm -r build`/`pnpm -r test` never depend on this var being set), and
 * ai-spend-routes.ts's handler answers the SAME 404 -- same status, same
 * body -- whether OPERATOR_EMAIL is unset or set to someone else's email.
 * A 403 would CONFIRM the route exists to anyone who tried it, which is
 * the one thing an "endpoint only I know about" was ever buying.
 *
 * THIS ROUTE IS GATED, NOT HIDDEN -- corrected in review (opus, ticket
 * 18aefc8) after an earlier version of this comment overclaimed. For an
 * AUTHENTICATED caller who is not the operator, the 404 above is now
 * genuinely indistinguishable from a URL that was never a route at all
 * (see ai-spend-routes.ts's notFound(), which uses reply.callNotFound()
 * rather than a hand-built 404 for exactly this reason). But
 * requireSession runs BEFORE the operator check, so an UNAUTHENTICATED
 * prober -- anyone, with no session at all -- gets 401, not 404, and a
 * genuinely nonexistent path would answer 404 either way: that is a real,
 * observable difference, and this file does not try to hide it. Doing so
 * would mean running the operator check ahead of session auth, an
 * ordering change nobody asked for, to protect a property that costs
 * nothing to leak: knowing this path exists reveals no spend data, same
 * as knowing /auth/sign-out exists reveals nothing about who is signed
 * in. The honest framing -- gated, not hidden -- is worth more than the
 * trick.
 */

/** Reads OPERATOR_EMAIL, normalized the same way users.email is stored
 * (trim + lowercase -- see findOrCreateUserByEmail). `undefined` or a
 * blank/whitespace-only value both mean "unset": a deploy config that
 * accidentally sets OPERATOR_EMAIL="" must behave exactly like one that
 * never mentions it at all, not like an operator whose email is the empty
 * string. */
export function readOperatorEmail(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.OPERATOR_EMAIL;
  if (raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  return normalized === "" ? null : normalized;
}

/**
 * Is `email` the configured operator? Compares normalized forms on both
 * sides, so a session's `users.email` (already normalized at creation) and
 * a copy-pasted env value with stray case or whitespace still match.
 * Returns false -- never throws -- when no operator is configured: the
 * caller (ai-spend-routes.ts) answers the SAME 404 either way, whether no
 * operator is configured or the signed-in user simply is not one.
 */
export function isOperatorEmail(email: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const operatorEmail = readOperatorEmail(env);
  if (operatorEmail === null) return false;
  return email.trim().toLowerCase() === operatorEmail;
}
