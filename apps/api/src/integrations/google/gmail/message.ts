import { htmlToPlainText } from "../../../sources/html.js";

/**
 * Turning a Gmail `users.messages.get` response into the four fields a
 * classifier needs, and nothing else.
 *
 * WHAT IS DELIBERATELY DROPPED HERE, because dropping it is the privacy
 * story for this whole feature: labels, the thread, every header except
 * From/Subject/Date, every non-text MIME part, and Gmail's `snippet` (which
 * is body content by another name). This app reads a real person's mailbox;
 * the narrowest shape that can still be classified is the one that should
 * travel any further than this function.
 *
 * ATTACHMENTS ARE NEVER FETCHED. That is not merely a policy here, it is
 * structural: `format=full` returns an `attachmentId` for an attachment part
 * and omits its bytes entirely, so the only way to obtain one is
 * `users.messages.attachments.get`, which this module does not implement and
 * must not grow. Parts carrying an `attachmentId` or a filename are skipped
 * below regardless.
 */

/** One email, reduced to what a classifier reads.
 *
 * `sender`, `subject`, `receivedAt` and `bodyText` are named and typed to
 * match `ClassifiableEmail` in src/email/classifier.ts on purpose -- that
 * file's comment names this ticket as the thing that maps onto it. The type
 * is not IMPORTED from there, so that the Gmail integration and the
 * classifier stay independently testable and a Gmail field cannot drift into
 * the prompt by accident. */
export interface GmailMessage {
  /** Gmail's opaque message id. Not content: safe to log, and the only
   * handle by which a specific message can be re-fetched or deduplicated. */
  id: string;
  /** Gmail's opaque thread id. Same reasoning as `id`. */
  threadId: string;
  /** The From header verbatim, display name included
   * ("Acme Careers <no-reply@acme.example>"). Unparsed on purpose: the
   * display name carries much of the signal. Empty string when absent. */
  sender: string;
  /** The Subject header verbatim. Empty string when absent. */
  subject: string;
  /** When Gmail received it. */
  receivedAt: Date;
  /** Plain text: the text/plain part, or the text/html part converted. */
  bodyText: string;
}

/**
 * Hard ceiling on the extracted body, in characters.
 *
 * This is a memory bound on a mailbox scan, NOT the prompt budget -- the
 * classifier applies its own, much smaller, truncation
 * (MAX_EMAIL_BODY_CHARS in src/email/classifier.ts) and owns that decision.
 * Duplicating its number here would mean two places to change and a silent
 * disagreement when only one of them is updated.
 *
 * 200k characters is far beyond any real confirmation email while still
 * bounding a pathological one: a thread with a hundred quoted replies, or a
 * marketing HTML mail whose markup dwarfs its text.
 */
export const MAX_EXTRACTED_BODY_CHARS = 200_000;

/** Thrown when a Gmail response is not shaped the way the API documents. */
export class GmailMessageShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GmailMessageShapeError";
  }
}

