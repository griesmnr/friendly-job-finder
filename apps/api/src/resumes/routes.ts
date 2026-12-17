import type {
  ListResumesResponse,
  OnboardingResumeNameResponse,
  OnboardingResumeResponse,
  ResumeSummaryResponse,
} from "@friendly-job-finder/shared";
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from "fastify";
import { requireSession } from "../auth/session.js";
import { generateToken, hashToken } from "../auth/tokens.js";
import {
  createAnonymousResumeUpload,
  createResumeForUser,
  listResumesForUser,
  renamePendingResumeByCorrelationTokenHash,
  renameResume,
  setSelectedResumesForScoring,
  userHasResume,
} from "../db/queries.js";
import type { Resume } from "../db/types.js";
import { type ResumeAnalysisScheduler, isSupportedResumeContentType } from "./analysis.js";
import {
  MAX_RESUME_SIZE_BYTES,
  MAX_SELECTED_RESUMES_FOR_SCORING,
  RESUME_TOKEN_COOKIE_NAME,
  resumeTokenCookieOptions,
} from "./config.js";
import { validateResumeName } from "./name.js";
import {
  MISSING_RESUME_FILE_MESSAGE,
  RESUME_UPLOAD_FILE_FIELD,
  type ResumeUploadRejection,
  TRUNCATED_RESUME_UPLOAD_ERROR,
  TRUNCATED_RESUME_UPLOAD_MESSAGE,
  checkResumeUploadFormat,
  truncatedFieldRejection,
} from "./upload-format.js";

/**
 * Resume routes: the pre-auth upload step (ticket 95e99a7) plus, as of
 * ticket 63b9edb (epic 2876bb5 child A), the signed-in management
 * endpoints multiple resumes need -- list, rename, and choose which ones
 * count toward scoring.
 *
 *     POST /onboarding/resume                 -- pre-auth, unauthenticated
 *     PATCH /onboarding/resume/name            -- pre-auth, cookie-authenticated (ticket 5069124)
 *     GET  /resumes                           -- requireSession
 *     POST /resumes                           -- requireSession
 *     PATCH /resumes/:id                      -- requireSession
 *     PUT  /resumes/selected-for-scoring       -- requireSession
 *
 * The upload happens BEFORE Google sign-in (see SplashPage.tsx's own
 * reasoning for why resume-first is the better onboarding order), so
 * there is no user_id yet when that route runs. What it stores is an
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
 *
 * POST /resumes (ticket 0c56e1f) is the AUTHENTICATED upload, added later
 * than the rest: child A shipped list/rename/select and child E shipped
 * the "Add a resume" UI, but until this route existed the only upload
 * endpoint in the app was the pre-auth one above, which cannot attach an
 * upload to an existing session. It shares that route's multipart
 * handling, 10MB limit and drain-before-validate shape, and nothing else
 * -- no correlation token, no cookie, no linking step.
 *
 * The four signed-in endpoints all use requireSession (src/auth/
 * session.ts) and filter every query on the signed-in user's own id --
 * the same per-user ownership pattern every other per-user route in this
 * app already uses (see e.g. applications/routes.ts's not-interested
 * route), not a new one invented here. A resume that exists but belongs
 * to someone else answers exactly the same 404 as one that does not
 * exist at all; see src/db/queries.ts's "Resume management" section
 * header comment for why that's deliberate.
 */

// OnboardingResumeResponse, ResumeSummaryResponse and ListResumesResponse
// used to be declared locally here. Ticket 7dff538 (epic child E) moved
// all three into @friendly-job-finder/shared -- see this module's import
// above and that package's own doc comment on each type for why.

/**
 * The default name for a resume uploaded through THIS route when `name`
 * is omitted -- epic 2876bb5 decision 2, REVISED 2026-12-09. The original
 * decision derived a default from the filename; Nicole, after seeing
 * that implementation, rejected inference entirely: "I don't think it
 * should infer... just call it resume 1 and make them, or give them the
 * option to rename." A plain literal, not a computed one: this route is
 * unauthenticated (a resume row is inserted with `user_id` NULL and
 * linked later in the OAuth callback), so "how many resumes does this
 * user have?" is unanswerable here -- but the FIRST pre-auth upload is
 * always exactly this one, by construction. Numbering beyond 1, and
 * renaming, both live in child E (ticket 7dff538, PATCH /resumes/:id)
 * once a session exists to make "how many" a meaningful question.
 *
 * This is product-facing behavior, deliberately kept here rather than as
 * a fallback inside createAnonymousResumeUpload (src/db/queries.ts): that
 * function's own fallback is a data-integrity backstop for OTHER callers
 * (mostly test fixtures) that don't care what a resume is named at all,
 * not the real default this route promises its users.
 */
const DEFAULT_FIRST_RESUME_NAME = "Resume 1";

function toResumeSummaryResponse(resume: Resume): ResumeSummaryResponse {
  return {
    id: resume.id,
    name: resume.name,
    fileName: resume.fileName,
    contentType: resume.contentType,
    fileSize: resume.fileSize,
    selectedForScoring: resume.selectedForScoring,
    createdAt: resume.createdAt.toISOString(),
    // Ticket b16765a: computed from contentType alone, not stored -- see
    // ResumeSummaryResponse.formatSupported's own doc comment.
    formatSupported: isSupportedResumeContentType(resume.contentType),
  };
}

/** Same shape/posture as every other per-route `badRequest` helper in this
 * codebase (e.g. applications/routes.ts, preferences/routes.ts) --
 * duplicated locally rather than imported, matching how those two don't
 * share one either. */
function badRequest(reply: FastifyReply, error: string, message: string): FastifyReply {
  return reply.code(400).send({ error, message });
}

/** Same pattern as applications/routes.ts's UUID_PATTERN -- duplicated
 * locally for the same reason that file's own copy isn't imported from
 * anywhere else. */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A required JSON object body, rejecting a primitive, array, or null --
 * same "parseBody" shape as preferences/routes.ts's own version (that
 * file's copy is tied to its own specific field list in its error
 * message, so it isn't reused verbatim here).
 */
function requireBodyObject(
  raw: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "Request body must be a JSON object." };
  }
  return { ok: true, value: raw as Record<string, unknown> };
}

