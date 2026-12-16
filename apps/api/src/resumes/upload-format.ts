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
 * TWO CHECKS, AND WHY BOTH:
 *
 *  1. THE DECLARED CONTENT TYPE must be exactly DOCX_CONTENT_TYPE (modulo
 *     case and `; charset=...` parameters -- normalizeContentType). This is
 *     a USABILITY guard, not a security one: `content_type` comes off the
 *     multipart part header and the client chooses it freely.
 *  2. THE BYTES must actually be a Word package -- hasDocxDocumentPart: a
 *     readable zip carrying `word/document.xml`. This is the check that
 *     cannot be talked past, and it is why a PDF renamed to `resume.docx`
 *     and sent with the right content type is still refused.
 *
 * WHY NOT ACCEPT A GENUINE .docx SENT AS application/octet-stream (the
 * obvious loosening, considered and rejected): a few OS/browser
 * combinations with no .docx association send `application/octet-stream`,
 * and check 2 would prove such a file genuinely IS a .docx. But
 * src/resumes/analysis.ts's analyze() dispatches on the DECLARED type
 * (isSupportedResumeContentType), so a resume stored under any other label
 * is one analysis will refuse to parse -- it would be accepted, listed, and
 * silently never produce suggested titles. "Accepted but never analysed" is
 * precisely the over-promise this policy removes (it is why legacy .doc
 * came out of the pickers), so the door's allowlist is kept IDENTICAL to
 * what analysis understands. If a real user ever hits this, the fix is to
 * teach analysis to sniff bytes the way src/matching/scoring.ts already
 * does -- not to widen the door ahead of it.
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
 * Checks one uploaded file against the policy above. Returns `null` when
 * the file is acceptable, or the rejection to answer with.
 *
 * ORDER MATTERS, and is "most specific first": a zero-byte file named
 * `resume.docx` is reported as EMPTY rather than as not-a-.docx, because
 * "that file is empty" tells the user something true and actionable about
 * their own file (they picked a placeholder, or a sync that never
 * finished), where "that isn't a Word document" about a file Word itself
 * wrote would read as the app being broken.
 */
export function checkResumeUploadFormat(
  fileName: string,
  contentType: string,
  bytes: Buffer,
): ResumeUploadRejection | null {
  if (bytes.length === 0) {
    return {
      // Zero-byte uploads were accepted outright before this ticket
      // (file_size=0), and resume analysis on an empty file is guaranteed
      // waste -- an Anthropic call that can only fail or hallucinate.
      error: "empty_file",
      message: `${fileName} is empty (0 bytes). Pick the file again, or re-save it from Word as .docx.`,
    };
  }

  if (normalizeContentType(contentType) !== DOCX_CONTENT_TYPE) {
    return { error: "unsupported_format", message: UNSUPPORTED_RESUME_FORMAT_MESSAGE };
  }

  if (!hasDocxDocumentPart(bytes)) {
    return {
      error: "not_a_docx",
      message: `${fileName} isn't a Word (.docx) document, even though it is labelled as one. Open it in Word or Google Docs and save it as .docx, then try again.`,
    };
  }

  return null;
}
