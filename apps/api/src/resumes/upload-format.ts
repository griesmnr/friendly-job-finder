import { UNSUPPORTED_RESUME_FORMAT_MESSAGE } from "@friendly-job-finder/shared";
import { normalizeContentType } from "./analysis.js";
import { DOCX_CONTENT_TYPE, hasDocxDocumentPart } from "./docx-text.js";

/**
 * THE UPLOAD DOOR: what this app will accept as a resume file, enforced
 * SERVER-SIDE on both upload surfaces -- POST /onboarding/resume (pre-auth,
 * the splash page) and POST /resumes (signed in, the preferences page). See
 * src/resumes/routes.ts, which is this module's only caller.
 *
 * THE POLICY IS .docx ONLY (ticket 87295d9, deciding ticket ccec216,
 * 2026-12-16). Nicole weighed blocking a PDF-only user against warning
 * them and chose BLOCKED, on the reasoning that the honest moment to ask
 * for a format is once, at the door, rather than again later when the user
 * first tries to tailor a resume and is least willing to be interrupted.
 * A PDF is therefore REFUSED here, not stored-with-a-caveat.
 *
 * WHAT WAS TRUE BEFORE THIS MODULE EXISTED: nothing at all was checked.
 * The file pickers suggested ".pdf,.doc,.docx" -- a client-side hint a
 * user bypasses by dragging a file in or renaming one -- and the server
 * stored whatever arrived, `text/plain` included, at any size including
 * zero bytes. That is this ticket's whole reason for existing, so the
 * tests that prove the policy drive the SERVER path (app.inject /a real
 * socket), never the picker's `accept` attribute.
 *
 * TWO CHECKS, WITH VERY DIFFERENT JOBS:
 *
 *  1. THE BYTES must be a Word package -- hasDocxDocumentPart: a readable
 *     zip carrying `word/document.xml`. THIS IS THE GATE, and the only
 *     check that decides anything, because it is the only one a client
 *     cannot talk its way past. It is why a PDF renamed to `resume.docx`
 *     and sent with the right content type is still refused.
 *  2. THE DECLARED CONTENT TYPE (normalized for case and `; charset=...`
 *     parameters) only chooses the WORDING of a refusal: a file that claims
 *     to be a .docx and isn't gets `not_a_docx` ("even though it is
 *     labelled as one"), anything else gets `unsupported_format`. It
 *     decides nothing, because `content_type` comes off the multipart part
 *     header and the client chooses it freely.
 *
 * When check 1 passes, this module reports DOCX_CONTENT_TYPE back as the
 * type to STORE, whatever the client declared -- see the next paragraph.
 *
 * WHY CANONICALIZE RATHER THAN EITHER TRUST OR REQUIRE THE DECLARED TYPE
 * (fable review of 87295d9, finding 2 -- required fix). This module's first
 * version required the declared type to BE DOCX_CONTENT_TYPE, on the
 * reasoning that src/resumes/analysis.ts's analyze() dispatches on the
 * declared type (isSupportedResumeContentType), so storing a .docx under
 * any other label would re-create the accepted-but-never-analysed
 * over-promise this whole policy exists to remove. That reasoning is
 * CORRECT and the reviewer proved it empirically: a .docx stored as
 * `application/octet-stream` makes analyze() return `status: "skipped"`.
 * But the conclusion was wrong, because by the time check 2 has passed THE
 * DOOR HAS ALREADY PROVEN BY BYTES that the file is a Word package -- so
 * the honest thing to store is the true type, not the client's guess at it.
 * Analysis then dispatches correctly with ZERO changes to analysis.ts and
 * no byte-sniffing there.
 *
 * What the old rule actually cost, confirmed against the real route: a
 * GENUINE .docx was refused with "Only Word (.docx) resumes are accepted"
 * -- about the .docx the user had just uploaded, which is unactionable, on
 * the PRE-AUTH door -- when declared `application/octet-stream`, when the
 * part carried NO Content-Type at all (busboy defaults that to
 * `text/plain`), or when mislabelled any other way. Chromium, Firefox,
 * macOS, iOS and Android all map .docx correctly, so exposure is low but
 * not zero: an extension-less file, some Windows-without-Office/Firefox
 * paths, and ANY non-browser client (`curl -F` sends octet-stream). Nicole
 * will not hit it; a friend will. The tell-tale the reviewer spotted is
 * that this branch's own SplashPage.test.tsx types its accepted .docx File
 * as `application/octet-stream`.
 *
 * CANONICALIZING IS NOT WIDENING: a PDF declared octet-stream still fails
 * check 2 and is still refused. The only files this accepts that the strict
 * rule refused are ones already proven to be .docx packages.
 *
 * WHY NOT isSupportedResumeContentType (which already exists): it answers
 * a different question -- "will analysis attempt this?" -- and still says
 * true for `application/pdf`, correctly, because PDFs already stored (and
 * every PDF scoring can read) must keep working. Narrowing it would change
 * resume analysis and scoring behaviour, explicitly out of this ticket's
 * scope. Note too that scoring.ts deliberately consults NEITHER predicate;
 * it dispatches on magic bytes. One predicate does not govern everything
 * here, and this module adds a third on purpose, for the door alone.
 *
 * WHY STRUCTURE, NOT READABILITY: hasDocxDocumentPart checks that the
 * package is shaped like a .docx, not that words can be extracted from it.
 * A valid .docx whose text is empty or over MAX_EXTRACTED_TEXT_CHARS is
 * accepted here and fails LATER, as an analysis outcome (`not_a_docx`,
 * `docx_too_large`) that ticket b112061 surfaces to the user. The door
 * enforces FORMAT; b112061 explains what happened after a file is
 * accepted.
 */