/**
 * One uploaded resume file, as read off the wire -- NOT yet validated, and
 * not yet the row's shape: `contentType` here is what the CLIENT declared,
 * which gateResumeUpload below replaces with the type the bytes actually
 * are before anything is stored.
 *
 * `fileName` is optional because @fastify/multipart's own type for it
 * lies: busboy treats a part as a FILE when it carries a filename OR when
 * it declares `application/octet-stream`, so a nameless octet-stream field
 * arrives as a file part with `filename === undefined` (fable review of
 * 87295d9, finding 3). Typing it honestly is what keeps `undefined` out of
 * the NOT NULL file_name column and out of user-facing copy.
 */
interface UploadedResumeFile {
  fileName: string | undefined;
  contentType: string;
  bytes: Buffer;
}

/** An upload the gate has accepted: a real filename, and the content type
 * to STORE (the canonical .docx type, not whatever was declared). */
interface AcceptedResumeFile {
  fileName: string;
  contentType: string;
  bytes: Buffer;
}

/**
 * What reading the body produced: either the parts, or a rejection the
 * caller must answer with (ticket cac43a7).
 *
 * A discriminated result rather than a thrown error, matching
 * gateResumeUpload and validateResumeName, for the reason that governs
 * this whole collector: NOTHING may answer before the body has finished
 * arriving, so the only thing it can do with a problem it notices
 * mid-stream is remember it and hand it back once the loop is over.
 */
type CollectedResumeUpload =
  | ({ ok: true } & CollectedResumeUploadParts)
  | { ok: false; rejection: ResumeUploadRejection };

interface CollectedResumeUploadParts {
  /** The `resume` file part, or null if no file arrived under that field. */
  file: UploadedResumeFile | null;
  /**
   * Whatever the `name` field carried, UNVALIDATED and deliberately typed
   * `unknown`: `undefined` means the part never arrived (no JSON literal
   * can produce `undefined`, and a non-JSON field is always a string), and
   * anything else goes to validateResumeName, which rejects a non-string
   * with "name must be a string."
   *
   * Ticket 87295d9: this used to be `typeof part.value === "string" ?
   * part.value : (ignored)`, so a `name` part sent with
   * `Content-Type: application/json` and a non-string value (e.g. `42`)
   * was SILENTLY DROPPED and the resume stored under the default name --
   * contradicting the route's own documented contract. Passing the raw
   * value through makes that a 400 without inventing a second error
   * message for it.
   */
  rawName: unknown;
}

/**
 * Reads a resume upload's multipart parts -- shared verbatim by both
 * upload routes (ticket 87295d9), which had identical hand-written copies
 * of this loop before. One copy matters here beyond tidiness: the ".docx
 * only" policy and the hardening below have to hold on BOTH surfaces, and
 * two loops are two places for one of them to quietly not.
 *
 * THE FILE PART MUST ARRIVE UNDER `resume` (RESUME_UPLOAD_FILE_FIELD).
 * Before this ticket, ANY part carrying a `filename` became the resume
 * regardless of its field name -- a part named `name` that happened to
 * carry one was stored as the resume file. A foreign file part is now read
 * and discarded (never stored), which leaves the request looking like one
 * with no file at all: the 400 below names the field it wanted.
 *
 * THE WHOLE STREAM IS DRAINED BEFORE ANYTHING CAN REJECT. This function
 * only ever returns after its `for await` has run to completion, and every
 * rejection happens in the caller, afterwards -- the property the 7d905d5
 * review verified and this ticket must not break (an abandoned stream on
 * an UNAUTHENTICATED endpoint is an availability problem). That is why
 * nothing here returns early, however much more naturally it would read.
 *
 * EVERY LIMIT ERROR @fastify/multipart RAISES IS LEFT TO FASTIFY, and the
 * catch below is careful to keep it that way (ticket cac43a7).
 * `part.toBuffer()` throws RequestFileTooLargeError (FST_REQ_FILE_TOO_LARGE)
 * for an oversized file, and the iterator throws FST_FILES_LIMIT,
 * FST_FIELDS_LIMIT or FST_PARTS_LIMIT when a request exceeds
 * RESUME_UPLOAD_MULTIPART_LIMITS; Fastify's default error handler maps all
 * four to 413, exactly as both routes did before. An over-long FIELD is the
 * one limit with no error of its own -- busboy truncates instead of
 * rejecting -- so it is turned into a refusal here, which is the only place
 * that can see `valueTruncated`.
 */
async function collectResumeUploadParts(request: FastifyRequest): Promise<CollectedResumeUpload> {
  let file: UploadedResumeFile | null = null;
  let rawName: unknown;
  let truncatedField: string | null = null;

  try {
    for await (const part of request.parts()) {
      if (part.type === "file") {
        if (part.fieldname !== RESUME_UPLOAD_FILE_FIELD || file !== null) {
          // Either a file under the wrong field name (dropped, see above) or
          // a second `resume` part -- the plugin's own `files: 1` limit
          // (app.ts) 413s that before this runs, so the second case is
          // defensive "keep the first" rather than silently overwriting it.
          // Both must still consume the part's bytes so the stream drains.
          await part.toBuffer();
          continue;
        }
        file = {
          fileName: part.filename,
          contentType: part.mimetype,
          bytes: await part.toBuffer(),
        };
      } else {
        // REMEMBERED, NOT ANSWERED: an over-long field value is clipped by
        // busboy at limits.fieldSize and flagged rather than raised (see
        // truncatedFieldRejection's comment for the measurements), and
        // returning here would abandon the rest of the body. The FIRST
        // such field wins, so the message names a field the caller
        // actually sent rather than whichever happened to come last.
        if (part.valueTruncated && truncatedField === null) {
          truncatedField = part.fieldname;
        }
        if (part.fieldname === "name") {
          rawName = part.value;
        }
      }
      // Any other field (including a `userId` a client might try on the
      // signed-in route) is read off the wire and ignored.
    }
  } catch (err) {
    // A BODY THAT STOPPED PART-WAY, not a limit. busboy raises a plain
    // Error ("Part terminated early due to unexpected end of multipart
    // data") when the framing ends early, and @fastify/multipart raises
    // FST_MP_PREMATURE_CLOSE -- or Node an `aborted`/ECONNRESET -- when
    // the socket goes away mid-upload, which is also what the request
    // timeout (REQUEST_TIMEOUT_MS, src/app.ts) produces when it fires.
    // All of those mean the same thing to a caller: what arrived was
    // incomplete. See TRUNCATED_RESUME_UPLOAD_MESSAGE for why that gets
    // its own 400 rather than the 500 `main` answered.
    //
    // ONLY THOSE. Anything carrying one of @fastify/multipart's own
    // `FST_*` codes is RE-THROWN untouched, because those are the
    // deliberate 413s above and swallowing one here would turn a refusal
    // into a softer answer -- a new way past a limit, which is precisely
    // what this ticket must not create. FST_MP_PREMATURE_CLOSE is the one
    // FST_ code excluded from that, by name, because it IS the
    // client-went-away case and is already a 400.
    if (!isTruncatedUploadError(err)) throw err;
    return {
      ok: false,
      rejection: {
        error: TRUNCATED_RESUME_UPLOAD_ERROR,
        message: TRUNCATED_RESUME_UPLOAD_MESSAGE,
      },
    };
  }

  if (truncatedField !== null) {
    return { ok: false, rejection: truncatedFieldRejection(truncatedField) };
  }

  return { ok: true, file, rawName };
}

