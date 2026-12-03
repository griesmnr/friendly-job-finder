import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from "fastify";
import { createSession, deleteSession, findSessionUser } from "../db/queries.js";
import type { User } from "../db/types.js";
import { SESSION_COOKIE_NAME, SESSION_TTL_MS, sessionCookieOptions } from "./config.js";
import { generateToken, hashToken } from "./tokens.js";

/**
 * Sessions: an opaque random token in an HttpOnly cookie, with the session
 * record (and only a HASH of that token) in Postgres.
 *
 * Chosen over a JWT, deliberately:
 *
 *  * Revocation actually works. Signing out, or responding to "my laptop
 *    was stolen", is a DELETE of one row and takes effect on the next
 *    request. A stateless JWT is valid until it expires no matter what,
 *    and the usual fix -- a server-side deny-list -- is the session table
 *    reintroduced with extra steps, now with two sources of truth.
 *  * Nothing to get wrong cryptographically. There is no signing key to
 *    generate, inject, rotate or accidentally leave at a default; no
 *    algorithm confusion (`alg: none`, HS256-verified-with-an-RSA-public-key);
 *    no "forgot to validate exp/aud/iss". The token is 256 random bits
 *    whose only meaning is "this row exists": it cannot be forged without
 *    guessing it, and it cannot be tampered with because it carries no
 *    claims to tamper with.
 *  * A JWT's selling point is skipping the datastore lookup at scale, and
 *    this service already does a Postgres round trip per request for
 *    anything a signed-in user asks for. Buying statelessness here would
 *    cost revocation and gain nothing measurable.
 *
 * What a JWT would have been better at -- validating a token in a service
 * that has no access to this database -- is not a situation this app is in,
 * and if it ever arrives, issuing short-lived JWTs *from* a session like
 * this one is the standard way to get there.
 */

/** The user attached to a request by requireSession. */
export type AuthenticatedUser = Pick<User, "id" | "email">;

declare module "fastify" {
  interface FastifyRequest {
    /**
     * Set by requireSession. Undefined on any route that does not use that
     * hook -- it is not a "maybe the user is signed in" flag for route
     * handlers to branch on, because nothing populates it unless the guard
     * ran. Inside a guarded handler it is always present.
     */
    authUser?: AuthenticatedUser;
  }
}

/** Issues a fresh session for a user and sets the cookie on `reply`. */
export async function startSession(reply: FastifyReply, userId: string): Promise<void> {
  const token = generateToken();
  await createSession({
    userId,
    // Only the digest is handed to the database layer; the raw token below
    // goes nowhere but the Set-Cookie header.
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
  });

  reply.setCookie(SESSION_COOKIE_NAME, token, sessionCookieOptions());
}

/**
 * Revokes the session the request is carrying (if any) and clears the
 * cookie. Safe to call when there is no session.
 */
export async function endSession(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = request.cookies[SESSION_COOKIE_NAME];
  if (token !== undefined && token !== "") {
    await deleteSession(hashToken(token));
  }
  // Cleared with the same attributes it was set with: a browser matches a
  // deletion by name/path/domain, so a mismatched path would leave the
  // original cookie in place and "sign out" would only appear to work.
  reply.clearCookie(SESSION_COOKIE_NAME, { path: sessionCookieOptions().path });
}

/**
 * The reusable auth guard. Attach to any route that requires a signed-in
 * user:
 *
 *     app.get("/applications", { preHandler: requireSession }, async (request) => {
 *       const user = request.authUser!;  // guaranteed present here
 *     });
 *
 * On success it sets request.authUser and lets the handler run. On failure
 * it answers 401 and the handler never runs -- returning `reply` is how a
 * Fastify async hook says "I have answered, stop here"; simply sending
 * without returning it would let the request continue into the handler.
 *
 * The 401 body is the same whether the cookie is missing, malformed,
 * unknown or expired: "which of those" is of no use to a legitimate client
 * and is a free oracle for anyone probing with guessed tokens.
 */
export const requireSession: preHandlerAsyncHookHandler = async function requireSessionHook(
  request,
  reply,
) {
  const token = request.cookies[SESSION_COOKIE_NAME];
  if (token === undefined || token === "") {
    return unauthenticated(reply);
  }

  const user = await findSessionUser(hashToken(token));
  if (user === null) {
    return unauthenticated(reply);
  }

  request.authUser = { id: user.id, email: user.email };
};

function unauthenticated(reply: FastifyReply): FastifyReply {
  return reply.code(401).send({ error: "unauthenticated", message: "Sign in to continue." });
}