/**
 * The multipart field name a resume file must arrive under. Both clients
 * already send exactly this (apps/web/src/lib/api.ts's uploadResume and
 * addResume both `formData.append("resume", file)`), so requiring it costs
 * no real caller anything -- it only closes the pre-existing hole where
 * ANY part that happened to carry a `filename` became the resume,
 * including the `name` field itself.
 */
export const RESUME_UPLOAD_FILE_FIELD = "resume";

/**
 * A refusal: the `error` code (fixed, safe to log, same posture as every
 * other `badRequest` code in this codebase) plus the `message` a human
 * reads. Every message names what to do next, because a silent 400 is the
 * failure mode this project keeps filing tickets about -- and the pre-auth
 * splash page is the worst possible place to be silent, being a brand-new
 * visitor's first interaction with the app.
 */
export interface ResumeUploadRejection {
  error: string;
  message: string;
}

/**
 * What the door decided: either the file as it should be STORED (its
 * filename, plus the content type the bytes prove it to be -- always
 * DOCX_CONTENT_TYPE, see this module's "WHY CANONICALIZE" note), or the
 * rejection to answer with. Same discriminated-result shape as
 * validateResumeName's FieldResult (src/resumes/name.ts).
 */
export type ResumeUploadFormatCheck =
  | { ok: true; fileName: string; contentType: string }
  | { ok: false; rejection: ResumeUploadRejection };

/**
 * What a refused upload is told when nothing usable arrived under the
 * `resume` field -- no file part at all, a file part under some other
 * field name (read and discarded by collectResumeUploadParts), or a part
 * busboy only classified as a file because it declared
 * `application/octet-stream` with no filename at all. Shared by all three
 * so there is exactly one way to say it.
 */
export const MISSING_RESUME_FILE_MESSAGE = `No resume file was provided. Send the file as a \`${RESUME_UPLOAD_FILE_FIELD}\` part.`;

/**
 * WHAT A TRUNCATED UPLOAD IS TOLD -- and why it is NOT what an oversized
 * or an unsupported one is told (ticket cac43a7).
 *
 * A truncated body is a body that ARRIVED INCOMPLETE: the request ended,
 * or the multipart framing ran out, part-way through. Measured on `main`,
 * both upload routes, with a body whose Content-Length was satisfied but
 * whose closing boundary never came: HTTP 500, `{"statusCode":500,
 * "error":"Internal Server Error","message":"Part terminated early due to
 * unexpected end of multipart data"}` -- busboy's own phrasing, delivered
 * through Fastify's default error handler.
 *
 * That is wrong in three separate ways, which is why this ticket treats
 * it as its own answer rather than folding it into an existing one:
 *
 *  1. IT IS NOT A SERVER FAULT. Nothing in this app failed; a client sent
 *     an incomplete request. A 500 tells a watcher of the logs, and the
 *     person reading the page, that the app is broken when it is not --
 *     and on the pre-auth door that is a brand-new visitor's first
 *     impression.
 *  2. IT IS RETRYABLE, AND NOTHING ELSE ON THIS DOOR IS. A refused format
 *     will be refused again forever: the message has to redirect the user
 *     to a different file. A truncated upload is the SAME file, cut off
 *     by a flaky connection or a closed laptop lid, and the right advice
 *     is the exact opposite -- send it again. A client that cannot tell
 *     the two apart either retries something that can never work or
 *     abandons something that would have worked second time.
 *  3. apps/web ONLY SURFACES A SERVER MESSAGE ON A 400 (lib/api.ts's
 *     readBadRequestMessage), so a 500 is shown as the generic "Something
 *     went wrong. Mind trying again?" -- which is, by luck, roughly the
 *     right advice, but says nothing about what happened and is the same
 *     line the user would see for a genuine server fault.
 *
 * So: 400, with a code of its own, and copy that says "arrived
 * incomplete" and "try again" rather than "wrong format" or "too big".
 * Compare the two neighbours it must stay distinct from:
 *   - OVERSIZED (a 2 GB file, or more than one part): 413, from
 *     @fastify/multipart's own limit errors, unchanged by this ticket.
 *     "What you sent is more than we accept" -- do not resend as-is.
 *   - UNSUPPORTED/EMPTY/NOT-A-DOCX: 400 with its own code, from
 *     checkResumeUploadFormat below. "What you sent is complete and we
 *     read all of it, and it is not a resume we can use."
 *
 * NOT MENTIONING "multipart", "busboy", "boundary" OR ANY LIBRARY is
 * deliberate and not merely tidiness. This is a pre-auth endpoint, so the
 * body of a refusal is the one thing an anonymous caller can always read:
 * it names no component, no path and no parser, and the fixed `error`
 * code carries the detail for logs -- the same posture every other code
 * in this module already takes.
 */