/**
 * Whether a thrown value means "the body stopped arriving part-way"
 * rather than "the request broke one of our limits" -- the discriminator
 * collectResumeUploadParts' catch turns on (ticket cac43a7).
 *
 * AN ALLOWLIST OF WHAT COUNTS AS TRUNCATION, NOT A DENYLIST OF WHAT DOES
 * NOT, and the difference matters. "Any Error without an FST_ code" would
 * have been shorter and would also have swept up a genuine bug thrown
 * from inside the loop -- a TypeError in this app's own code would then
 * be reported to an anonymous caller as "your upload arrived incomplete"
 * and would never surface as the 500 it is. That is the silent-failure
 * shape this project keeps filing tickets about, and no test can catch
 * it. The allowlist fails the other way: if a dependency upgrade changes
 * one of these shapes, a truncated body reverts to the 500 `main`
 * answered -- which test/upload-limits.test.ts asserts against directly,
 * so the regression is a failing test rather than a silent one.
 *
 * THE THREE RECOGNIZED SHAPES, each verified against the running routes:
 *  1. busboy's own end-of-data errors, raised when the multipart framing
 *     stops before the closing boundary. Dicer constructs exactly two,
 *     both plain Errors with no `code` and both ending in the same
 *     phrase, and WHICH ONE ARRIVES DEPENDS ON WHERE THE BODY STOPPED:
 *     cut in the middle of a part this app is reading gives "Part
 *     terminated early due to unexpected end of multipart data"; cut
 *     BETWEEN parts gives the bare "Unexpected end of multipart data",
 *     capitalised. Both were measured against both routes -- a first
 *     version of this check matched the phrase case-sensitively and so
 *     caught only the first, which left a body truncated between parts
 *     still answering 500 on POST /resumes. Hence the lowercasing, and
 *     hence test/upload-limits.test.ts driving both cut positions rather
 *     than one.
 *  2. FST_MP_PREMATURE_CLOSE -- @fastify/multipart's own name for "the
 *     request closed before the multipart data was fully parsed". The
 *     one FST_ code excluded from the re-throw above, by name, because it
 *     IS the client-went-away case and the plugin already scores it 400.
 *  3. ECONNRESET -- Node's `aborted` error when the socket dies
 *     mid-upload, which is also what REQUEST_TIMEOUT_MS firing produces
 *     (measured: the `for await` settles with this rather than hanging).
 *     Nothing reaches the client in that case, the socket being gone; it
 *     is recognized so the handler finishes on the refusal path instead
 *     of logging a server error for a client's disconnection.
 */
const BUSBOY_END_OF_DATA_SUFFIX = "unexpected end of multipart data";

function isTruncatedUploadError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (code === "FST_MP_PREMATURE_CLOSE" || code === "ECONNRESET") return true;
  return code === undefined && err.message.toLowerCase().endsWith(BUSBOY_END_OF_DATA_SUFFIX);
}

/**
 * The format gate itself: the one place either upload route decides
 * whether a file is acceptable at all. Same discriminated-result shape as
 * validateResumeName's FieldResult (src/resumes/name.ts) rather than a
 * nullable return plus a cast, so the accepted branch carries the
 * NON-NULL, fully-checked file and the caller cannot reach the database
 * with an unchecked one.
 *
 * IT ALSO CANONICALIZES THE CONTENT TYPE (fable review of 87295d9,
 * finding 2): an accepted file is stored as DOCX_CONTENT_TYPE whatever the
 * client declared, because passing the byte check has already PROVEN it is
 * a Word package -- and analysis dispatches on the stored type, so storing
 * a client's guess (`application/octet-stream`, or the `text/plain`
 * busboy defaults to when a part sends no Content-Type at all) would
 * produce a resume that is accepted and then never analysed. See
 * src/resumes/upload-format.ts for the full reasoning and the measured
 * cases.
 *
 * See that module for the policy itself (.docx only; the BYTES decide and
 * the declared type only words the refusal; structure, not readability).
 * The 400s are deliberately 400s and not 415s even though
 * "unsupported media type" is the closer HTTP word: 415 on these routes
 * already means "this request was not multipart at all", and apps/web's
 * readBadRequestMessage (lib/api.ts) only parses a server message out of a
 * 400 -- so answering 415 here would hand a refused user the generic
 * "something went wrong, try again" invitation to retry a file that can
 * never be accepted, which is the exact misleading-copy bug the 0c56e1f
 * fable review already caught once on the 413 path.
 */
function gateResumeUpload(
  file: UploadedResumeFile | null,
): { ok: true; file: AcceptedResumeFile } | { ok: false; rejection: ResumeUploadRejection } {
  if (file === null) {
    return {
      ok: false,
      rejection: { error: "missing_file", message: MISSING_RESUME_FILE_MESSAGE },
    };
  }

  const checked = checkResumeUploadFormat(file.fileName, file.contentType, file.bytes);
  if (!checked.ok) {
    return { ok: false, rejection: checked.rejection };
  }

  return {
    ok: true,
    file: {
      // Both come back from the check, not from `file`: `fileName` so it
      // arrives already narrowed to a string (a nameless file part is
      // refused above), and `contentType` because it is the CANONICAL
      // type, not the declared one -- see this function's doc comment.
      fileName: checked.fileName,
      contentType: checked.contentType,
      bytes: file.bytes,
    },
  };
}

