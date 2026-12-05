import type { FastifyInstance, FastifyReply, preHandlerAsyncHookHandler } from "fastify";
import { generateToken, hashToken } from "../auth/tokens.js";
import { createAnonymousResumeUpload, userHasResume } from "../db/queries.js";
import { type ResumeAnalyzer, runResumeAnalysis } from "./analysis.js";
import { RESUME_TOKEN_COOKIE_NAME, resumeTokenCookieOptions } from "./config.js";

/**
 * The pre-auth resume upload step (ticket 95e99a7) -- replaces the old
 * POST /onboarding/resume stub, which accepted and discarded the file.
 *
 * The upload happens BEFORE Google sign-in (see SplashPage.tsx's own
 * reasoning for why resume-first is the better onboarding order), so
 * there is no user_id yet when this route runs. What it stores is an
 * anonymous, unlinked row plus a random correlation token, handed back in
 * an HttpOnly cookie -- the same shape src/auth/routes.ts already uses for
 * the OAuth state/PKCE verifier cookies, for the same reason: the browser
 * that comes back later has to prove it is the same browser that left, and
 * holding an HttpOnly cookie is exactly that proof. See
 * src/resumes/config.ts for the cookie's attributes and src/db/queries.ts
 * for why the token is stored only as a hash.
 *
 * GET /auth/google (src/auth/routes.ts) is what actually enforces "no
 * resume, no sign-in" -- this module does not gate anything on its own; it
 * only produces the state that route and the OAuth callback depend on.
 */

export interface OnboardingResumeResponse {
  status: "received";
}

export interface ResumeRouteOptions {
  /** See src/resumes/analysis.ts. buildApp() supplies a disabled one unless told otherwise. */
  analyzer: ResumeAnalyzer;
}

export function registerResumeRoutes(app: FastifyInstance, options: ResumeRouteOptions): void {
  /**
   * Resume analyses still running in the background. Tracked only so
   * app.close() can wait for them (onClose hook below): a graceful
   * shutdown lets an in-flight analysis finish and store its result
   * instead of abandoning it, and tests get a deterministic "analysis is
   * done" point by awaiting app.close(). Each entry removes itself when it
   * settles, so this never grows past the number of concurrent uploads.
   */
  const inFlightAnalyses = new Set<Promise<void>>();
  app.addHook("onClose", async () => {
    await Promise.all(inFlightAnalyses);
  });

  function scheduleAnalysis(resumeId: string, fileBytes: Buffer, contentType: string): void {
    // runResumeAnalysis never rejects (it logs and swallows every failure),
    // so this promise is safe to leave un-awaited.
    const task = runResumeAnalysis(resumeId, { fileBytes, contentType }, options.analyzer, app.log);
    inFlightAnalyses.add(task);
    void task.finally(() => inFlightAnalyses.delete(task));
  }

  /**
   * Accepts one resume file as multipart/form-data and stores it, unlinked
   * to any user. @fastify/multipart (registered in app.ts, with
   * limits.fileSize matching MAX_RESUME_SIZE_BYTES) is what turns the
   * incoming stream into `request.file()` here; it also throws a 413
   * (FST_REQ_FILE_TOO_LARGE) from `toBuffer()` below if the part exceeds
   * that limit, which Fastify's default error handler maps to a 413
   * response on its own -- no explicit catch needed for that case.
   *
   * bodyLimit is still set per-route, same as the old stub: Fastify's own
   * default (1MB) applies to the whole incoming request regardless of
   * content type, independently of @fastify/multipart's own per-file
   * limit, and would reject an ordinary resume file before multipart
   * parsing ever got a look at it.
   */
  app.post(
    "/onboarding/resume",
    { bodyLimit: 10 * 1024 * 1024 },
    async (request, reply): Promise<OnboardingResumeResponse | FastifyReply> => {
      if (!request.isMultipart()) {
        return reply.code(415).send({
          error: "unsupported_media_type",
          message: "Expected a multipart/form-data upload.",
        });
      }

      const file = await request.file();
      if (file === undefined) {
        return reply
          .code(400)
          .send({ error: "missing_file", message: "No resume file was provided." });
      }

      // Can throw @fastify/multipart's RequestFileTooLargeError (413) --
      // deliberately left uncaught; see this function's doc comment.
      const fileBytes = await file.toBuffer();

      // A fresh, unguessable token every upload -- see src/db/queries.ts's
      // linkResumeToUser for why a stable/reused token per visitor would be
      // the wrong shape (it would make re-uploading before sign-in replace
      // someone else's state rather than create this visitor's own pending
      // row). Re-uploading before signing in leaves the earlier row
      // orphaned under its now-unreachable former cookie value -- the same
      // accepted gap as "uploaded, never signed in" (see the resumes
      // migration's header comment), not a new one.
      const token = generateToken();
      const resume = await createAnonymousResumeUpload({
        correlationTokenHash: hashToken(token),
        fileName: file.filename,
        contentType: file.mimetype,
        fileBytes,
      });

      // Title suggestions + summary (ticket c025609). Started only after
      // the row is committed, and NOT awaited: one model call over a PDF
      // takes seconds to tens of seconds, and the upload must neither wait
      // for it nor fail because of it. The visitor spends that time going
      // through Google sign-in, and the preferences page polls nothing --
      // it just shows whatever has been stored by the time it asks. If the
      // process dies mid-analysis, the row keeps its nulls: the same
      // "no suggestions" result as any other failure.
      scheduleAnalysis(resume.id, fileBytes, file.mimetype);

      reply.setCookie(RESUME_TOKEN_COOKIE_NAME, token, resumeTokenCookieOptions());

      return { status: "received" };
    },
  );
}

/**
 * The dashboard's second gate, alongside requireSession: a signed-in user
 * with no resume linked to them does not get to see dashboard data.
 *
 * Attach AFTER requireSession in a route's preHandler array -- it reads
 * request.authUser, which only requireSession sets.
 *
 *     app.get("/applications", { preHandler: [requireSession, requireResume] }, ...)
 *
 * A real query against current state every time this runs (userHasResume),
 * not a flag cached at sign-in -- see that function's comment for why.
 */
export const requireResume: preHandlerAsyncHookHandler = async function requireResumeHook(
  request,
  reply,
) {
  const user = request.authUser as NonNullable<typeof request.authUser>;
  const hasResume = await userHasResume(user.id);
  if (!hasResume) {
    return reply
      .code(403)
      .send({ error: "resume_required", message: "Upload a resume to continue." });
  }
};