interface RawPart {
  mimeType?: unknown;
  filename?: unknown;
  headers?: unknown;
  body?: unknown;
  parts?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Reads one header by name, case-insensitively.
 *
 * Case-insensitive because RFC 5322 field names are, and Gmail echoes
 * whatever the sender wrote: real mail arrives with `From`, `FROM` and
 * `from` all three. Matching the exact spelling would drop the sender for
 * some senders and not others, which is the worst available outcome -- a
 * partial, sender-dependent blindness rather than a visible failure.
 */
export function readHeader(headers: unknown, name: string): string {
  if (!Array.isArray(headers)) return "";
  const wanted = name.toLowerCase();
  for (const entry of headers) {
    const record = asRecord(entry);
    if (record === null) continue;
    if (typeof record.name === "string" && record.name.toLowerCase() === wanted) {
      return typeof record.value === "string" ? record.value : "";
    }
  }
  return "";
}

/**
 * Decodes a Gmail part body, which is base64url (RFC 4648 §5), not plain
 * base64.
 *
 * Node's Buffer accepts "base64url" directly, so no manual `-`/`_`
 * translation is needed. Invalid input decodes to a short or empty string
 * rather than throwing, which is the right failure here: one unreadable
 * part must not abort a 90-day scan.
 */
export function decodeBase64Url(data: unknown): string {
  if (typeof data !== "string" || data === "") return "";
  try {
    return Buffer.from(data, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

/** `<script>`/`<style>` bodies, tags and all.
 *
 * Stripped before the shared htmlToPlainText pass rather than inside it:
 * that helper removes TAGS, so without this the CSS and JavaScript BETWEEN
 * `<style>`/`<script>` tags survives as body text. In a marketing HTML
 * email that is frequently the majority of the message, and it would ride
 * into a classifier prompt as content. The shared helper is not changed
 * because greenhouse.ts and lever.ts depend on its current behaviour and
 * their inputs are job-description fragments, not whole emails. */
const SCRIPT_OR_STYLE_BLOCK = /<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

/** HTML comments, which in Outlook-generated mail hold whole conditional
 * blocks of markup that would otherwise survive tag-stripping as text. */
const HTML_COMMENT = /<!--[\s\S]*?-->/g;

export function emailHtmlToPlainText(html: string): string {
  const withoutDeadWeight = html.replace(SCRIPT_OR_STYLE_BLOCK, " ").replace(HTML_COMMENT, " ");
  // `doubleEncoded: false` is correct for Gmail: a part body decodes to real
  // single-encoded markup, so a pre-decode pass would turn a literal `&lt;`
  // in someone's prose into a `<` and then eat the rest of the sentence as
  // if it were a tag. See sources/html.ts's header.
  return htmlToPlainText(withoutDeadWeight, { doubleEncoded: false });
}

interface CollectedText {
  plain: string[];
  html: string[];
}

/**
 * Walks the MIME tree collecting text, depth-first.
 *
 * Both text/plain and text/html are collected in one pass and chosen between
 * afterwards, rather than returning on the first text/plain found. The
 * reason is multipart/alternative: a sender puts a nearly-empty text/plain
 * part ("Please view this email in an HTML-capable client") alongside the
 * real HTML one, and first-match-wins would classify that sentence instead
 * of the email. Collecting both lets selectBodyText below prefer plain text
 * only when there is actually some.
 *
 * Depth is bounded because the tree comes from a remote party: a
 * deliberately deep multipart nesting would otherwise be an unbounded
 * recursion in a request handler.
 */
function collectTextParts(part: RawPart, into: CollectedText, depth: number): void {
  if (depth > 20) return;

  const body = asRecord(part.body);
  const mimeType = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
  const filename = typeof part.filename === "string" ? part.filename : "";

  // An attachment: `attachmentId` set, bytes absent, and never fetched.
  // A filename on a text part means the same thing (a .txt or .html file
  // attached to the message, not the message's own body).
  const isAttachment = body !== null && typeof body.attachmentId === "string";
  if (!isAttachment && filename === "") {
    if (mimeType.startsWith("text/plain")) {
      into.plain.push(decodeBase64Url(body?.data));
    } else if (mimeType.startsWith("text/html")) {
      into.html.push(decodeBase64Url(body?.data));
    }
  }

  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      const record = asRecord(child);
      if (record !== null) collectTextParts(record as RawPart, into, depth + 1);
    }
  }
}

/** Prefers real text/plain, falls back to converted HTML. See
 * collectTextParts on why "real" means "non-empty once trimmed". */
function selectBodyText(collected: CollectedText): string {
  const plain = collected.plain.join("\n").trim();
  if (plain !== "") return plain;
  const html = collected.html.join("\n");
  return html === "" ? "" : emailHtmlToPlainText(html);
}

/**
 * Parses a users.messages.get (`format=full`) response.
 *
 * Throws GmailMessageShapeError only for the two fields without which the
 * message cannot be identified at all (`id`, `threadId`). Everything else
 * degrades: a message with no Subject header, no From header or no text part
 * yields empty strings, because a real mailbox contains all three and a scan
 * that threw on them would stop on the first odd message rather than
 * delivering the 200 good ones around it. `receivedAt` is the one remaining
 * hard requirement -- see below.
 */
export function parseGmailMessage(raw: unknown): GmailMessage {
  const record = asRecord(raw);
  if (record === null) {
    throw new GmailMessageShapeError("Gmail message response was not a JSON object.");
  }

  const id = typeof record.id === "string" ? record.id : "";
  const threadId = typeof record.threadId === "string" ? record.threadId : "";
  if (id === "" || threadId === "") {
    throw new GmailMessageShapeError(
      "Gmail message response is missing `id` or `threadId`, so the message cannot be identified.",
    );
  }

  const payload = asRecord(record.payload) ?? {};
  const headers = payload.headers;

  const collected: CollectedText = { plain: [], html: [] };
  collectTextParts(payload as RawPart, collected, 0);

  const receivedAt = readReceivedAt(record.internalDate, readHeader(headers, "Date"), id);

  return {
    id,
    threadId,
    sender: readHeader(headers, "From"),
    subject: readHeader(headers, "Subject"),
    receivedAt,
    bodyText: selectBodyText(collected).slice(0, MAX_EXTRACTED_BODY_CHARS),
  };
}

/**
 * When the message arrived, from `internalDate` in preference to the Date
 * header.
 *
 * `internalDate` is Gmail's own receive timestamp in epoch MILLISECONDS (as
 * a string, since it exceeds a JSON-safe integer in Google's own API
 * conventions). It is preferred because the Date header is written by the
 * SENDER: it carries an arbitrary offset, is occasionally absent, and on
 * spam is occasionally a decade out. The header is kept only as a fallback.
 *
 * Throws when neither is usable, and that one IS fatal, unlike the other
 * missing fields: `receivedAt` is the date an application was made for a
 * confirmation email, so a wrong or invented value here becomes a wrong date
 * on a row the user sees. A missing subject degrades a classification; a
 * fabricated date corrupts the record.
 */
function readReceivedAt(internalDate: unknown, dateHeader: string, id: string): Date {
  if (typeof internalDate === "string" || typeof internalDate === "number") {
    const millis = Number(internalDate);
    if (Number.isFinite(millis) && millis > 0) return new Date(millis);
  }
  if (dateHeader !== "") {
    const parsed = Date.parse(dateHeader);
    if (!Number.isNaN(parsed)) return new Date(parsed);
  }
  throw new GmailMessageShapeError(
    `Gmail message ${id} has neither a usable \`internalDate\` nor a parseable Date header, so there is no trustworthy received date for it.`,
  );
}