export const TRUNCATED_RESUME_UPLOAD_MESSAGE =
  "That upload arrived incomplete -- it looks like the connection dropped part-way through. Please try uploading it again.";

/** The fixed code for the message above. */
export const TRUNCATED_RESUME_UPLOAD_ERROR = "truncated_upload";

/**
 * WHAT AN OVER-LONG FIELD IS TOLD (ticket cac43a7).
 *
 * busboy does not reject a field value over `limits.fieldSize`: it
 * TRUNCATES it and sets `valueTruncated` on the part, and @fastify/
 * multipart passes that through without erroring for a non-JSON field.
 * Measured before this ticket with busboy's 1 MB default: a 1,200,000-byte
 * `name` answered 400 only because the truncated 1 MB still failed
 * validateResumeName's 200-character cap, and a 1,200,000-byte field under
 * ANY OTHER NAME answered 200 with the truncation silently discarded.
 *
 * So the limit on its own produces no legible response at all, which is
 * why collectResumeUploadParts turns `valueTruncated` into this refusal.
 * It names the field rather than the byte count: the caller chose the
 * field name, and a size in bytes is not something a person composing a
 * form can act on.
 */
export function truncatedFieldRejection(fieldName: string): ResumeUploadRejection {
  return {
    error: "field_too_long",
    message: `The \`${fieldName}\` field is too long. Send a shorter value and try again.`,
  };
}

/**
 * Checks one uploaded file against the policy above, answering with the
 * content type to STORE or with the rejection to send.
 *
 * ORDER MATTERS, and is "most specific first": a zero-byte file named
 * `resume.docx` is reported as EMPTY rather than as not-a-.docx, because
 * "that file is empty" tells the user something true and actionable about
 * their own file (they picked a placeholder, or a sync that never
 * finished), where "that isn't a Word document" about a file Word itself
 * wrote would read as the app being broken.
 *
 * `fileName` is `string | undefined` because @fastify/multipart's type for
 * it lies: busboy classifies a part as a FILE when it has a filename OR
 * when it declares `application/octet-stream`, so a nameless
 * octet-stream field arrives here as a file with `filename === undefined`
 * (fable review, finding 3, cosmetic). An empty one of those used to
 * produce "undefined is empty (0 bytes)"; a non-empty one has no name to
 * store in a NOT NULL column, and is not a resume upload any client of
 * this app makes -- so it answers the same MISSING_RESUME_FILE_MESSAGE a
 * request with no file part at all gets, which is also exactly what `main`
 * answered for it before this ticket.
 */
export function checkResumeUploadFormat(
  fileName: string | undefined,
  contentType: string,
  bytes: Buffer,
): ResumeUploadFormatCheck {
  if (bytes.length === 0) {
    return {
      ok: false,
      rejection: {
        // Zero-byte uploads were accepted outright before this ticket
        // (file_size=0), and resume analysis on an empty file is guaranteed
        // waste -- an Anthropic call that can only fail or hallucinate.
        error: "empty_file",
        message: `${fileName ?? "That file"} is empty (0 bytes). Pick the file again, or re-save it from Word as .docx.`,
      },
    };
  }

  if (fileName === undefined || fileName === "") {
    return {
      ok: false,
      rejection: { error: "missing_file", message: MISSING_RESUME_FILE_MESSAGE },
    };
  }

  // THE CHECK THAT DECIDES. Everything the declared type contributes is
  // below, and only to word the refusal. `fileName` is echoed back so the
  // caller gets it already narrowed to a string by the check above, rather
  // than asserting that narrowing itself.
  if (hasDocxDocumentPart(bytes)) {
    return { ok: true, fileName, contentType: DOCX_CONTENT_TYPE };
  }

  if (normalizeContentType(contentType) === DOCX_CONTENT_TYPE) {
    return {
      ok: false,
      rejection: {
        error: "not_a_docx",
        message: `${fileName} isn't a Word (.docx) document, even though it is labelled as one. Open it in Word or Google Docs and save it as .docx, then try again.`,
      },
    };
  }

  return {
    ok: false,
    rejection: { error: "unsupported_format", message: UNSUPPORTED_RESUME_FORMAT_MESSAGE },
  };
}