export interface ResumeRouteOptions {
  /**
   * Starts background title/summary analysis for a resume this module has
   * just created (ticket fcd575c). Only the `schedule` half is needed
   * here -- `isAnalyzing` belongs to GET /preferences/suggested-titles --
   * so this is the same narrow `Pick<...>` shape
   * PreferencesRouteOptions.resumeAnalysis uses, for the same reason: the
   * declared dependency is exactly what the module calls, and nothing
   * else.
   *
   * REQUIRED, not optional-with-a-no-op-default. src/app.ts builds
   * exactly one scheduler and hands that same instance to all three
   * registrations that need it (registerAuthRoutes,
   * registerPreferencesRoutes, and this one); making this optional would
   * let a future registration silently forget it and reintroduce this
   * ticket's bug -- an uploaded resume that is never analyzed, with no
   * error and no failing test anywhere.
   */
  resumeAnalysis: Pick<ResumeAnalysisScheduler, "schedule">;
}

export function registerResumeRoutes(app: FastifyInstance, options: ResumeRouteOptions): void {
  /**
   * Accepts one resume file as multipart/form-data and stores it, unlinked
   * to any user. @fastify/multipart (registered in app.ts, with
   * limits.fileSize matching MAX_RESUME_SIZE_BYTES) is what turns the
   * incoming stream into `request.parts()` here; it also throws a 413
   * (FST_REQ_FILE_TOO_LARGE) from a file part's `toBuffer()` below if the
   * part exceeds that limit, which Fastify's default error handler maps
   * to a 413 response on its own -- no explicit catch needed for that
   * case.
   *
   * bodyLimit is still set per-route, same as the old stub, but it does
   * NOT bound this request -- CORRECTED, ticket cac43a7, which the
   * 0c56e1f review explicitly left this comment to. Fastify enforces
   * bodyLimit only in rawBody(), for string/buffer content-type parsers;
   * @fastify/multipart's parser is a pass-through, so nothing ever
   * compares a multipart body against it. It is kept because it is not
   * dead for a NON-multipart POST to this URL (Fastify's JSON parser does
   * go through rawBody). What actually bounds this request is
   * RESUME_UPLOAD_MULTIPART_LIMITS (src/resumes/config.ts) plus
   * REQUEST_TIMEOUT_MS (src/app.ts) -- see those for the numbers and the
   * ~1 GB worst case they replaced.
   *
   * Reads the whole multipart body via request.parts(), not the simpler
   * request.file() (ticket 63b9edb, to support an optional `name` field
   * alongside the file). CORRECTED per opus review on this ticket: an
   * earlier version of this comment claimed MultipartFile's `.fields` is
   * a one-time "snapshot" that only reflects parts parsed before the file
   * part resolved -- that's not actually the mechanism. `.fields` is a
   * live reference to the SAME object every part of the request shares,
   * so it CAN end up with `name` populated even when `name` is sent after
   * the file, if the rest of the body happens to already be buffered by
   * the time anything reads `.fields`. The real failure is a TIMING RACE:
   * `request.file()` resolves as soon as the file part's HEADERS are
   * parsed, which can be before the bytes terminating that part (and
   * everything after it) have even arrived over the wire -- so if the
   * `name` field's data arrives in a LATER TCP chunk than the boundary
   * that closes the file part, `file.fields.name` reads back `null` at
   * the moment this code would check it, on any real network. The
   * reviewer measured this directly: `request.file()` + `.fields.name`
   * returns `null` once the field lands in a later TCP chunk -- measured
   * null at 50ms and 250ms inter-chunk delays, though NOT at 0ms, where
   * single-chunk coalescing hides the bug;
   * `request.parts()`, which this code uses instead, returns the field
   * correctly every time at every delay, because each `for await` step
   * only advances once that part has actually fully arrived.
   * @fastify/multipart's plugin-level `files: 1` limit (app.ts) still
   * applies no matter which API reads the stream -- see
   * collectResumeUploadParts above for the (now redundant, defensive)
   * effect of a second file part, and this ticket's test suite for the
   * behavior change that
   * limit now has on a request with two file parts: on `main`,
   * request.file() only ever looks at the FIRST file part it finds and
   * never notices a second one, so such a request answers 200 and stores
   * the first file; here, request.parts() walks every part and so
   * genuinely observes @fastify/multipart's own filesLimit violation,
   * which 413s and stores nothing. Stricter, and arguably more correct
   * (a client sending two files is almost certainly a bug on its end),
   * but a real, deliberate behavior change worth calling out rather than
   * leaving unflagged.
   *
   * WHAT THIS ROUTE ACCEPTS, as of ticket 87295d9: a `.docx` file, under
   * the field name `resume`, with at least one byte in it, and nothing
   * else. Before that ticket it accepted ANY file part under ANY field
   * name at ANY size including zero -- all three findings pre-existing,
   * found by the opus reviewer of 63b9edb. The gate lives in
   * collectResumeUploadParts / gateResumeUpload above (and
   * src/resumes/upload-format.ts for the policy and Nicole's reasoning);
   * both upload routes share it, by construction, rather than each
   * carrying their own copy.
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

      // READING THE BODY CAN ITSELF REFUSE (ticket cac43a7), and that
      // refusal is answered BEFORE the format gate on purpose: it means
      // either the body stopped arriving part-way or a field was clipped
      // at limits.fieldSize, and in the truncated case there is no
      // trustworthy file to judge -- the gate would answer `missing_file`
      // or `not_a_docx` about a file the client sent correctly and the
      // network cut off. "Was the request readable at all?" precedes "is
      // the file in it acceptable?".
      const collected = await collectResumeUploadParts(request);
      if (!collected.ok) {
        return badRequest(reply, collected.rejection.error, collected.rejection.message);
      }
      const { file, rawName } = collected;

      // THE .docx GATE (ticket 87295d9). Nothing at all was checked here
      // before: a text/plain part was stored as a resume with a 200. See
      // gateResumeUpload and src/resumes/upload-format.ts.
      // This is the app's only UNAUTHENTICATED write endpoint, so it is
      // also the surface where a refusal most has to explain itself -- the
      // person reading that message is a brand-new visitor whose first
      // interaction with this app just failed.
      const gate = gateResumeUpload(file);
      if (!gate.ok) return badRequest(reply, gate.rejection.error, gate.rejection.message);
      const resumeFile = gate.file;

      // An EXPLICITLY-sent `name` field is validated and can fail the
      // request (epic 2876bb5 decision 2's server-side half: "the server
      // must never accept a nameless resume" covers a bad explicit name
      // too, not just a missing one). An OMITTED field is NOT an error --
      // that's the pre-auth-friendly half of decision 2 -- it defaults to
      // the literal DEFAULT_FIRST_RESUME_NAME ("Resume 1"), not anything
      // derived from the file. See decision 2's REVISION (2026-12-09):
      // the splash upload UI (ticket 7d905d5) used to prefill an editable
      // field from a filename-derived guess; Nicole rejected inference
      // outright in favor of this flat default plus a later, SESSIONED
      // rename (child E, PATCH /resumes/:id) -- never on this pre-auth
      // route.
      let name: string;
      if (rawName !== undefined) {
        const nameResult = validateResumeName(rawName);
        if (!nameResult.ok) {
          return badRequest(reply, "invalid_name", nameResult.message);
        }
        name = nameResult.value;
      } else {
        name = DEFAULT_FIRST_RESUME_NAME;
      }

      // A fresh, unguessable token every upload -- see src/db/queries.ts's
      // linkResumeToUser for why a stable/reused token per visitor would be
      // the wrong shape (it would make re-uploading before sign-in replace
      // someone else's state rather than create this visitor's own pending
      // row). Re-uploading before signing in leaves the earlier row
      // orphaned under its now-unreachable former cookie value -- the same
      // accepted gap as "uploaded, never signed in" (see the resumes
      // migration's header comment), not a new one.
      const token = generateToken();
      await createAnonymousResumeUpload({
        correlationTokenHash: hashToken(token),
        fileName: resumeFile.fileName,
        contentType: resumeFile.contentType,
        fileBytes: resumeFile.bytes,
        name,
      });

      // Deliberately NO resume analysis here (ticket c025609, review
      // finding): this route is unauthenticated and unrate-limited, so
      // starting a paid Claude call from it would let anyone loop uploads
      // and spend real money with no account at all. Analysis starts only
      // once the upload is linked to a signed-in user, in the Google OAuth
      // callback (src/auth/routes.ts) -- which also means uploads that never
      // complete sign-in are never analyzed.

      reply.setCookie(RESUME_TOKEN_COOKIE_NAME, token, resumeTokenCookieOptions());

      return { status: "received" };
    },
  );

  /**
   * Renames the PENDING (pre-auth) resume the splash page just uploaded --
   * ticket 5069124, epic 2876bb5 decision 2's SECOND revision. Nicole
   * wanted a name choosable "from the getgo" but also objected to paying
   * for it with an extra click on the upload flow; this route is how both
   * are true at once, by NOT re-running the upload. It is a name-only
   * sibling of POST /onboarding/resume above, not a replacement for
   * anything there -- that route's own `name` field, default, and
   * behavior are all unchanged (see its own comment).
   *
   * THE TRUST MODEL is identical to two callers this app already ships
   * and already relies on for the same cookie: GET /auth/google's gate
   * and the Google OAuth callback (both in src/auth/routes.ts), via
   * hashToken(cookie) -> findPendingResumeByCorrelationTokenHash /
   * linkPendingResumeToUser. This route is the same shape, one step
   * narrower: hashToken(cookie) -> renamePendingResumeByCorrelationTokenHash
   * (src/db/queries.ts), which reuses that same function's PENDING_RESUME_WHERE
   * predicate rather than a second hand-written one that could drift from
   * it. No new row, no cookie rotation (this handler never calls
   * reply.setCookie/clearCookie), no file bytes anywhere near this
   * request.
   *
   * WHY THIS IS SAFE TO LEAVE UNAUTHENTICATED (it has no preHandler, same
   * as the upload route above) -- the four questions this ticket asked to
   * be answered explicitly, rather than assumed:
   *
   *  1. Can this rename a row belonging to a signed-in user? No --
   *     renamePendingResumeByCorrelationTokenHash's WHERE clause is
   *     `user_id IS NULL`, so a linked row simply never matches, and the
   *     function returns null. See that function's own comment for why
   *     it's the SAME predicate findPendingResumeByCorrelationTokenHash
   *     already uses, not a parallel one.
   *  2. Can this rename someone else's still-pending row? No -- the only
   *     handle into this table from here is `correlation_token_hash`, a
   *     32-byte random value (generateToken) nobody can guess, forge, or
   *     enumerate, and the UPDATE matches at most the one row whose hash
   *     equals the caller's own cookie's hash.
   *  3. Does a missing/garbage/already-linked/someone-else's-row cookie
   *     leak which of those it was? No -- all four answer the exact same
   *     404 below. Telling them apart (e.g. "that resume is already
   *     linked" vs "no such resume") would let a caller use this route to
   *     probe whether ANY given token value is live, for no product
   *     reason this route has.
   *  4. Does this need its own rate limit, beyond reusing the upload
   *     route's deliberate lack of one? Concluded no, but say what the
   *     REQUEST is actually bounded by: this route sets no per-route
   *     `bodyLimit`, so Fastify's own 1 MiB default applies, and the
   *     whole body is buffered, UTF-8-decoded and JSON-parsed BEFORE
   *     validateResumeName ever runs (an earlier version of this comment
   *     claimed the 200-character cap itself was the bound on the
   *     request -- wrong, caught on review; that cap only bounds what
   *     gets ACCEPTED, after a request up to 1 MiB has already been
   *     parsed). Still 10x smaller than the 10MB the upload route already
   *     accepts unauthenticated and unrate-limited (see that route's own
   *     comment), and this route can only ever touch the one row whose
   *     unguessable token the caller already holds -- there is no
   *     account, email, or file-storage cost to amplify by looping this,
   *     unlike the upload route (which that comment is about) or an
   *     Anthropic-calling route. If that stops being true (e.g. this
   *     starts doing anything the upload route doesn't), revisit.
   *
   * RE-UPLOAD ORPHANS (the resumes migration's documented, accepted gap):
   * uploading again before signing in mints a NEW token/cookie and a NEW
   * row, leaving the previous row orphaned under its now-unreachable old
   * cookie value. This route does not change that -- it only ever acts on
   * whatever row the CURRENT cookie's hash matches, i.e. the most recent
   * upload, and creates no row of its own, so it introduces no new
   * orphan and does not touch any that already exist.
   */
  app.patch<{ Body: unknown }>("/onboarding/resume/name", async (request, reply) => {
    const bodyResult = requireBodyObject(request.body);
    if (!bodyResult.ok) {
      return badRequest(reply, "invalid_body", bodyResult.message);
    }

    const nameResult = validateResumeName(bodyResult.value.name);
    if (!nameResult.ok) {
      return badRequest(reply, "invalid_name", nameResult.message);
    }

    const rawToken = request.cookies[RESUME_TOKEN_COOKIE_NAME];
    const notFound = () =>
      reply.code(404).send({
        error: "resume_not_found",
        message: "No pending resume upload was found for this browser.",
      });

    // No cookie at all answers the SAME 404 as a cookie that fails to
    // match below -- see this route's doc comment, point 3.
    if (rawToken === undefined || rawToken === "") {
      return notFound();
    }

    const updated = await renamePendingResumeByCorrelationTokenHash(
      hashToken(rawToken),
      nameResult.value,
    );
    if (updated === null) {
      return notFound();
    }

    return { name: updated.name } satisfies OnboardingResumeNameResponse;
  });

  /**
   * Uploads an ADDITIONAL resume for an already-signed-in user (ticket
   * 0c56e1f, epic 2876bb5) -- the backend "Add a resume" in search
   * preferences (apps/web's PreferencesPage) has always called. Multipart,
   * one file part named `resume`, plus a REQUIRED `name` field, and the
   * created resume comes back in exactly the same ResumeSummaryResponse
   * shape as a GET /resumes entry.
   *
   * SAME multipart machinery as POST /onboarding/resume above, deliberately
   * reused rather than re-invented: @fastify/multipart as registered in
   * app.ts (`limits: { fileSize: MAX_RESUME_SIZE_BYTES, files: 1 }`),
   * request.parts() rather than request.file() (see that route's doc
   * comment for the measured TCP-chunk race that makes request.file() read
   * `name` back as null), and validateResumeName from ./name.js.
   *
   * WHAT ACTUALLY BOUNDS THIS REQUEST, measured rather than assumed (an
   * earlier version of this comment claimed the 10MB cap was "whichever of
   * bodyLimit (whole request) or the plugin's fileSize (one part) trips
   * first", which is wrong -- fable review on ticket 0c56e1f caught it and
   * demonstrated the hole, and the numbers below are from re-measuring it
   * here):
   *
   *  - fileSize (10MB, MAX_RESUME_SIZE_BYTES, app.ts): per FILE. An 11MB
   *    file answers 413 FST_REQ_FILE_TOO_LARGE and stores nothing. This is
   *    the one limit that does what the ticket asked for, and the only
   *    part of the old claim that was true.
   *  - files: 1 (app.ts): a second file part answers 413 FST_FILES_LIMIT.
   *  - files: 1, fields: 1, parts: 2, fieldSize: 1 KiB -- all now SET,
   *    with their reasoning, in RESUME_UPLOAD_MULTIPART_LIMITS
   *    (src/resumes/config.ts), and all verified against both real routes:
   *    a third part answers 413 FST_PARTS_LIMIT, a second field answers
   *    413 FST_FIELDS_LIMIT, and an over-long field answers 400
   *    field_too_long. Until ticket cac43a7 the last three were library
   *    defaults (parts: 1000, busboy's 1 MB fieldSize) rather than
   *    decisions, and fieldSize DOES NOT REJECT on its own -- busboy
   *    truncates and flags `valueTruncated`, which is why
   *    collectResumeUploadParts has to turn that flag into the refusal.
   *  - `bodyLimit` is a NO-OP on the multipart path. Fastify only enforces
   *    it in rawBody() for string/buffer content-type parsers
   *    (fastify/lib/content-type-parser.js); @fastify/multipart's parser is
   *    a pass-through, so nothing ever compares the whole body against it.
   *    Measured: a 15,001,243-byte body -- fifteen 1,000,000-byte junk
   *    fields plus a tiny file -- answers 200. It is kept here anyway,
   *    matching the sibling route, because it is NOT dead for a
   *    non-multipart POST to this URL (Fastify's JSON parser does go
   *    through rawBody); it simply bounds nothing on the path that reaches
   *    the upload logic below.
   *  - REQUEST_TIMEOUT_MS (src/app.ts): how long the client gets to finish
   *    SENDING, which before ticket cac43a7 was forever.
   *
   * So the total body size of a multipart upload is ~10 MB + ~1 KiB +
   * part headers. It used to be effectively unbounded (~1000 parts x ~1 MB
   * of field value each), and the fix had to land on POST
   * /onboarding/resume above too -- it matters more there, that route
   * being UNAUTHENTICATED. That route's doc comment, app.ts's registration
   * comment and config.ts's MAX_RESUME_SIZE_BYTES comment all carried the
   * same wrong bodyLimit claim this one did and are corrected on the same
   * ticket. (The 10MB number itself is MAX_RESUME_SIZE_BYTES on this route
   * rather than the sibling's inlined `10 * 1024 * 1024` literal; unifying
   * that literal is ticket 81686fc's.)
   *
   * OWNERSHIP comes from the session and ONLY from the session:
   * `request.authUser.id`, set by requireSession, is handed to
   * createResumeForUser as the row's user_id. There is deliberately no
   * `userId`/`user_id` field read off the multipart body -- a client
   * cannot name the account a resume lands in, and any such field it
   * sends is ignored like any other unknown part. Same per-user ownership
   * pattern as the three routes below, not a new mechanism.
   *
   * NAME IS REQUIRED here, unlike the pre-auth route. That route's
   * leniency (an omitted `name` falling back to the literal "Resume 1")
   * exists to keep a blocking field off the splash page, the app's
   * conversion step -- epic 2876bb5 decision 2 as revised. Neither half
   * of that reasoning applies once there is a session, so an omitted,
   * empty or whitespace-only name is simply rejected, same posture as
   * PATCH /resumes/:id. Default-name NUMBERING ("Resume 2", "Resume 3",
   * ...) is the client's job and stays there (apps/web computes it from
   * the list it already has); this route validates and stores what it is
   * given and infers nothing from the filename.
   *
   * THE NEW RESUME ARRIVES UNSELECTED. Selection is explicit, through PUT
   * /resumes/selected-for-scoring below, which is where the cap of 3
   * (epic 2876bb5 decision 1) is enforced -- so auto-selecting here is not
   * merely out of scope, it is unimplementable without either breaking
   * that cap or silently deselecting a resume the user chose. See
   * createResumeForUser's own comment on why decision 9's "first resume is
   * selected by default" is a link-time rule that cannot apply here.
   *
   * RESUME ANALYSIS IS SCHEDULED HERE (ticket fcd575c, epic 2876bb5
   * decision 5). This route previously, deliberately, did not: the
   * pipeline keyed off nothing but the Google OAuth callback's
   * linkPendingResumeToUser, so every resume added through this route was
   * stored, listed and scorable but never parsed -- suggested_titles and
   * parsed_summary stayed null forever, and no new title chip ever
   * appeared for a second resume. That gap is what fcd575c fixes, and
   * `options.resumeAnalysis` is the whole mechanism: the SAME scheduler
   * instance src/app.ts hands the OAuth callback, not a second one, so
   * its in-flight map (which also backs GET
   * /preferences/suggested-titles' `pending` flag, and which app.close()
   * drains) covers resumes from both paths.
   *
   * AFTER the row exists and AFTER the last thing that can reject, and
   * fire-and-forget. `schedule()` is synchronous, returns immediately,
   * and never throws or rejects -- every analysis failure (no API key,
   * not a PDF, unreadable document, API outage, timeout, malformed
   * reply) is logged inside it and leaves both columns null; see
   * src/resumes/analysis.ts. So a downstream Anthropic failure cannot
   * turn a successful upload into a 500, and the response below does not
   * wait for one Claude call over a PDF. The resume is stored, listed and
   * selectable either way; an un-analyzed resume simply contributes no
   * title suggestions, which is exactly what every resume uploaded through
   * this route did before this ticket.
   *
   * COST: one Anthropic call per successful authenticated upload, the
   * same per-resume price the sign-in path already pays. Safe HERE and
   * not on the sibling pre-auth route for the reason that route's own
   * analysis comment gives (src/resumes/analysis.ts's WHEN section):
   * POST /onboarding/resume is unauthenticated, so analyzing there would
   * let anyone spend money in a loop with no account. This route is
   * behind requireSession, so an abuser needs a completed Google sign-in
   * first, and the per-resume dedupe guards in
   * createResumeAnalysisScheduler (an in-flight map keyed by resume id,
   * plus findUnanalyzedLinkedResumeFile's "both columns still null"
   * filter) mean one resume is never paid for twice.
   *
   * THE SAME .docx GATE AS THE PRE-AUTH ROUTE (ticket 87295d9): the file
   * part must arrive under `resume`, be non-empty, and be a real Word
   * package by both its declared content type and its bytes. Shared
   * through collectResumeUploadParts / gateResumeUpload
   * above, not re-implemented here -- the policy names both surfaces, and
   * enforcing it on one would only move the hole.
   *
   * THE MULTIPART STREAM IS FULLY DRAINED BEFORE ANY VALIDATION CAN
   * REJECT. collectResumeUploadParts' `for await` runs to completion
   * first and every rejection happens AFTER it, so a bad name, a
   * refused format or a missing file part
   * never abandons a half-read upload -- the same property the 7d905d5
   * review verified on the pre-auth route, and the reason validation is
   * not folded into the loop where an early `return` would read more
   * naturally. The two checks that necessarily precede the body are
   * requireSession's 401 and the isMultipart() 415; both answer before
   * any part is parsed (and so never leave busboy holding a paused file
   * stream), and Node's own http server dumps the unread remainder once
   * the response finishes, which keeps the connection reusable -- see
   * test/resume-upload.test.ts, which asserts exactly that over a real
   * socket for every rejection path, rather than by inspection.
   */
  app.post(
    "/resumes",
    { preHandler: requireSession, bodyLimit: MAX_RESUME_SIZE_BYTES },
    async (request, reply): Promise<ResumeSummaryResponse | FastifyReply> => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!request.isMultipart()) {
        return reply.code(415).send({
          error: "unsupported_media_type",
          message: "Expected a multipart/form-data upload.",
        });
      }

      // Same collector, and so the same truncated-body / over-long-field
      // refusals as the pre-auth route, answered in the same place and
      // for the same reason (see that route's comment). The limits
      // themselves are plugin-wide, so neither surface can drift from the
      // other.
      const collected = await collectResumeUploadParts(request);
      if (!collected.ok) {
        return badRequest(reply, collected.rejection.error, collected.rejection.message);
      }
      const { file, rawName } = collected;

      // THE SAME .docx GATE as the pre-auth route, through the same
      // function (ticket 87295d9) -- Nicole's decision names BOTH upload
      // surfaces, and enforcing it on one of them would simply move the
      // hole rather than close it.
      const gate = gateResumeUpload(file);
      if (!gate.ok) return badRequest(reply, gate.rejection.error, gate.rejection.message);
      const resumeFile = gate.file;

      // Omitted gets its own error code and message rather than falling
      // through to validateResumeName's "name must be a string.", which
      // is accurate but unhelpful for a field that simply was not sent.
      if (rawName === undefined) {
        return badRequest(
          reply,
          "missing_name",
          "A name is required. Send a `name` field alongside the file.",
        );
      }
      const nameResult = validateResumeName(rawName);
      if (!nameResult.ok) {
        return badRequest(reply, "invalid_name", nameResult.message);
      }

      const resume = await createResumeForUser({
        userId: user.id,
        fileName: resumeFile.fileName,
        contentType: resumeFile.contentType,
        fileBytes: resumeFile.bytes,
        name: nameResult.value,
      });

      // Fire-and-forget, deliberately not awaited and deliberately not
      // wrapped in a try/catch: see this route's doc comment, and
      // ResumeAnalysisScheduler.schedule()'s own contract.
      options.resumeAnalysis.schedule(resume.id);

      // 200, not 201: no route in this app answers 201, including the
      // sibling POST /onboarding/resume that also creates a resumes row,
      // and apps/web's addResume only checks response.ok. Consistency with
      // the existing surface over REST purism, same call every other POST
      // here already made.
      return toResumeSummaryResponse(resume);
    },
  );

  /**
   * Lists the signed-in user's own resumes, most recently uploaded first.
   * Never 404s -- a user with zero resumes (shouldn't happen past the
   * dashboard gate, but this route isn't gated by requireResume) just
   * gets an empty list, same "GET never fails for an unsaved/empty state"
   * posture as GET /preferences.
   */
  app.get("/resumes", { preHandler: requireSession }, async (request) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;
    const resumes = await listResumesForUser(user.id);
    return { resumes: resumes.map(toResumeSummaryResponse) } satisfies ListResumesResponse;
  });

  /**
   * Renames one of the signed-in user's own resumes. `name` is required
   * in the body -- unlike the upload route, there is no "omitted falls
   * back to a derived default" leniency here: this is an explicit user
   * action ("rename this to X"), not a pre-auth upload trying to avoid a
   * blocking field, so an omitted or blank name is simply rejected.
   */
  app.patch<{ Params: { id: string }; Body: unknown }>(
    "/resumes/:id",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      if (!UUID_PATTERN.test(request.params.id)) {
        return badRequest(reply, "invalid_id", "id must be a valid resume id.");
      }

      const bodyResult = requireBodyObject(request.body);
      if (!bodyResult.ok) {
        return badRequest(reply, "invalid_body", bodyResult.message);
      }

      const nameResult = validateResumeName(bodyResult.value.name);
      if (!nameResult.ok) {
        return badRequest(reply, "invalid_name", nameResult.message);
      }

      const updated = await renameResume(user.id, request.params.id, nameResult.value);
      if (updated === null) {
        // Deliberately the same response whether the id simply doesn't
        // exist or belongs to a different user -- never a signal this
        // endpoint exists under someone else's account (same posture as
        // every other per-user lookup in this codebase; see
        // applications/routes.ts's not-interested route for the
        // identical comment on the identical choice).
        return reply.code(404).send({
          error: "resume_not_found",
          message: "No resume with that id exists for this account.",
        });
      }

      return toResumeSummaryResponse(updated);
    },
  );

  /**
   * Sets the FULL set of the signed-in user's resumes currently selected
   * for scoring (epic 2876bb5 decision 1: at most
   * MAX_SELECTED_RESUMES_FOR_SCORING at a time, storage unlimited). A PUT,
   * not a PATCH: `resumeIds` is the complete desired selection, same "PUT
   * replaces, it doesn't merge" contract as PUT /preferences -- sending
   * `{ resumeIds: [] }` deselects everything.
   *
   * The cap is checked HERE (so a client sending 4+ ids gets a 400 that
   * names the limit, per the ticket's acceptance criteria) AND, redundantly,
   * inside setSelectedResumesForScoring itself (src/db/queries.ts) -- see
   * that function's own comment for why both exist.
   */
  app.put<{ Body: unknown }>(
    "/resumes/selected-for-scoring",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      const bodyResult = requireBodyObject(request.body);
      if (!bodyResult.ok) {
        return badRequest(reply, "invalid_body", bodyResult.message);
      }

      const rawIds = bodyResult.value.resumeIds;
      if (!Array.isArray(rawIds) || rawIds.some((id) => typeof id !== "string")) {
        return badRequest(reply, "invalid_resume_ids", "resumeIds must be an array of strings.");
      }
      if (rawIds.some((id: string) => !UUID_PATTERN.test(id))) {
        return badRequest(
          reply,
          "invalid_resume_ids",
          "resumeIds must contain only valid resume ids.",
        );
      }

      // Distinct, not merely as-sent: the cap is a count of distinct
      // resumes actually selected, not of array entries -- sending the
      // same id 4 times selects ONE resume, not four, so it must not trip
      // the cap below. (Postgres's own `id = ANY($1::uuid[])` in
      // setSelectedResumesForScoring is unaffected by duplicates either
      // way, but de-duplicating here keeps this route's own cap check,
      // and its error message, accurate.)
      //
      // Lowercased BEFORE de-duplicating -- opus review found this
      // missing: UUID_PATTERN is case-insensitive (`/i`), so without this,
      // the same resume sent once in each case ("AAAA...") survives
      // `new Set()` as two distinct strings even though Postgres's `uuid`
      // cast normalizes case and treats them as one row. That made this
      // check overcount: a single owned resume sent in two case spellings
      // could spuriously 400 as "too many selected" (false positive on
      // the cap), and two owned resumes in four case-variant spellings
      // could spuriously 404 in setSelectedResumesForScoring's own
      // ownership check (it compares array length against the distinct
      // ids actually locked, which collapses by Postgres's case-
      // insensitive uuid equality, not JS's). Only ever overcounts, never
      // under -- so this was never a way to bypass the cap or escape
      // ownership -- but it's a live false-rejection bug a checkbox UI
      // (child E) would never intentionally trigger, yet could via e.g. a
      // copy-pasted id with different casing.
      const distinctIds = Array.from(new Set((rawIds as string[]).map((id) => id.toLowerCase())));
      if (distinctIds.length > MAX_SELECTED_RESUMES_FOR_SCORING) {
        return badRequest(
          reply,
          "too_many_selected",
          `At most ${MAX_SELECTED_RESUMES_FOR_SCORING} resumes may be selected for scoring at a time.`,
        );
      }

      const result = await setSelectedResumesForScoring(user.id, distinctIds);
      if (!result.ok) {
        if (result.reason === "too_many_selected") {
          // Unreachable given the identical check just above -- kept so
          // this route still answers sensibly (rather than falling
          // through to the 404 below) if that check is ever changed out
          // from under this call. See setSelectedResumesForScoring's own
          // comment for why the cap is enforced at both layers.
          return badRequest(
            reply,
            "too_many_selected",
            `At most ${MAX_SELECTED_RESUMES_FOR_SCORING} resumes may be selected for scoring at a time.`,
          );
        }
        // Same "don't reveal whether it's someone else's" posture as
        // PATCH /resumes/:id above: any id that isn't one of THIS user's
        // own resumes -- missing entirely, or owned by someone else --
        // answers the same 404.
        return reply.code(404).send({
          error: "resume_not_found",
          message: "One or more resume ids do not exist for this account.",
        });
      }

      return { resumes: result.resumes.map(toResumeSummaryResponse) } satisfies ListResumesResponse;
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
