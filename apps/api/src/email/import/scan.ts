import type { ApplicationStatus } from "@friendly-job-finder/shared";
import {
  type ApplicationWithCurrentStatus,
  listApplicationsWithCurrentStatus,
} from "../../db/queries.js";
import type { GmailClient } from "../../integrations/google/gmail/client.js";
import {
  DEFAULT_LOOKBACK_DAYS,
  buildApplicationMailQuery,
} from "../../integrations/google/gmail/filter.js";
import type { GmailMessage } from "../../integrations/google/gmail/message.js";
import { sameApplication } from "../../validation/applicationMatchKey.js";
import type {
  ClassifiableEmail,
  EmailApplicationClassifier,
  EmailCategory,
  UncertainReason,
} from "../classifier.js";
import { statusForCategory } from "./status-category.js";
import {
  type EmailStatusChoice,
  type EmailStatusUpdate,
  decideEmailStatus,
  isStatusEligibleMessage,
  statusUpdateForWire,
} from "./status-updates.js";
import {
  type EmailImportMessage,
  type EmailImportScan,
  type EmailImportThreadApplication,
  applyEmailImportStatusUpdate,
  approveEmailImportCandidate,
  claimExaminedMessages,
  filterUnexaminedMessageIds,
  isEmailImportScanComplete,
  listApplicationVerdictMessagesForUser,
  listEmailImportMessagesForScan,
  listEmailImportThreadApplications,
  recordEmailImportVerdict,
  saveEmailImportScanWalk,
  stripNul,
} from "./store.js";
import { sameThreadApplication } from "./thread-grouping.js";

/**
 * THE SCAN ENGINE (ticket d558d48, epic c7015f7): the part of the email
 * import that walks a mailbox, and the only place the four merged
 * foundations meet.
 *
 * It owns no policy of its own. The window bound and the filter are
 * d50845b's (buildApplicationMailQuery); the applied/not-applied decision is
 * ce48a37's (decideFromReading, called inside the classifier); the dedup
 * rule is ed55128's (sameApplication) -- applied here over the already-
 * fetched applications array (matchingApplications), not via a second
 * database round trip through findApplicationMatchesForEmailImport, which
 * ticket 8cbe57b's review found being paid once per unsettled message; the
 * token refresh and the 401 rule are fe288d1's and 881ceef's, inside the
 * Gmail client. What this file adds is the ORDER those are called in, the
 * per-request work budget, and the arithmetic of the counts the response
 * carries.
 *
 * -----------------------------------------------------------------------
 * WHY A SCAN IS MANY REQUESTS AND NOT ONE
 * -----------------------------------------------------------------------
 *
 * One classification is an Anthropic call of a second or two, and a first
 * 90-day scan of a real mailbox is a few hundred emails. There is no HTTP
 * request in which that finishes. So each request does a BOUNDED amount of
 * work (MESSAGE_BUDGET_PER_REQUEST below), writes what it learned, and
 * reports what is left; the client comes back for the rest. Resumability is
 * not a feature bolted onto this design, it IS the design -- which is also
 * what makes "survives a closed laptop" true for free, since the state
 * between requests is entirely in the database.
 */

/**
 * How many messages one request will fetch and classify.
 *
 * Chosen against the two real limits. At ce48a37's measured ~1-2s per
 * classification this is well inside any proxy's idle timeout, and at its
 * measured $0.00236/email it is well under a cent of spend per request --
 * so a user who closes the laptop mid-scan loses, at worst, the work of one
 * request. Raising it trades a longer-held request for fewer round trips;
 * nothing here depends on the exact number.
 */
export const MESSAGE_BUDGET_PER_REQUEST = 25;

/** Ids per Gmail list page. Below GMAIL_MAX_PAGE_SIZE on purpose: the walk
 * is bounded by the client's own page cap, and a smaller page makes the
 * cursor a finer-grained resume point. */
export const LIST_PAGE_SIZE = 100;

/**
 * How many times one request will call listMessageIds before giving up and
 * reporting what it has.
 *
 * Each call is itself a walk of up to the client's own page cap, so this is a
 * bound on a bound. It exists only so that a re-scan of a very large,
 * entirely-already-classified mailbox -- where every listing is immediately
 * emptied by the claim step -- cannot hold one request open indefinitely
 * walking free pages. The scan simply continues on the next request.
 */
export const LIST_CALLS_PER_REQUEST = 10;

export interface EmailImportScanDeps {
  /** A Gmail client bound to one user's stored grant. Built per request so
   * the 401 latch is per operation, as d50845b requires. */
  gmailClientForUser(userId: string): GmailClient;
  classifier: EmailApplicationClassifier;
  /** Messages read and classified per request. Defaults to
   * MESSAGE_BUDGET_PER_REQUEST. Nothing but a test should set it. */
  messageBudget?: number;
}

/**
 * THE WINDOW'S START, computed exactly the way buildApplicationMailQuery
 * computes the `after:` bound it hands Gmail -- SECOND-TRUNCATED, from the
 * same arithmetic.
 *
 * It has to be the same value to the second, not merely about the same.
 * The out-of-window guard below compares every message's receivedAt against
 * this; a window start even a few hundred milliseconds finer than the bound
 * Gmail actually received would make a message that legitimately matched
 * `after:` look like it came from outside the window, and the guard would
 * silently discard real mail at the boundary. test/email-import.test.ts
 * asserts the query string and this function agree, so they cannot drift.
 */
export function emailImportWindowStart(windowEnd: Date, lookbackDays: number): Date {
  return new Date(Math.floor((windowEnd.getTime() - lookbackDays * 86_400_000) / 1000) * 1000);
}

export { DEFAULT_LOOKBACK_DAYS };

/**
 * THE GMAIL -> CLASSIFIER ADAPTER, and item 7 of this ticket's refined
 * scope: d50845b matched the classifier's four field names STRUCTURALLY,
 * without importing from src/email/ (another agent held that directory at
 * the time), and asked this ticket to either make the import real or test
 * that the shapes agree.
 *
 * This makes it real. The function is a cast in behaviour and a PROOF in
 * type-checking: it accepts a GmailMessage and returns a ClassifiableEmail,
 * so the day either shape changes a field name or a type, this line stops
 * compiling -- which is strictly stronger than a runtime test, though
 * test/email-import.test.ts carries one of those too for the field SET.
 *
 * It deliberately narrows rather than passes the whole message through: a
 * GmailMessage carries `id` and `threadId`, which are Gmail-specific
 * handles the classifier must never see (see ClassifiableEmail's own
 * comment on why a Gmail field in the prompt is the thing to prevent).
 */
export function toClassifiableEmail(message: GmailMessage): ClassifiableEmail {
  return {
    sender: message.sender,
    subject: message.subject,
    receivedAt: message.receivedAt,
    bodyText: message.bodyText,
  };
}

/**
 * One DNS label: Unicode letters/numbers, optionally hyphenated in the
 * middle (never starting or ending in a hyphen -- the actual DNS rule), plus
 * "_" allowed ANYWHERE in the label including the edges. Used below as a
 * building block, not exported -- this is not a hostname validator, see
 * senderDomain()'s own comment on why a label is allowed to stand alone with
 * no TLD.
 *
 * `\p{L}\p{N}`, NOT `a-z0-9` (ticket 036c3c6, round 2 -- opus review
 * `0c3965c`): the first cut of this fix used the ASCII-only class, which is
 * a REGRESSION OF THE EXACT SHAPE this ticket exists to eliminate, with the
 * sign flipped into the MORE DAMAGING direction. Because the match is
 * unanchored, a character outside the class does not fail the match, it
 * just ENDS it -- correct for trailing junk, wrong for "the rest of a
 * non-ASCII domain". So `jobs@münchen.example` silently became `m`,
 * and `jobs@日本.jp` became `jp`: every raw-IDN sender for a given
 * TLD collapsed into the SAME bucket. The original bug SPLIT one employer
 * across two buckets, which Nicole sees as a visible duplicate row; this one
 * MERGED distinct employers into one bucket, which produces no error, no
 * log line, and no visible artefact at all -- exactly the property that made
 * this ticket worth raising three times. `\p{L}\p{N}` (with the "u" flag
 * on DOMAIN_PATTERN below) fixes this without reopening the ASCII
 * junk-family fix: none of the 45 junk-family test cases is a letter or a
 * number, so they all stay green.
 *
 * `\p{M}` IN CONTINUATION/FINAL POSITION ONLY, NEVER AT LABEL START (ticket
 * 036c3c6, round 3 -- opus review `0c3b6cc`): round 2's `\p{L}\p{N}` fix
 * improved "münchen" from "m" to "mu" but did not close the class -- a
 * combining mark is a THIRD member of the same truncation family, and the
 * most damaging one measured yet, because it is how LIVE delegated IDN TLDs
 * write ordinary text in NFC, not just an edge case of decomposed Latin:
 * "jobs@example.भारत" (delegated 2014) truncated to "example.भ", because
 * DEVANAGARI VOWEL SIGN AA (`\p{Mc}`) is the SECOND code point of "भारत" and
 * is not `\p{L}` or `\p{N}` on its own. A combining mark is never stray
 * trailing junk -- it always belongs to the character before it, so
 * dropping it is indistinguishable from dropping a letter, which is exactly
 * the MERGE failure this ticket exists to eliminate: round 2's own
 * non-identifier test table proved this precisely backwards, asserting that
 * "acme.examplé" (NFD: "e" + U+0301) and "acme.example" are the SAME domain.
 * `\p{M}` is allowed to repeat and to end a label, but NOT to start one --
 * a label's first character still comes from the no-`\p{M}` set above,
 * because a combining mark with nothing before it has nothing to combine
 * with (the same reasoning that excludes a leading "-"). This keeps
 * "junk immediately after the @" (the round-1 bonus case) working exactly
 * as before: a mark right after "@", with no preceding label character to
 * attach to, is skipped the same way any other non-starting character is,
 * and the match begins at the next valid label-start character instead.
 *
 * THE "_" DECISION, MADE EXPLICITLY rather than left to fall out of the
 * class: "_" is included, anywhere in the label. ONE reason, not two --
 * main's old end-anchored regex never restricted domain characters at all,
 * so "acme_corp.example" already survived as "acme_corp.example" before
 * this ticket touched anything; EXCLUDING "_" now would be a NEW truncation
 * of the same shape this ticket was raised over, just for a different
 * character. test/email-import.test.ts's IDN table pins this with
 * "jobs@acme_corp.example" -> "acme_corp.example".
 *
 * A second reason appeared in an earlier version of this comment (round 2)
 * -- that "_"-led labels are real in mail-adjacent DNS, citing
 * DKIM/ACME-challenge records such as "_dmarc.example.com" -- and the
 * review of round 2 correctly called it unsound: those are TXT/service
 * labels, and no mail is ever FROM "_dmarc.example.com" -- it is never an
 * addr-spec domain in a From header, so it can never actually reach this
 * function. Removed rather than left standing beside the sound reason,
 * so a future reader does not lean on it.
 */
const DOMAIN_LABEL = "[\\p{L}\\p{N}_](?:[\\p{L}\\p{N}\\p{M}_-]*[\\p{L}\\p{N}\\p{M}_])?";

/**
 * A domain: one or more DOMAIN_LABELs joined by ".". NOT anchored to start
 * or end of string -- see senderDomain()'s own comment on why an anchor is
 * the bug this ticket (036c3c6) exists to remove.
 *
 * FLAGS: "u" is load-bearing for two reasons, neither of them case-folding
 * -- it is what makes the `\p{...}` escapes above legal syntax at all, and
 * it switches the engine from UTF-16-code-unit iteration to CODE-POINT
 * iteration, which is what makes an astral character (one outside the Basic
 * Multilingual Plane, like the 😀 emoji in the test's non-identifier
 * samples) match or fail to match as ONE unit rather than as two stray
 * surrogate halves.
 *
 * "i" IS NOT LOAD-BEARING HERE, despite an earlier version of this comment
 * (round 2) claiming it was needed because "i alone does not case-fold
 * non-ASCII scripts correctly" -- measured false: `iu` and `u` behave
 * identically across "MÜNCHEN", "Ωmega", "ſharp" and "Åelvin", because
 * `\p{L}` already matches both cases of every script by construction and
 * the actual folding happens afterward, in senderDomain()'s
 * `.toLowerCase()` on the matched substring. "i" is kept anyway because it
 * is harmless and documents intent, but the comment should not claim it
 * does work it does not do -- a correction recorded here on purpose, in a
 * file where comments are the durable record and an earlier version of
 * this one got it wrong with full confidence.
 *
 * Deliberately carries neither "g" nor "y": this RegExp is built once at
 * module load and reused across every call, and either flag would give it
 * mutable `lastIndex` state shared across requests -- a real hazard for a
 * module-level regex, avoided here because `.exec()` is only ever called in
 * a way that does not depend on that state.
 */
const DOMAIN_PATTERN = new RegExp(`${DOMAIN_LABEL}(?:\\.${DOMAIN_LABEL})*`, "iu");

/**
 * THE DOMAIN OF A From HEADER, lowercased, or null when there isn't one.
 *
 * Parsed from the last "@" of the LAST angle-bracketed group when there is
 * one, and of the whole string otherwise, because a display name may itself
 * contain an "@" ("nicole@home <careers@acme.example>") and taking the FIRST
 * one would attribute that mail to the wrong domain. Null -- rather than a
 * guess or an empty string -- for anything with no address in it at all, so
 * the per-domain breakdown has one honest "could not tell" bucket instead of
 * a fake domain.
 *
 * THE DOMAIN ITSELF IS MATCHED POSITIVELY (ticket 036c3c6), not carved out by
 * anchoring a regex on end-of-string and then cleaning known trailing junk.
 * Three tickets in a row -- 77ee545, fdeb402, this one -- each found a
 * DIFFERENT trailing character that defeated the old
 * `/<([^<>]*)>\s*$/` anchor plus a `[>;,\s]+$` cleanup: a NUL, then ASCII
 * punctuation (`. " : | ) ]`), then invisible Unicode format/control
 * characters (zero-width space, left-to-right mark, word joiner, soft
 * hyphen, U+0001, U+007F). Every one of those is a NEW bug under an
 * end-anchored regex, because any character the cleanup class does not name
 * survives into the domain untouched -- and stores in Postgres without
 * complaint, so there is no error, just a real employer silently split
 * across two sender-domain buckets.
 *
 * Matching what a domain actually looks like (DOMAIN_PATTERN, searched from
 * just after the "@" rather than anchored anywhere) makes trailing junk of
 * ANY kind simply not part of the match, for the whole class at once rather
 * than one character at a time -- the fix suggested as "probably right" in
 * 036c3c6: anchoring on end-of-string is what made every new trailing
 * character a new ticket. It also means invisible junk BEFORE the domain
 * (e.g. a stray mark right after "@") is handled the same way, for free.
 *
 * DOES NOT require a TLD: "careers@null" really is the four-character domain
 * "null", not a parse failure -- test/email-import.test.ts's
 * "careers@null" case depends on this, so DOMAIN_LABEL alone (no leading
 * dot-label required) is deliberate, not an oversight.
 *
 * DOMAIN_LABEL IS UNICODE (`\p{L}\p{N}`, plus `\p{M}` in continuation/final
 * position), NOT ASCII-ONLY -- see its own comment for the round-2 and
 * round-3 regressions (ticket 036c3c6) this is the fix for: an ASCII-only
 * class makes an unanchored match TRUNCATE on the first non-ASCII letter or
 * digit instead of failing (round 2), and even the Unicode-letter fix still
 * truncated on the first COMBINING MARK -- which is how live delegated IDN
 * TLDs write ordinary text, not an edge case -- because a mark is not
 * `\p{L}` or `\p{N}` on its own (round 3). Both truncate rather than fail,
 * which MERGES distinct employers into one sender-domain bucket with no
 * error at all. That is a worse failure than the original trailing-junk
 * bug, not a smaller version of it.
 *
 * Junk is excluded from the DOMAIN simply by never being matched; it is NOT
 * stripped from the stored `sender` column (beyond the NUL fdeb402 already
 * strips via stripNul), and this does not add any new uncertain/flagged path
 * for a header carrying such junk. Same call as fdeb402 made for the NUL
 * case, which generalises here: a stray invisible byte picked up in
 * transport is not a reason to hide a real application. See cleanSender's
 * own comment below for where that call was made.
 *
 * NFC-NORMALISED BEFORE MATCHING (ticket 6c57824, following up on 036c3c6
 * round 3/4's `\p{M}` decision -- opus review `0b366ac`). Round 3 permitted
 * a combining mark to END a label because the alternative -- excluding it --
 * silently deletes a letter from a legitimately marked domain, the MERGE
 * direction this whole ticket family exists to eliminate. But permitting it
 * is itself only the better side of a trade, not a resolution: "example" +
 * U+0301 and "examplé" are the SAME byte sequence once combined, so nothing
 * in the bytes distinguishes "a mail system appended one stray mark" from
 * "the domain's own last letter is accented" -- round 3's kill-shot test
 * pins the two as DIFFERENT domains, which means an appended stray mark now
 * SPLITS one employer into two buckets instead of merging it into another
 * employer's. A split is visible (a duplicate row), which is why round 3
 * chose it over the merge -- but it is still wrong, and preventable.
 *
 * `.normalize("NFC")`, run once here before any matching happens, makes
 * "example" + U+0301 and "examplé" canonically IDENTICAL strings, so they
 * match to the identical domain and the trade dissolves instead of merely
 * tilting the right way. This is not a preference this codebase is
 * asserting: IDNA2008 (RFC 5891 section 5.2, "Conversion of a Label to and
 * from Unicode") REQUIRES an internationalised domain label to be NFC before
 * it is used or compared at all -- two differently-normalised spellings of
 * one domain are not two domains under the standard that defines what a
 * domain label is, any more than "ACME.EXAMPLE" and "acme.example" are (this
 * function already folds that second kind of equivalence with
 * `.toLowerCase()` below). Normalising is how an IDNA2008-aware resolver
 * would treat these two headers as naming the same domain, which is a
 * stronger claim than "this codebase prefers one bucket over two."
 *
 * Applied to the WHOLE header before the bracket/`@` parsing below, not
 * just to the matched domain substring afterward. This is a CHOICE, not a
 * default forced by anything being immune to NFC -- normalising only the
 * matched domain substring, after extraction, would close one real (if
 * vanishingly realistic) exposure described below and still pass every
 * test in this file. Whole-header placement is kept anyway, for the
 * simpler invariant it buys every line below: by the time bracket
 * extraction, trimming, the `@` split and DOMAIN_PATTERN run, the string
 * they are all working over is already canonical, so nothing downstream
 * (including anything this function grows into later) has to remember to
 * normalise its own slice of the input separately.
 *
 * CORRECTION (ticket 6c57824 review): an earlier version of this comment
 * claimed "NFC does not touch `<`, `>`, `@`, `.`, or ASCII in general
 * (there is no canonical composition involving them)". That is FALSE, and
 * the whole-header choice above does not depend on it being true. U+0338
 * COMBINING LONG SOLIDUS OVERLAY composes canonically with the character
 * immediately before it into a single symbol for several ASCII
 * punctuation marks, including the two this function parses on: `<` +
 * U+0338 -> U+226E NOT LESS-THAN, and `>` + U+0338 -> U+226F NOT GREATER-
 * THAN (also, off this function's parsing path: `=` + U+0338 -> U+2260 NOT
 * EQUAL TO. Those three are the ONLY ASCII characters U+0338 composes with
 * -- measured across U+0020-U+007E. An earlier version of this correction
 * also listed `;` -> U+037E and `` ` `` -> U+1FEF, which is WRONG AND
 * BACKWARDS: U+037E GREEK QUESTION MARK and U+1FEF GREEK VARIA are
 * SINGLETON decompositions, and singletons are never recomposed, so
 * `NFC(U+037E)` IS an ASCII `;` and `NFC(U+1FEF)` IS an ASCII backtick --
 * NFC PRODUCES those two characters, it does not consume them. Neither
 * `;` nor `` ` `` composes with any combining mark in U+0300-U+036F at
 * all.) So a `<` or `>` immediately followed by
 * U+0338 in the RAW header is consumed by this function's own
 * `.normalize("NFC")` call before the bracket regex ever sees it, the
 * same as any other canonical composition.
 *
 * MEASURED CONSEQUENCE, and why this is a comment correction rather than a
 * code change: `Acme HR <[U+0338]jobs@acme.example> (contact@other.example)`
 * -- a stray U+0338 glued to the OPENING bracket -- loses that bracket to
 * NFC, so the LAST bracketed group becomes the parenthetical instead of
 * the real address, and this function now returns "other.example" where
 * main (unnormalised) would have found "acme.example". This needs BOTH a
 * literal U+0338 glued directly onto `<` or `>` in a real From header (no
 * mail system does this -- it is not a stray trailing mark a transport
 * layer would append, it has to land adjacent to a specific syntax
 * character) AND a second `@` after the affected bracket for the answer
 * to differ at all: with no second `@`, the unanchored positive match in
 * DOMAIN_PATTERN recovers the same domain either way.
 *
 * The no-new-merge sweep this ticket ran -- every codepoint U+0000-U+2FFFF
 * at 8 insertion positions -- DID reach this case: templates 7 and 8 glue
 * one codepoint onto `<` and onto `>` with `(contact@other.example)`
 * trailing, and U+0338 surfaced there as one codepoint out of 196,608.
 * What did not flag it was the sweep's CRITERION, not its coverage: that
 * criterion asked whether the new output collapses onto the clean baseline
 * -- i.e. whether NFC MERGES two distinct domains -- and U+0338 does the
 * opposite, yielding a different bucket rather than a shared one. A split,
 * not a merge. An earlier version of this comment blamed the sweep's
 * coverage instead, which was false.
 *
 * Given that exposure is close enough to zero to be worth naming rather
 * than fixing, the choice above stands: whole-header normalisation is kept
 * for the "my input is canonical from here on" invariant, not because `<`
 * and `>` are untouchable -- they are not, in this one documented case.
 *
 * It does NOT make `\p{M}` in DOMAIN_LABEL redundant: NFC only recomposes
 * sequences that have a PRECOMPOSED equivalent in the Unicode Character
 * Database (an accented Latin letter, mostly). Devanagari vowel signs,
 * Thai tone marks and Arabic harakat -- round 3's actual regression rows
 * -- have no precomposed form to recompose into; NFC leaves "भारत" exactly
 * as it was, so `\p{M}` in continuation/final position is still what keeps
 * those domains from truncating. The two fixes cover disjoint cases: NFC
 * collapses decomposable Latin-style sequences to one bucket; `\p{M}`
 * keeps non-decomposable scripts from truncating at all.
 *
 * NOT applied to the stored `sender` column -- see cleanSender's own comment
 * in the caller for the argument, which is the reverse of this one: the
 * domain is the bucketing key and must be canonical for bucketing to work;
 * `sender` is DOCUMENTED as the From header VERBATIM (see
 * EmailImportCandidate.sender below) and PINNED as such by
 * test/email-import.test.ts's "the stored sender is verbatim (NFD intact),
 * while sender_domain is NFC-canonical" (ticket 6c57824) -- added because
 * the pre-existing NUL-strip test is pure ASCII and cannot tell "verbatim"
 * apart from "also NFC-normalised." NFC normalisation of two
 * canonically-equal spellings is invisible to a human reader by
 * construction (that is what canonical equivalence means), so there is no
 * user-visible gain to set against breaking "verbatim."
 *
 * NOT RETROACTIVE (ticket 6c57824 review): `sender_domain` is PERSISTED at
 * scan time, and classifyEmailImportMessages buckets on the STORED column
 * (store.ts's MESSAGE_SELECT -> mapMessageRow), not on a value re-derived
 * from `sender` on read. A row examined before this change keeps its
 * pre-6c57824 spelling of `sender_domain` until the message is re-examined
 * by a later scan -- there is no backfill, the same choice rounds 1-3 of
 * 036c3c6 made for their own fixes. Realistic exposure is near zero (this
 * is a NEWLY-discovered combining-mark/NFC distinction, not a
 * previously-wrong value worth correcting at rest), consistent with this
 * project's general stance of fixing the derivation going forward rather
 * than rewriting history.
 */
export function senderDomain(sender: string): string | null {
  const normalised = sender.normalize("NFC");
  const bracketed = [...normalised.matchAll(/<([^<>]*)>/g)];
  const address = (bracketed.length > 0 ? bracketed[bracketed.length - 1][1] : normalised).trim();
  const at = address.lastIndexOf("@");
  if (at < 0) return null;
  const match = DOMAIN_PATTERN.exec(address.slice(at + 1));
  return match === null ? null : match[0].toLowerCase();
}

/**
 * THE STATUS AN APPROVED IMPORT STARTS AT -- and, since ticket 904e7bc, the
 * status an email implies for an application that ALREADY EXISTS.
 *
 * MOVED to ./status-category.ts and re-exported here, unchanged in
 * behaviour. It had to move: ./status-updates.ts needs the same mapping, and
 * this module imports that one, so leaving the function here would have been
 * either an import cycle or (worse) a second copy of the rule. One answer to
 * "what does this email mean about status", used by both halves of the scan
 * -- which is what makes Nicole's one-button decision true ("same email,
 * same classification, same cost") rather than merely claimed.
 *
 * Re-exported rather than relocated at every call site so ./routes.ts and
 * the tests that import it from here are untouched.
 */
export { statusForCategory };

/** One approvable row. No subject, no body, no model-authored evidence --
 * see the migration header on what is deliberately not stored or returned. */
export interface EmailImportCandidate {
  /** The email_import_messages row id -- what approve-one takes. */
  id: string;
  company: string;
  /** NULL when the email named no job title -- still approvable as of ticket
   * a4a782c, and rendered as an explicit unknown rather than a blank. */
  role: string | null;
  /** The From header verbatim, so the row names its sender to a human. */
  sender: string;
  senderDomain: string | null;
  /** ISO 8601 (JSON has no Date). */
  receivedAt: string;
  category: EmailCategory;
  /** The share of the reply's belief on the applied side, 0-100. NOT
   * "how sure the model was" -- see EmailApplicationVerdict. */
  applicationConfidence: number;
  /** The status the application is created at -- by the scan itself since
   * ticket 762db9a, and by approve-one before that. Same mapping either way
   * (statusForCategory), which is what keeps the two paths from disagreeing
   * about what one email means. */
  suggestedStatus: ApplicationStatus;
}

/**
 * ONE APPLICATION THE SCAN ITSELF CREATED (ticket 762db9a, epic 4ac17ee).
 *
 * NAMED RATHER THAN COUNTED, for the reason `statusUpdates` is named: the
 * applications ARE the output of an inverted import, and a client that is
 * told only "4 created" cannot show her WHICH four, nor refresh the rows it
 * now has to display. A count is also carried (`createdCount`) because the
 * decision about naming-versus-counting on screen is the client's, taken
 * against its own threshold, exactly as NAME_UPDATED_APPLICATIONS_UP_TO
 * already works for the status half.
 *
 * Carries no subject, no body and no model-authored evidence sentence, for
 * exactly the reasons EmailImportCandidate carries none.
 */
export interface EmailImportCreatedApplication {
  /** The email_import_messages row the application was created from -- the
   * group's representative when thread grouping collapsed a conversation. */
  messageId: string;
  applicationId: string;
  /** The APPLICATION's own company and role, as inserted. */
  company: string;
  role: string | null;
  /** The status it was created at. */
  status: ApplicationStatus;
}

/**
 * ONE EMAIL THE CLASSIFIER COULD NOT RESOLVE CONFIDENTLY -- the population the
 * inverted flow deliberately does NOT create (ticket 762db9a).
 *
 * A POPULATION AND NOT ONLY A TALLY, which is the difference between this and
 * `uncertainCount`. The PM's standing assumption on this ticket is that
 * confident candidates are created and uncertain ones are not, kept "as a short
 * 'we weren't sure about these' list she can open" -- and a count is not a list.
 * Nicole has not ruled on the assumption; see `createApplicationsFromScan` for
 * where the flip lives and why listing these is what makes it one line rather
 * than a fork.
 *
 * `company` IS NULLABLE HERE AND NOT ON EmailImportCandidate, and the
 * difference is the whole reason this is its own type: `no_company` is one of
 * the two ways a reading lands in this bucket (see decideFromReading), so the
 * narrowing EmailImportCandidate relies on does not hold for these rows.
 */
export interface EmailImportUncertainCandidate {
  /** The email_import_messages row id. */
  id: string;
  /** NULL when the extraction, rather than the reading, is what failed. */
  company: string | null;
  role: string | null;
  /** The From header verbatim, so the row names its sender to a human. */
  sender: string;
  senderDomain: string | null;
  /** ISO 8601. */
  receivedAt: string;
  category: EmailCategory;
  applicationConfidence: number;
  /**
   * WHICH of the two ways this landed here -- `low_confidence` (the reading
   * was split) or `no_company` (the reading was confident and the extraction
   * failed). Carried because the two want completely different fixes, which is
   * the same reason decideFromReading distinguishes them at all.
   *
   * NULL only for a row written before the column existed.
   */
  reason: UncertainReason | null;
}

/**
 * ONE SENDER DOMAIN'S NUMBERS -- the second of the two checks d50845b's
 * review asked this ticket to carry.
 *
 * The open question it exists to settle is whether the three high-volume job
 * boards in APPLICATION_MAIL_FILTER's sender list earn their place or should
 * be "cut first": they are the domains most likely to flood a scan with
 * digests that cost a classification each and produce nothing. That question
 * is answered by the RATIO, which is why this carries three counts and not
 * just the one the scope line asks for.
 *
 * `candidates` counts every message this domain produced with an
 * `application` verdict -- including ones already approved or already
 * tracked, which are candidates this domain found, not failures. The
 * `rows` array in the response is the narrower "still approvable" set and
 * will not add up to these numbers; that is intended.
 */
export interface EmailImportSenderDomainCount {
  /** null when the From header carried no parseable address. */
  domain: string | null;
  candidates: number;
  uncertain: number;
  notApplication: number;
  total: number;
}

export interface EmailImportScanResponse {
  scanId: string;
  /** ISO 8601. */
  windowStart: string;
  windowEnd: string;
  lookbackDays: number;
  /**
   * CONFIDENT CANDIDATES THAT HAVE NOT BECOME AN APPLICATION -- and, since the
   * inversion (ticket 762db9a), NORMALLY EMPTY.
   *
   * Its derivation is untouched by that ticket: confident, company known, not
   * already tracked, not already created, not set aside, one per Gmail thread.
   * What changed is what stands behind it. The scan now CREATES from exactly
   * this list before the response is built, so by the time a client reads it
   * every row in it has an `application_id` and has moved to `createdCount` --
   * which is why an empty `rows` on a scan that found plenty is the correct,
   * expected reading rather than a scan that found nothing.
   *
   * DELIBERATELY NOT REDEFINED AND DELIBERATELY NOT REMOVED. It is a published
   * wire field; giving it a new meaning in place would be a silent contract
   * change of the kind this response's counts exist to prevent, and removing it
   * is the web child's business, not this ticket's. Left as the honest answer to
   * "what did this scan find that is still uncreated", which after a settled
   * step is nothing -- and which is non-empty exactly when something refused to
   * be created, so it keeps working as the alarm it always was.
   */
  rows: EmailImportCandidate[];
  /**
   * WHAT THIS SCAN CREATED (ticket 762db9a) -- the output of the inverted
   * flow, named.
   *
   * Scoped to the applications created by the request being answered, not to
   * every application this scan's mail ever produced: the client's job is to
   * add these to a list it is already holding, and a cumulative list would make
   * it re-add rows on every resume. The cumulative figure is `approvedCount`,
   * which has always meant "created out of this scan's messages" and still
   * does.
   */
  createdApplications: EmailImportCreatedApplication[];
  /** `createdApplications.length`, carried so a client can decide to count
   * rather than name without walking the list. */
  createdCount: number;
  /**
   * THE EMAILS THE SCAN READ AND DID NOT ACT ON (ticket 762db9a) -- the same
   * population `uncertainCount` tallies, as a list.
   *
   * See EmailImportUncertainCandidate. The count stays, and stays first in this
   * interface, because every existing client reads it; this is the list beside
   * it, not a replacement for it.
   */
  uncertainRows: EmailImportUncertainCandidate[];
  /**
   * THE HONEST COUNT (Nicole's "show confident ones, count the rest",
   * recorded on this ticket): how many emails in this window the classifier
   * read and could not resolve confidently.
   *
   * `not_application` verdicts are NOT in here, and that exclusion is the
   * point. They are the "this was never an application" bucket -- a
   * newsletter, a forwarded posting -- and folding them in would inflate
   * this number with mail the user has no reason to think about, which is
   * precisely the failure epic c7015f7 warns about for long lists. Nor are
   * `skipped` messages, which nothing looked at; those are
   * `skippedCount` below.
   */
  uncertainCount: number;
  /** Read and confidently found not to be an application. Reported so the
   * uncertain count above can be read as the narrow thing it is. */
  notApplicationCount: number;
  /**
   * CONFIDENT CANDIDATES OF THIS SCAN THAT NOW HAVE AN APPLICATION -- the
   * cumulative figure, across every request of this scan.
   *
   * Named `approvedCount` from when approving was how a candidate became an
   * application; since ticket 762db9a the scan creates them itself and the
   * number means "created", which is the same fact about the same column
   * (`application_id IS NOT NULL`). Kept under its published name rather than
   * renamed, for the reason `rows` is kept.
   */
  approvedCount: number;
  /**
   * Candidates whose approved application the user has since DELETED
   * (ticket 945e806) -- examined, paid for, and never offered again.
   *
   * Its own count rather than silence, so the arithmetic of this response
   * still adds up: without it these rows would be examined, be counted as
   * candidates by their sender domain, and appear in none of the buckets a
   * reader can see -- which is the exact "the numbers don't add up" confusion
   * `skippedCount` and `notApplicationCount` exist to prevent. And its own
   * count rather than folded into `approvedCount`, because the two say
   * opposite things: one is "this became a row on your dashboard", the other
   * is "it did and you removed it".
   */
  applicationDeletedCount: number;
  /**
   * ROWS THE USER SET ASIDE WITHOUT DECIDING (ticket c62e5f7) -- skipped, and
   * therefore not offered again, but NOT settled.
   *
   * One per ROW she skipped, not per message: a skipped conversation counts
   * once however many of its emails stand behind it, which is the same unit
   * `rows` itself is in (see ThreadCandidateGroup.dismissed).
   *
   * THE ONE COUNT HERE THAT IS STILL PENDING WORK. Every other non-`rows`
   * bucket on this response is finished with -- approved, already tracked,
   * deleted on purpose, not an application at all. These are the opposite:
   * Nicole's framing is that skipping is DEFERRAL ("they can be left until
   * the user wants to decide"), so these are decisions she still owes, which
   * is why countPendingEmailImportDecisions adds them in rather than
   * excluding them. A count that dropped them would tell her she was finished
   * when she was not, which is the one failure that count exists to prevent.
   *
   * Its own count rather than silence, for the reason `applicationDeletedCount`
   * has one: the arithmetic of this response has to add up.
   */
  dismissedCount: number;
  /** Confident candidates the tracker already holds -- ed55128's rule said
   * so. This is the number that makes a steady-state re-scan read as
   * "nothing new" rather than as "found nothing". */
  alreadyTrackedCount: number;
  /**
   * CANDIDATES ANOTHER MESSAGE IN THE SAME GMAIL THREAD ALREADY STANDS FOR
   * (ticket 7e57bb7, step 3) -- the emails this scan read, believed, and
   * deliberately did not offer a second row for.
   *
   * Covers both halves of the grouping rule: a message collapsed into the row
   * this scan IS offering for its thread, and a message whose thread already
   * produced an application on an earlier scan. Both are "one conversation,
   * one application" in action.
   *
   * ITS OWN COUNT, for the reason `applicationDeletedCount` and
   * `statusUnchangedCount` have one: the arithmetic of this response has to
   * add up, and a confidently-classified, paid-for candidate that appears in
   * no bucket a reader can see is the exact "the numbers don't add up"
   * confusion those counts exist to prevent. NOT folded into
   * `alreadyTrackedCount`, which means something narrower and older -- that
   * ed55128's match key found an existing row -- and would stop being a true
   * statement about the match key if this were added to it.
   *
   * DELIBERATELY NOT A CLAIM THAT DUPLICATION IS SOLVED. Measured on Nicole's
   * real mailbox (step 2, 2026-12-22): her seven untitled Google messages are
   * FOUR distinct threads, so grouping takes Google from 8 rows to 5, not to
   * 3. It helps and it does not solve; this number is how much it helped.
   */
  threadGroupedCount: number;
  /** Read but never classified: the feature was off, or the email had
   * neither subject nor body. Never folded into uncertainCount. */
  skippedCount: number;
  /** Messages Gmail returned that arrived BEFORE windowStart, and were
   * therefore refused. Should be 0; see the migration header. */
  outOfWindowCount: number;
  /** Every message this scan currently accounts for. A scan that found
   * nothing has 0 here; an all-uncertain scan has N here and an empty
   * `rows` -- which is how the two read differently. */
  examinedCount: number;
  /** The oldest receivedAt among this scan's messages, ISO 8601, or null.
   * The empirical check on Gmail's operator precedence: on a real run it
   * must be at or after windowStart. */
  oldestReceivedAt: string | null;
  /** Listed and not yet read. Zero with `complete` false means there is
   * more to LIST, not nothing to do. */
  remaining: number;
  /** True when Gmail still has unlisted mail in this window -- i.e. the scan
   * is carrying a cursor and another request will fetch more ids. */
  moreToList: boolean;
  /**
   * d50845b's page cap as of THE MOST RECENT LISTING: true when that call
   * stopped with results still left.
   *
   * Which, because this scan always continues from the cursor, means it ends
   * up FALSE on a completed scan -- the cap delayed the walk, it never
   * truncated it. That is the honest reading of the flag here and is worth
   * stating, because the flag's own purpose in GmailMessageIdPage is to stop
   * a caller presenting a prefix as the whole mailbox, and this caller never
   * does. It tracks `moreToList` exactly; it is carried separately because
   * d50845b's contract is what it is and collapsing them would hide a future
   * divergence.
   */
  capped: boolean;
  complete: boolean;
  senderDomains: EmailImportSenderDomainCount[];
  /**
   * APPLICATIONS THIS SCAN'S MAIL ACTUALLY MOVED (ticket 904e7bc), named.
   *
   * The other half of Nicole's one button: `rows` above is what the mail
   * would CREATE, this is what it has already CHANGED. Auto-applied, because
   * every entry in here matched exactly one application -- anything
   * ambiguous is in `statusChoices` below and has changed nothing.
   *
   * NAMED RATHER THAN COUNTED, and that is her feedback item 7 verbatim
   * ("lets be specific about which job application is updated... instead of
   * just saying we updated 1 application"). The list is always complete; the
   * decision about naming versus counting is the CLIENT'S, taken against
   * NAME_UPDATED_APPLICATIONS_UP_TO, because it is a decision about how one
   * line of text reads. Sending the names always is what lets that threshold
   * change without a server deploy, and what keeps this response honest
   * regardless of how it is rendered.
   */
  statusUpdates: EmailStatusUpdate[];
  /**
   * STATUS EMAILS THAT MATCHED MORE THAN ONE APPLICATION -- a question, not a
   * result. NOTHING has happened to any of the candidates.
   *
   * Nicole's auto-versus-ask rule (2026-12-22): apply automatically when
   * exactly one application matches, ask when more than one. "What is
   * unreliable is deciding WHICH of eleven Affirm applications it belongs
   * to... approving a CHOICE BETWEEN CANDIDATES is her supplying knowledge
   * the system does not have."
   */
  statusChoices: EmailStatusChoice[];
  /**
   * Status emails that matched exactly one application whose status CANNOT
   * legally change (isLegalEmailStatusTransition refused it) -- almost always
   * an ordinary confirmation arriving for an application already at or past
   * `applied`, which is the common, correct no-op.
   *
   * Its own count rather than silence, for the same reason
   * `applicationDeletedCount` has one: the arithmetic of this response has to
   * add up, and an examined, paid-for, confidently-classified email that
   * appears in no bucket at all is exactly the "the numbers don't add up"
   * confusion the other counts exist to prevent.
   */
  statusUnchangedCount: number;
}

/**
 * RUNS ONE BOUNDED STEP OF A SCAN and returns the whole scan's state.
 *
 * The order of the three phases is the cost argument for the entire feature:
 *
 *  1. LIST (free). Gmail's messages.list, walked by d50845b's client to
 *     completion or to its own page cap, which it REPORTS. Ids only.
 *  2. CLAIM (free, one UPDATE). Any of those ids this user's mailbox has
 *     already been read for keeps its stored verdict and is dropped from
 *     the work queue. This is why the second scan of a window costs nothing
 *     and why a resumed scan does not re-classify what it already did --
 *     one mechanism, both requirements.
 *  3. READ AND CLASSIFY (the only phase that costs anything), up to the
 *     budget, one message at a time.
 *
 * EVERY PHASE SURVIVES A THROW, and that is a correctness property rather
 * than politeness (ticket d558d48's review). Before it, the walk was written
 * back only at the END of a successful step, so a Gmail 503 or one Anthropic
 * error threw away the whole step: the route answered "nothing was lost --
 * the scan can be resumed", and the resume then re-read and RE-CLASSIFIED
 * every message the failed step had already paid for. A failure in this
 * feature costs money, so the rule is that work already done is persisted
 * before the failure is allowed out -- see the catch at the bottom, and the
 * peek-then-shift in phase 3 that keeps the failing id at the head of the
 * queue instead of silently dropping it.
 */
export async function runEmailImportScanStep(
  deps: EmailImportScanDeps,
  scan: EmailImportScan,
): Promise<EmailImportScanResponse> {
  const budget = deps.messageBudget ?? MESSAGE_BUDGET_PER_REQUEST;
  const gmail = deps.gmailClientForUser(scan.userId);

  const pending = [...scan.pendingMessageIds];
  let nextPageToken = scan.nextPageToken;
  let pagesFetched = scan.pagesFetched;
  let capped = scan.capped;
  let skippedCount = scan.skippedCount;
  let outOfWindowCount = scan.outOfWindowCount;

  // ---- 1 + 2: top the work queue up while it is empty and there is more ----
  //
  // Only while it is EMPTY. Listing on top of queued work would hold the
  // request open for a page walk the user is not waiting on, and the cursor
  // is only a useful resume point once the ids before it have been dealt with.
  //
  // A LOOP RATHER THAN ONE CALL, because of the steady state this feature
  // lives in: on a re-scan every id a listing returns is already classified,
  // so the claim below empties the queue again and a single call would end
  // the request having done nothing but move the cursor. "Nothing new" is the
  // NORMAL outcome (Nicole, on c7015f7), and it should not take one HTTP
  // request per page to reach it. Bounded by LIST_CALLS_PER_REQUEST so a very
  // large already-scanned mailbox still answers promptly -- listing is free,
  // but it is not instant.
  const query = buildApplicationMailQuery({
    now: scan.windowEnd,
    lookbackDays: scan.lookbackDays,
  });
  let listCalls = 0;

  /**
   * Writes back whatever the walk has achieved so far. Called on the way out
   * of a SUCCESSFUL step and, by the catch below, on the way out of a failing
   * one -- which is the whole point: the two must persist the same thing, so
   * there is one function rather than two call sites that can drift.
   */
  const persistWalk = () =>
    saveEmailImportScanWalk({
      scanId: scan.id,
      pendingMessageIds: pending,
      nextPageToken,
      pagesFetched,
      capped,
      skippedCount,
      outOfWindowCount,
      windowStart: scan.windowStart,
      lookbackDays: scan.lookbackDays,
    });

  try {
    while (
      pending.length === 0 &&
      (pagesFetched === 0 || nextPageToken !== null) &&
      listCalls < LIST_CALLS_PER_REQUEST
    ) {
      listCalls += 1;
      const page = await gmail.listMessageIds({
        query,
        pageSize: LIST_PAGE_SIZE,
        ...(nextPageToken === null ? {} : { pageToken: nextPageToken }),
      });

      const claimed = await claimExaminedMessages(scan.userId, scan.id, page.messageIds);
      const alreadyExamined = new Set(claimed.map((row) => row.gmailMessageId));
      for (const id of page.messageIds) {
        if (!alreadyExamined.has(id)) pending.push(id);
      }

      // THE CURSOR ADVANCES LAST, AND NOT A LINE EARLIER.
      //
      // These three used to sit directly under listMessageIds, which looks
      // harmless and is not: the claim UPDATE between there and here can
      // throw -- one pooled connection reset on idle is enough -- and the
      // rescue write in the catch below would then persist an ADVANCED
      // cursor for a page whose ids were never queued. The scan row would
      // read "a page listed, nothing to read, no cursor left", the resume
      // would answer `complete` having examined nothing, and a page of mail
      // would be silently skipped for good.
      //
      // That is strictly worse than the bug the rescue write fixed: before
      // the rescue existed, a throw here discarded the step and the resume
      // simply re-listed. A rescue that persists a half-applied page turns a
      // loud retry into a quiet loss. So the invariant is that `pending` and
      // the cursor are only ever written together, and a throw anywhere in
      // between leaves BOTH at their pre-page values -- the same rule the
      // peek-then-shift in phase 3 follows for one message, applied to one
      // page.
      pagesFetched += page.pagesFetched;
      capped = page.capped;
      nextPageToken = page.nextPageToken;
    }

    // ---- 2b: claim over a queue this step did NOT list ----
    //
    // `listCalls === 0` means the queue was carried over from an earlier
    // step, i.e. this is a resume -- and the ids in it were claim-filtered
    // against the verdicts that existed THEN, not the ones that exist now.
    // Another scan of the same mailbox (a second press of the button) can
    // have classified some of them in between, and re-classifying a message
    // whose verdict is already paid for is the one mistake this whole design
    // exists to avoid. One UPDATE, no API call, and skipped entirely on the
    // common path where the loop above just filled the queue itself.
    if (listCalls === 0 && pending.length > 0) {
      const claimed = await claimExaminedMessages(scan.userId, scan.id, pending);
      if (claimed.length > 0) {
        const alreadyExamined = new Set(claimed.map((row) => row.gmailMessageId));
        for (let i = pending.length - 1; i >= 0; i -= 1) {
          if (alreadyExamined.has(pending[i])) pending.splice(i, 1);
        }
      }
    }

    // ---- 3: read and classify, up to the budget ----
    //
    // PEEK, WORK, THEN SHIFT -- never shift first. An id is removed from the
    // queue only once something durable has happened to it: a verdict row, a
    // skip counted, or an out-of-window refusal counted. If `getMessage` or
    // `classify` throws, the id is still at the HEAD of the queue, so the
    // catch below persists a queue that still contains it and the resume
    // retries exactly that message and nothing else.
    //
    // That ordering is also what bounds the cost of a permanently failing
    // message: a mail deleted from the mailbox between the listing and the
    // fetch 404s forever, and because it stays at the head, every retry
    // spends one (free) failed fetch and ZERO classifications, instead of
    // re-classifying everything queued behind it on each attempt.
    // Recognising such a message as gone and counting it -- rather than
    // leaving the scan stuck on it -- is a deliberate follow-up, not part of
    // this ticket: it needs a rule for which Gmail failures are permanent,
    // and that rule belongs with the Gmail client.
    let examinedThisStep = 0;
    while (pending.length > 0 && examinedThisStep < budget) {
      const messageId = pending[0];
      examinedThisStep += 1;

      const message = await gmail.getMessage(messageId);

      // THE OUT-OF-WINDOW GUARD. Gmail documents no operator precedence, so
      // buildApplicationMailQuery's parentheses are reasoned and unproven --
      // and the failure they prevent is silent, because unparenthesised the
      // window bound simply stops applying while recent mail still matches.
      // This turns that from an assumption into an enforced invariant: a
      // message from before the window the user asked for is refused and
      // counted, never imported. The counter is the alarm.
      if (message.receivedAt.getTime() < scan.windowStart.getTime()) {
        outOfWindowCount += 1;
        pending.shift();
        continue;
      }

      const outcome = await deps.classifier.classify(toClassifiableEmail(message));
      if (outcome.status === "skipped") {
        // No call was made, so there is no verdict and no row -- see
        // EmailClassifierOutcome on why this must never be counted as
        // uncertain. Deliberately leaves no email_import_messages row, so a
        // later scan (with the key set, say) examines it for real.
        skippedCount += 1;
        pending.shift();
        continue;
      }

      const verdict = outcome.verdict;
      // CLEANED ONCE, REUSED FOR BOTH (ticket fdeb402, kept as-is by
      // 036c3c6): a raw NUL still cannot be stored in the `sender` column
      // (Postgres `text` rejects it, SQLSTATE 22021) whatever senderDomain()
      // does with it, so this strip has to happen regardless -- see
      // stripNul's own comment in store.ts. Deriving the domain from the
      // SAME clean string, rather than deriving it from the raw header a
      // second time, is what makes the stored sender and the stored domain
      // agree, the same reasoning recordEmailImportVerdict's own doc
      // comment on the thread-id branch gives for deriving once rather than
      // twice. (senderDomain() itself no longer depends on this clean-up to
      // avoid a wrong branch -- see its own comment on the positive match
      // ticket 036c3c6 introduced -- but the strip is still required for
      // the stored `sender` text itself.)
      //
      // DELIBERATELY NOT ALSO NFC-NORMALISED HERE (ticket 6c57824, which
      // asked this question explicitly rather than leaving it to fall out
      // of the domain fix). senderDomain() below normalises its OWN input
      // internally, so the derived `senderDomain` column is canonical
      // regardless of what `cleanSender` is -- that is the minimum this
      // ticket requires, because the domain is the bucketing key and
      // `cleanSender` is not. Whether to ALSO normalise the stored `sender`
      // itself was argued, not assumed:
      //
      // FOR: two rows whose senders are canonically equal but stored as
      // different byte sequences is a small untidiness -- a future feature
      // that compares or hashes `sender` byte-for-byte (unlike today's,
      // which only ever reads it back to display) would see them as
      // different when a human looking at both would not.
      //
      // AGAINST, and why this wins: `sender` is documented (see
      // EmailImportCandidate.sender below) and PINNED by a test
      // (test/email-import.test.ts's "the stored sender is verbatim (NFD
      // intact), while sender_domain is NFC-canonical", ticket 6c57824 --
      // the pre-existing NUL-strip test alone is pure ASCII and would stay
      // green even if this line normalised `cleanSender`) as the From
      // header VERBATIM, specifically so the row can "name its sender to a
      // human." Canonical equivalence means the NFC and NFD spellings of
      // one name are ALREADY VISUALLY IDENTICAL to that human -- that is
      // what "canonical" means -- so normalising `sender` buys no
      // human-visible benefit to set against quietly rewriting what was
      // received. Nothing in this codebase today reads `sender` any way
      // other than display (only `senderDomain` is a grouping key --
      // confirmed when 036c3c6 shipped: "apps/web consumes the value
      // purely as a grouping key"), so the "FOR" case is speculative
      // against a real, already-documented and now-tested contract. If a
      // future caller ever needs `sender` as a comparison or dedup key
      // rather than display text, that caller should normalise at the
      // point of comparison (the same thing senderDomain() does for its
      // own purpose), not have this write path silently alter stored text
      // for a need that does not exist yet.
      //
      // NOT RETROACTIVE: this NFC fix only touches `senderDomain()`'s
      // derivation, computed and PERSISTED right here at scan time -- see
      // senderDomain()'s own doc comment above for why that means a
      // message examined before ticket 6c57824 is not corrected until a
      // later scan re-examines it.
      const cleanSender = stripNul(message.sender);
      await recordEmailImportVerdict({
        userId: scan.userId,
        scanId: scan.id,
        gmailMessageId: message.id,
        // Gmail's own statement about which messages are one conversation,
        // stored for every newly examined message as of ticket 7e57bb7. It
        // changes NOTHING about this scan's verdicts or its candidate rows;
        // it is the handle a later grouping rule would need, and the only one
        // that is an identity rather than a guess.
        threadId: message.threadId,
        verdict: verdict.verdict,
        uncertainReason: verdict.verdict === "uncertain" ? verdict.reason : null,
        category: verdict.category,
        applicationConfidence: verdict.applicationConfidence,
        company: verdict.verdict === "not_application" ? null : verdict.company,
        role: verdict.verdict === "not_application" ? null : verdict.role,
        // STRIPPED, NOT ESCALATED TO uncertain (ticket fdeb402): a NUL in
        // this header is Gmail/JSON transport noise, not a signal about
        // whether this email is a real application -- see `cleanSender`
        // above for where it is actually removed. Marking it uncertain
        // instead was considered and rejected: the three UncertainReason
        // codes are all the
        // CLASSIFIER'S read on category confidence (low_confidence,
        // no_company, no_role), and a header encoding artifact is an
        // orthogonal fact about transport, not about whether this is an
        // application -- bolting a fourth, differently-shaped reason onto
        // that enum would also need widening the table's
        // uncertain-reason-is-a-biconditional CHECK constraint, which is
        // schema growth this ticket was not scoped or dispatched with a
        // reserved migration timestamp for. It also matches this
        // project's existing call on the identical shape: search/run.ts's
        // stripNul strips and keeps rather than isolates, because "a
        // stray invisible byte is no reason to never show [a real
        // posting] to the user" -- the same is true of a real email whose
        // From header picked up one invisible byte in transit. If this
        // turns out to happen often enough to want visibility, the right
        // shape is a scan-level counter beside skipped_count and
        // out_of_window_count, not a message-level verdict change -- left
        // as a follow-up rather than spending a migration speculatively.
        sender: cleanSender,
        senderDomain: senderDomain(cleanSender),
        receivedAt: message.receivedAt,
      });
      pending.shift();
    }
  } catch (err) {
    // THE RESCUE WRITE. Everything this step achieved before the failure --
    // the pages listed, the cursor, the counters, the shortened queue -- is
    // persisted before the error is allowed out, so the resume the route
    // promises is a real one and does not pay twice.
    //
    // A failing rescue must not mask the original error, which is the one
    // worth reporting: same discipline as the ROLLBACK in
    // approveEmailImportCandidate. The verdict rows already written are
    // committed independently of this write, so even a lost rescue only
    // costs re-FETCHING those messages, never re-classifying them -- the
    // claim step recognises them.
    try {
      await persistWalk();
    } catch {
      // Swallowed deliberately; `err` is rethrown below.
    }
    throw err;
  }

  const saved = await persistWalk();

  // ---- 4: settle -- status, then CREATE, then status again ----
  //
  // ONE PASS DOES BOTH HALVES, which is the whole of Nicole's one-button
  // decision: "both features read the same emails. The scan already fetches
  // and classifies every message in the window; the only difference is what
  // happens to the verdict." So this runs on the messages phases 1-3 just
  // dealt with, with NO second listing, NO second fetch and NO second
  // classification -- it reads only what is already stored.
  //
  // OUTSIDE the try/catch above on purpose. That catch exists to persist the
  // WALK before a Gmail or classifier failure escapes; this phase touches no
  // external service and has nothing to rescue -- every status it applies is
  // committed by its own transaction as it goes. A throw here is a database
  // failure, and the walk has already been written by `persistWalk` on the
  // line above, so a resume loses nothing.
  //
  // AFTER the walk is persisted, not before, so the cheap-and-certain write
  // lands first.
  //
  // THE CREATE PHASE (ticket 762db9a) sits INSIDE this, between two status
  // passes, and every sentence above still holds of all three: no listing, no
  // fetch, no classification, nothing to rescue, each write its own
  // transaction. See settleEmailImportScan for the ordering argument and why
  // two status passes reach the fixed point.
  const created = await settleEmailImportScan(saved);

  return await buildEmailImportScanResponse(saved, created);
}

/**
 * THE STATUS PHASE: applies every unambiguous status change this scan's mail
 * implies, and leaves the ambiguous ones alone.
 *
 * Costs ONE query for the user's applications plus one short transaction per
 * change actually applied. In the steady state -- which is the normal case,
 * not a backfill -- it costs exactly the one query and nothing else: every
 * message with a status to apply already has `status_applied_at` set, so
 * `isStatusEligibleMessage` filters the whole list out before the applications
 * are even fetched.
 *
 * IT DOES NOT WRITE THE CHOICES ANYWHERE, and that is deliberate: an
 * ambiguous email's candidate set is DERIVED, never stored, so a candidate
 * list the user is shown is always computed against the applications that
 * exist right now. Storing it would mean offering her a choice between rows
 * one of which she deleted ten minutes ago.
 *
 * Exported for the tests, which assert it in isolation -- "nothing is applied
 * until exactly one matches" is this ticket's central claim and deserves to be
 * testable without driving a whole scan through a fake mailbox.
 */
export async function applyEmailImportStatusUpdates(scan: EmailImportScan): Promise<void> {
  const messages = await listEmailImportMessagesForScan(scan.id);
  const eligible = messages.filter(isStatusEligibleMessage);
  if (eligible.length === 0) return;

  // Read ONCE, before the loop, and deliberately NOT refreshed inside it.
  // Within one step the only thing that changes the candidate set is this
  // loop's own writes, and those change STATUSES, not membership -- and
  // applyEmailImportStatusUpdate re-derives the set under its own locks
  // anyway, which is where a genuinely stale read is caught. Re-reading per
  // message would be an N+1 bought to fix a hazard that is already fixed
  // one layer down.
  const applications = await listApplicationsWithCurrentStatus(scan.userId);

  for (const message of eligible) {
    const decision = decideEmailStatus(message, applications);
    if (decision.kind !== "apply") continue;

    await applyEmailImportStatusUpdate({
      userId: scan.userId,
      messageRowId: message.id,
      applicationId: decision.applicationId,
      // A FIXED CODE PLUS THE CATEGORY, which is one of seven constants --
      // never the subject, the body, or the model's evidence sentence. This
      // string is stored and served back by GET /applications, so it is held
      // to the same no-content rule as a log line. Same shape, same reason,
      // as approve-one's "Imported from email (...)".
      rawNote: `Status from email (${message.category})`,
    });
  }
}

/**
 * ==========================================================================
 * THE CREATE PHASE (ticket 762db9a, epic 4ac17ee) -- the inversion itself
 * ==========================================================================
 *
 * CREATES AN APPLICATION FOR EVERY CONFIDENT CANDIDATE THIS SCAN FOUND, with
 * no approve call anywhere in the path.
 *
 * Nicole, 2026-12-23, having stood in front of the 120b610 prototype: "this is
 * the way i want to go, and im ready for the backend to match." Before this,
 * a scan OFFERED candidates and she approved each one; now it creates them and
 * she removes what she does not want. There is no approval step.
 *
 * --------------------------------------------------------------------
 * WHAT THE RISK INVERSION MEANS FOR THIS FUNCTION
 * --------------------------------------------------------------------
 *
 * Before: a misclassification cost her a row she declined to approve. Now it
 * WRITES INTO THE TRACKER she uses to know what is real. She accepted that
 * trade knowingly, because removal became cheap (945e806's delete,
 * `application_deleted_at`, ed55128's dedupe, 7e57bb7's grouping) -- but the
 * consequence for the code is specific and it is the thing to get right:
 * ed55128's dedupe, 7e57bb7's grouping and the status-update path WERE safety
 * nets behind a human, and are now the only thing between a noisy mailbox and
 * her tracker. Nothing here weakens any of them.
 *
 * --------------------------------------------------------------------
 * IT CREATES THROUGH approveEmailImportCandidate, NOT ALONGSIDE IT
 * --------------------------------------------------------------------
 *
 * That function is the transaction every guard in this feature already lives
 * inside: the users-row lock order (0539b7f), the thread-wide `FOR UPDATE`,
 * `WHERE application_id IS NULL`, ed55128's dedupe re-run on this client's own
 * snapshot, 7e57bb7's thread guard against the SIBLING'S APPLICATION,
 * 945e806's delete-is-final check, and the single-statement `dismissed_at`
 * clear that migration 1798600000000's CHECK constraint requires. Writing a
 * second creator here would be a second, divergent copy of all of it -- which
 * is exactly how the approve route and the grouping pass once disagreed in the
 * one direction that loses a real application (7e57bb7's review).
 *
 * So the inversion is a CALLER CHANGE and not a write path change. The name
 * now reads oddly -- nothing approves any more -- and it is left alone on
 * purpose: renaming the one transaction every guard sits in, in the same diff
 * that changes who calls it, is how a guard gets lost.
 *
 * --------------------------------------------------------------------
 * WHY A STALE `rows` LIST IS SAFE, STRUCTURALLY
 * --------------------------------------------------------------------
 *
 * The loop below creates from a list computed ONCE, before the first insert,
 * so by the third iteration the list is stale -- an application created by the
 * first iteration is invisible to it. That cannot produce a duplicate, and the
 * reason is not care taken here: every refusal in approveEmailImportCandidate
 * is re-derived inside its own transaction, against the rows that exist at that
 * moment. A stale entry can therefore only be REFUSED (`duplicate`,
 * `already_approved`), never over-created. The list decides what to ATTEMPT;
 * the transaction decides what happens.
 *
 * That is what scenario 3 of this ticket exercises -- a confirmation and a
 * rejection for the same company and role in TWO DIFFERENT threads, which
 * grouping cannot collapse because they are not one conversation. Both are
 * rows; the first creates, the second is refused by ed55128's rule from inside
 * the transaction, and the status pass that follows lets it act instead.
 *
 * --------------------------------------------------------------------
 * THE PARAGRAPH ABOVE WAS TRUE ONLY WHERE THE TWO ROLES ARE EQUAL
 * (ticket 7a803c7, measured on Nicole's live data 2026-12-29)
 * --------------------------------------------------------------------
 *
 * "A stale entry can therefore only be REFUSED, never over-created" is a claim
 * about ed55128's dedupe, and ed55128's dedupe is EXACT (company AND role).
 * Scenario 3 above names a confirmation and a rejection "for the same company
 * AND ROLE", and equality is exactly what makes the in-transaction re-derivation
 * refuse. Take the role off ONE side and the guarantee is gone:
 *
 *   row A  Andesite / NULL                            / applied   <- confirmation
 *   row B  Andesite / Software Engineer - Full Stack  / rejected  <- rejection
 *
 * Two rows, 41 ms apart, from one scan. `sameApplication` refuses a null role
 * against a known one by construction (a4a782c), so the dedupe saw two
 * different applications and created both; the thread guard saw two different
 * threads. The rejection should have UPDATED row A through the widened status
 * path -- which is not broken and which the same scan used successfully twice
 * -- but that path had been asked once, in the classification pass, BEFORE row
 * A existed, and `isStatusEligibleMessage` then retires the message for good
 * the moment it carries an `application_id`.
 *
 * So the honest statement of the invariant is narrower than the one this header
 * used to make: THE IN-TRANSACTION RE-DERIVATION COVERS THE EXACT-MATCH PATH
 * AND NOTHING RE-DERIVES THE WIDENED STATUS PATH. `shouldDeferToStatusPath`
 * below is what re-derives it, per candidate, against the rows this loop has
 * already created. Not a one-off: 43 of her 167 applications carry no role at
 * all, and six company keys already hold a role-less row and a titled one.
 *
 * IT STAYS SCOPED TO ROWS CREATED EARLIER IN THE SAME LOOP, deliberately, and
 * the wrong generalisation is written down here so nobody reaches for it: "a
 * rejection never creates an application" would silently drop every rejection
 * for a job applied to BEFORE the 90-day lookback window, whose confirmation
 * was never fetched and never will be. Creating a row already at `rejected` is
 * the only way such an application is recorded at all -- scenario 1's decision,
 * unchanged by this ticket.
 *
 * --------------------------------------------------------------------
 * THE UNCERTAIN POPULATION, AND WHERE THE FLIP LIVES
 * --------------------------------------------------------------------
 *
 * `classified.uncertainRows` is computed in the same pass as `rows` and is
 * simply not fed to the loop below. That is the whole of the PM's standing
 * assumption on this ticket -- confident candidates created, uncertain ones
 * not -- and it is deliberately not an irreversible fork: the population is
 * already assembled and already on the wire, so nothing has to be re-derived
 * to change the answer.
 *
 * IT IS NOT, HOWEVER, A ONE-LINE FLIP, and an earlier version of this comment
 * said it was. Corrected here because the next reader would otherwise inherit
 * the claim and cost themselves an afternoon (the adversarial review of this
 * ticket caught it). Honestly scoped it is 20-30 lines:
 *
 *  - `EmailImportUncertainCandidate.company` is NULLABLE, because `no_company`
 *    is one of the two ways a reading lands in the bucket, and there is
 *    nothing to create without an employer. So the flip needs a null-company
 *    filter first.
 *  - It carries no `suggestedStatus`. `EmailImportCandidate` gets one from
 *    `statusForCategory`; an uncertain row would need the same mapping applied
 *    to a category the classifier was not confident about -- which is a
 *    product decision, not a mechanical one.
 *  - The uncertain branch in `classifyEmailImportMessages` `continue`s BEFORE
 *    the dedupe, `applicationDeletedAt`, `dismissedAt` and status-decision
 *    checks. Feeding these to the creator without routing them through that
 *    same branch would bypass every guard this feature has, which is the one
 *    thing the inversion cannot afford.
 *
 * It is an assumption and not Nicole's ruling. The reasoning: the inversion's
 * bargain is that the app acts on what it BELIEVES, and an uncertain row is the
 * app asserting something it does not believe -- the one place a human decision
 * actually buys something.
 *
 * NO FEATURE FLAG, per CLAUDE.md's rule: she is the only user, she develops
 * locally, and a flag protecting her from her own in-progress work has already
 * cost this project three confused gate runs. A one-line flip with its
 * reasoning written next to it is what "not an irreversible fork" asks for.
 *
 * --------------------------------------------------------------------
 * A THROW HERE COSTS NOTHING ALREADY PAID FOR
 * --------------------------------------------------------------------
 *
 * This runs AFTER the walk is persisted and after every verdict row is
 * committed, so a database failure mid-loop leaves the applications created so
 * far committed (each is its own transaction), the verdicts intact, and the
 * route answering "nothing was lost -- the scan can be resumed". The resume
 * re-derives `rows`, which no longer contains what was created, and finishes
 * the rest. Zero Gmail calls and zero classifications are repeated, because
 * nothing in this phase makes either.
 */
export async function createApplicationsFromScan(
  scan: EmailImportScan,
): Promise<EmailImportCreatedApplication[]> {
  const [messages, applications, threadApplications] = await Promise.all([
    listEmailImportMessagesForScan(scan.id),
    listApplicationsWithCurrentStatus(scan.userId),
    listEmailImportThreadApplications(scan.userId),
  ]);
  const classified = classifyEmailImportMessages(messages, applications, threadApplications);
  if (classified.rows.length === 0) return [];

  /**
   * THE SNAPSHOT THE STATUS RE-DERIVATION DECIDES AGAINST, EXTENDED AS THIS
   * LOOP CREATES (ticket 7a803c7).
   *
   * Starts as the same array `classifyEmailImportMessages` was given and gains
   * one entry per committed create, so iteration N sees everything iterations
   * 1..N-1 actually wrote. In memory rather than a re-read per candidate, for
   * the reason `matchingApplications` is in memory: the re-read would be an
   * N+1 over the user's whole application table, and the rows it would find
   * that this array does not are rows written by OTHER connections -- which
   * `approveEmailImportCandidate`'s own in-transaction dedupe already catches
   * under its locks, and which is where a genuinely concurrent write has to be
   * caught anyway.
   *
   * `currentStatus` comes from the create's own result rather than from a
   * query: approveEmailImportCandidate writes exactly one status event with
   * the application, so the status it reports IS the current one.
   *
   * ORDER MATTERS AND IT IS NOT ASSUMED. `classified.rows` is in the order
   * `listEmailImportMessagesForScan` returned the messages -- `received_at
   * ASC, id ASC` -- because the classification loop pushes candidates in that
   * order and `groupCandidatesByThread` preserves first-appearance order. So
   * an employer's confirmation, which in real mail is always OLDER than its
   * own rejection, is attempted BEFORE that rejection and the rejection is the
   * one that finds a row to defer to. Asserted, not assumed, by
   * test/email-import-create-on-scan.test.ts scenario 6 -- which pins the
   * attempt order directly and also measures what the reverse order does.
   */
  const applicationsIncludingThisLoop: ApplicationWithCurrentStatus[] = [...applications];

  const created: EmailImportCreatedApplication[] = [];
  for (const row of classified.rows) {
    // ---- RE-ASK THE STATUS RULE AGAINST THIS LOOP'S OWN WRITES (7a803c7) ----
    //
    // The classification pass asked before the first insert. By here, earlier
    // iterations may have created exactly the application this candidate is
    // about -- and in that case creating would be a second row for one
    // application, permanently, because `isStatusEligibleMessage` retires a
    // message the moment it carries an `application_id` and the second status
    // pass can therefore never reconsider it. See shouldDeferToStatusPath.
    if (shouldDeferToStatusPath(row, applicationsIncludingThisLoop)) continue;
    const result = await approveEmailImportCandidate({
      userId: scan.userId,
      messageRowId: row.id,
      company: row.company,
      role: row.role,
      // statusForCategory, through the candidate the grouping pass produced --
      // the same mapping the status half uses, which is what makes "same
      // email, same classification" true across both halves.
      status: row.suggestedStatus,
      // THE IDENTICAL FIXED CODE approve-one writes, deliberately. A fixed
      // code plus the category, which is one of seven constants -- never the
      // subject, the body, or the model's evidence sentence; this string is
      // served back by GET /applications and is held to the same no-content
      // rule as a log line. Identical rather than a new "created by the scan"
      // spelling, for the reason the status half's note is identical across
      // its automatic and its picked path: the timeline must not record WHO
      // decided in a field whose contract is that it carries no email content,
      // and from the application's side both are "this came from email".
      rawNote: `Imported from email (${row.category})`,
    });
    if (result.outcome !== "created") {
      // Every other outcome is a REFUSAL by one of the guards named in this
      // function's header, and each is already counted on the response by the
      // next classification pass: `duplicate` lands in `alreadyTrackedCount`
      // or `threadGroupedCount`, `already_approved` in `approvedCount`,
      // `application_deleted` in `applicationDeletedCount`, and `not_found`
      // means the row went away. Nothing is created and nothing is silently
      // dropped.
      continue;
    }
    applicationsIncludingThisLoop.push({
      application: result.application,
      currentStatus: result.status,
    });
    created.push({
      messageId: row.id,
      applicationId: result.application.id,
      company: result.application.company,
      role: result.application.role,
      status: result.status,
    });
  }
  return created;
}

/**
 * WOULD CREATING THIS CANDIDATE PRE-EMPT A STATUS UPDATE THAT IS NOW
 * AVAILABLE? (ticket 7a803c7)
 *
 * Asked once per candidate, immediately before its create, against an
 * applications snapshot that INCLUDES the rows earlier iterations of the same
 * loop have already committed. `true` means: do not create -- leave the
 * message unconsumed so the second `applyEmailImportStatusUpdates` can act on
 * it, which is what settleEmailImportScan's second pass exists for and which
 * puts a rejection in the "statuses changed" line where it belongs rather than
 * under "added".
 *
 * -----------------------------------------------------------------------
 * IT RE-ASKS `decideEmailStatus`, IT DOES NOT RE-IMPLEMENT IT
 * -----------------------------------------------------------------------
 *
 * The same function the classification pass asked and the same function the
 * second status pass will ask. The only thing that changed between the three
 * calls is the APPLICATIONS argument, which is the entire bug: the
 * classification pass asked before this loop's first insert. `statusCandidatesFor`
 * and the widening rule are untouched by this ticket -- both were correct, and
 * the same scan that produced the duplicate used the widened path successfully
 * twice.
 *
 * -----------------------------------------------------------------------
 * WHY IT IS NOT SIMPLY `kind !== "not_a_status_email"`
 * -----------------------------------------------------------------------
 *
 * Because that would quietly reverse a decision this feature already took and
 * wrote tests for. `classifyEmailImportMessages` deliberately lets a
 * `no_legal_change` reached through the WIDENED path FALL THROUGH to its create
 * branch (904e7bc's review fix, case 3): all that was established there is that
 * the EMPLOYER matches with an unknown role on one side, and "this employer's
 * one row cannot move" is no reason to discard an email that may be about a
 * different application entirely. Deferring on it here would re-create exactly
 * the loss that fix closed -- a second untitled rejection at an employer whose
 * only row this same loop just created at `rejected` would become no row and no
 * status change, which is the silent merge a4a782c forbids ("a duplicate is a
 * row she can see; a merge is an application that never existed").
 *
 * So the predicate mirrors the classification pass's own rule exactly: defer on
 * every outcome that pass would have ENDED the message on, create on the two it
 * would have passed through to its create branch. Reading the rule off the pass
 * that already owns it, rather than inventing a second one, is the whole point
 * -- a second, divergent copy is how the approve route and the grouping pass
 * once disagreed in the one direction that loses a real application (7e57bb7's
 * review).
 *
 *  - `apply`      -> DEFER. The bug: a row created earlier in this loop is now
 *                    exactly the one this email is about, and the transition is
 *                    legal. The second status pass applies it.
 *  - `choose`     -> DEFER. Two or more candidates now match, so this is a
 *                    question for Nicole (auto-versus-ask), not a row to
 *                    invent. The response's re-classification offers the
 *                    choice; nothing is written either way.
 *  - `no_legal_change` via "exact"   -> DEFER. `sameApplication` names THIS
 *                    application and it cannot move. The ordinary no-op, and
 *                    the one the exact dedupe would have refused anyway.
 *  - `no_legal_change` via "widened" -> CREATE, per the review fix above.
 *  - `not_a_status_email`            -> CREATE. The tracker still has nothing
 *                    this email could be about -- case one of the ticket's
 *                    three, a rejection for a job applied to outside the
 *                    lookback window, and the case where creating is the only
 *                    honest outcome.
 *
 * WHICH OF THOSE CLAUSES ACTUALLY CHANGE AN OUTCOME, measured by mutation
 * rather than asserted, because this subsystem has already shipped one guard
 * whose header claimed a protection it did not provide:
 *
 *  - `apply` and `choose` are LOAD-BEARING. Deleting either changes what the
 *    tracker ends up holding, and test/email-import-create-on-scan.test.ts
 *    scenario 6 fails -- one test per clause, found by mutating this function
 *    to `decision.kind === "apply"` and watching the whole file stay green
 *    until the ambiguity test was written.
 *  - `no_legal_change` via "exact" is REDUNDANT with ed55128's dedupe and is
 *    kept anyway. An exact match means `approveEmailImportCandidate` would
 *    refuse the create as a `duplicate` from inside its own transaction, so
 *    removing this clause changes no observable outcome -- it only spends a
 *    transaction to be told what this function already knew. It is here so the
 *    predicate reads the classification pass's rule WHOLE rather than in the
 *    two places it happens to bite; a clause that is currently redundant with
 *    a guard one layer down is the kind that stops being redundant quietly.
 */
function shouldDeferToStatusPath(
  candidate: Pick<EmailImportCandidate, "company" | "role" | "category">,
  applications: readonly ApplicationWithCurrentStatus[],
): boolean {
  const decision = decideEmailStatus(candidate, applications);
  if (decision.kind === "not_a_status_email") return false;
  if (decision.kind === "no_legal_change" && decision.via === "widened") return false;
  return true;
}

/**
 * THE WHOLE OF WHAT A SCAN DOES ONCE THE MAILBOX WALK IS DONE: move what the
 * tracker already has, create what it does not, then move again.
 *
 * Both callers that have ever run the status phase -- the scan step and the
 * resume route's already-complete branch -- run this instead, so the two cannot
 * drift about whether an inverted scan creates.
 *
 * --------------------------------------------------------------------
 * WHY STATUS RUNS BEFORE CREATE
 * --------------------------------------------------------------------
 *
 * Nicole's ownership rule, in execution order: "about an application we DO
 * have -> update its status; about one we do NOT have -> create it. No email is
 * ever eligible for both." Status first is that rule -- and it is also already
 * enforced structurally one layer down, because classifyEmailImportMessages
 * consults decideEmailStatus BEFORE its create branch, so a message with status
 * candidates never becomes a row for the create phase to see.
 *
 * --------------------------------------------------------------------
 * AND WHY IT RUNS AGAIN AFTERWARDS -- THE PART THE INVERSION ADDS
 * --------------------------------------------------------------------
 *
 * Creating an application CHANGES THE PICTURE the status phase decides
 * against. A Gmail thread very often holds a confirmation and a later
 * rejection: grouping collapses them to one row, the confirmation creates the
 * application, and the rejection -- suppressed as a ROW, never as a MESSAGE --
 * only becomes status-eligible once that application exists. The same is true
 * across threads, where it is dedupe rather than grouping that holds the
 * second message back.
 *
 * Before this ticket that second pass happened by accident, one HTTP request
 * later: the user approved, and the NEXT press of resume applied the status
 * (the resume route's already-complete branch says so in as many words). With
 * no approve step there is no next press to rely on, so the pass has to be
 * here -- otherwise a scan would leave an application sitting at `applied`
 * with its own rejection unread in the same scan, which is precisely the
 * "misclassification writes into her tracker" failure the inversion is
 * supposed to be careful about, in its quietest form.
 *
 * IT TERMINATES AFTER EXACTLY TWO STATUS PASSES, and that is a property rather
 * than a guess: the status phase only ever writes status events, never
 * applications, so no second create can become possible after it. One create
 * phase, bracketed by two status passes, reaches the fixed point.
 *
 * THE SECOND PASS IS SKIPPED WHEN NOTHING WAS CREATED, which is the steady
 * state -- a weekly re-scan creates nothing and pays one query, not three.
 */
export async function settleEmailImportScan(
  scan: EmailImportScan,
): Promise<EmailImportCreatedApplication[]> {
  await applyEmailImportStatusUpdates(scan);
  // ---- CREATE ONLY ONCE THE WALK IS FINISHED (review fix) ----
  //
  // THE DEFECT THIS CLOSES, AND IT WAS MEASURED, NOT REASONED ABOUT. Creating
  // at the end of EVERY step means a Gmail thread whose messages straddle a
  // step boundary is collapsed against a row that is already COMMITTED -- and
  // the in-scan grouping pass is the only layer that chooses a thread's
  // REPRESENTATIVE. The transactional guard in approveEmailImportCandidate can
  // only refuse a duplicate; it cannot go back and pick the better message.
  //
  // Gmail lists newest first, so a thread's untitled rejection is read BEFORE
  // its older titled confirmation, which is the common order and not the
  // unlucky one. Probed on Nicole's real Dropbox shape with a message budget
  // of 1:
  //
  //   one step   -> Dropbox / Staff Engineer / rejected
  //   two steps  -> Dropbox / NULL          / rejected
  //
  // The title is lost permanently, because grouping never retitles a row that
  // exists (see the THREAD GROUPING header: it applies at creation only). With
  // equal titles on both sides the damage is to the TIMELINE instead -- the
  // representative becomes whichever message was READ first, so the row is
  // born `rejected` and the confirmation is then refused as an illegal
  // transition, giving `[rejected]` where `[applied, rejected]` is the truth.
  //
  // So "received order selects the representative" is only true WITHIN ONE
  // STEP, and a mailbox big enough to paginate breaks it. Deferring the create
  // to completion makes the grouping pass see every one of this scan's
  // messages at once, which is the condition it was written under.
  //
  // THE STATUS PASS STILL RUNS EVERY STEP, above, and deliberately: it moves
  // applications the tracker ALREADY has, nothing about it depends on seeing
  // the whole window, and the sooner a rejection lands the sooner her
  // dashboard is right.
  //
  // THE ALTERNATIVE WAS RETITLING -- letting a titled sibling rename the
  // untitled row it was grouped against -- and it is NOT taken here. That is
  // the same principle as ticket 20429b6's role backfill, which is already
  // ticketed and already ruled on; a correctness fix is the wrong place to
  // introduce a new class of write. It also matches what Nicole approved: the
  // 120b610 prototype showed a batch landing at once, not a progressive
  // trickle, so "press, wait, everything appears" is the behaviour she said
  // she liked.
  //
  // The cost is that a long scan creates nothing until its last request. That
  // is a latency change and not a loss: every verdict is still persisted step
  // by step, so nothing is re-fetched or re-classified, and the create phase
  // on the final step is pure database work.
  if (!isEmailImportScanComplete(scan)) return [];
  const created = await createApplicationsFromScan(scan);
  if (created.length > 0) await applyEmailImportStatusUpdates(scan);
  return created;
}

/** Everything the per-message loop below produces. Its own interface, not
 * inlined, because two callers now need it (ticket 8cbe57b): a scan's own
 * response, scoped to that scan's messages, and the global pending count,
 * scoped to every `application`-verdict message this user has ever had
 * examined. Both read the SAME classification so "pending" can never
 * silently disagree between the two. */
interface ClassifiedEmailImportMessages {
  rows: EmailImportCandidate[];
  /** The same messages `uncertainCount` counts, as rows. Built in the same
   * pass so the two cannot disagree about who is in the population. */
  uncertainRows: EmailImportUncertainCandidate[];
  uncertainCount: number;
  notApplicationCount: number;
  approvedCount: number;
  applicationDeletedCount: number;
  dismissedCount: number;
  alreadyTrackedCount: number;
  threadGroupedCount: number;
  statusUpdates: EmailStatusUpdate[];
  statusChoices: EmailStatusChoice[];
  statusUnchangedCount: number;
  senderDomains: EmailImportSenderDomainCount[];
}

/**
 * THE DEDUP CHECK, IN MEMORY (adversarial review fix, ticket 8cbe57b).
 *
 * This used to be a call to findApplicationMatchesForEmailImport -- which is
 * NOT an indexed lookup, it is `SELECT * FROM applications WHERE user_id =
 * $1` with the match done in JS (src/db/queries.ts's own comment on why: the
 * fold needs Unicode normalisation Postgres can't do without an extension
 * this app doesn't deploy). Calling it ONCE PER MESSAGE means the pending
 * count re-fetches this user's entire application table once per unsettled
 * candidate: measured at 152 real applications, 160 unsettled messages cost
 * 162 queries and ~300ms to produce a single integer -- paid on every
 * dashboard mount and after every completed scan, including the common case
 * where the answer is zero.
 *
 * `applications` is handed to classifyEmailImportMessages ALREADY -- same
 * `WHERE user_id = $1`, same `ORDER BY created_at ASC, id ASC`
 * (listApplicationsWithCurrentStatus's own comment says so explicitly). So
 * this filters that array in memory instead of asking Postgres a second
 * time for data it already has. This drops the whole loop to the TWO
 * queries classifyEmailImportMessages's caller already pays for, at any N.
 *
 * Same contract as findApplicationMatchesForEmailImport, including the
 * short-circuit: a null role matches nothing, not even another unknown
 * role (ticket a4a782c's central hazard -- see sameApplication).
 */
function matchingApplications(
  company: string,
  role: string | null,
  applications: readonly ApplicationWithCurrentStatus[],
): ApplicationWithCurrentStatus[] {
  if (role === null) return [];
  return applications.filter((row) =>
    sameApplication(company, role, row.application.company, row.application.role),
  );
}

/**
 * ==========================================================================
 * THREAD GROUPING (ticket 7e57bb7, step 3)
 * ==========================================================================
 *
 * Messages that share a Gmail thread id produce ONE application, not N.
 *
 * --------------------------------------------------------------------
 * WHAT THIS IS, AND WHAT IT IS NOT
 * --------------------------------------------------------------------
 *
 * It is NOT a change to the match key. `applicationMatchKey` and
 * `sameApplication` are untouched by this step and are still the only rule
 * that decides whether two (company, role) pairs are the same application.
 * Grouping is an ADDITIONAL input, and it is the only one in this feature
 * that is an IDENTITY rather than a guess: Gmail states which messages are
 * one conversation, and a conversation is about one role. Every collision in
 * Nicole's real data came from matching too LOOSELY (ed55128: company-only
 * matching collapsed eleven distinct Affirm applications into one), which is
 * why this adds a signal from outside the matcher instead of relaxing it.
 *
 * It is also NOT a claim that duplication is fixed. Measured on her mailbox:
 * seven untitled Google messages, FOUR distinct threads. Google goes from 8
 * rows to 5, Smartsheet's two collapse perfectly, AcuityMD's and SentiLink's
 * do not collapse at all. Grouping helps and does not solve.
 *
 * --------------------------------------------------------------------
 * IT APPLIES AT CREATION ONLY, AND NEVER REWRITES AN EXISTING ROW
 * --------------------------------------------------------------------
 *
 * Everything here decides which of a thread's UNCREATED candidates is offered
 * as a row. It cannot merge, retitle or otherwise touch an application the
 * user has already approved -- that is her action (945e806's delete), not the
 * importer's. See `canShareThreadGroup` for the titled/untitled decision this
 * step had to make and the reason it stops at creation.
 *
 * --------------------------------------------------------------------
 * AND IT MUST NOT SWALLOW A STATUS (ticket 904e7bc, merged 2026-12-22)
 * --------------------------------------------------------------------
 *
 * A Gmail thread very often holds a confirmation AND a later rejection. Under
 * 904e7bc the confirmation creates the application and the rejection moves its
 * status, so collapsing the thread must still let the rejection act.
 *
 * It does, and the reason is structural rather than a promise: grouping runs
 * at the very END of classifyEmailImportMessages, over the candidates that
 * loop already decided to CREATE. The status half -- `isStatusEligibleMessage`
 * and `applyEmailImportStatusUpdates` -- never sees it. So a suppressed
 * sibling is suppressed only while it has nothing to apply (no application
 * exists yet, so `decideEmailStatus` returns `not_a_status_email`); the moment
 * the thread's row exists, that same sibling becomes status-eligible and
 * applies its rejection through the ordinary path. Grouping suppresses a
 * ROW, never a MESSAGE.
 *
 * Tested end to end in test/email-thread-grouping.test.ts, in both orders
 * (confirmation first and rejection first), because "titled wins" is what
 * makes the end state identical either way.
 */

/**
 * ONE THREAD'S GROUP: the candidate currently standing for it.
 *
 * `representative` IS A MESSAGE, NOT A SYNTHESISED COMPANY/ROLE PAIR, and
 * that is load-bearing rather than a convenience. `rows[].id` is the message
 * row id approve-one takes, and approve-one reads the company and role it
 * creates FROM THAT ROW (see the route: it passes `candidate.company` and
 * `candidate.role`), not from anything the response said. So offering an
 * untitled message's id with a titled sibling's role attached would show her
 * one thing and create another. "The titled one wins" therefore has to mean
 * "the titled MESSAGE is the one offered", and it does.
 */
interface ThreadCandidateGroup {
  representative: CandidateMessage;
  /**
   * TRUE WHEN ANY MESSAGE OF THIS GROUP HAS BEEN SET ASIDE (ticket c62e5f7).
   *
   * A GROUP, NOT A MESSAGE, IS WHAT SHE ACTUALLY SKIPPED, and that is the
   * whole reason this lives here instead of as a `continue` up in the
   * per-message loop. One group is one ROW on screen; `rows[].id` is only the
   * representative's id because something has to be approvable. So a
   * dismissal taken on that id is a statement about the conversation the row
   * stood for.
   *
   * Checking it per MESSAGE instead reopens the bug this ticket exists to
   * close, in a narrower shape: drop the dismissed message from the
   * candidates and its untitled sibling simply becomes the thread's new
   * representative and is offered as a fresh unmarked row. She skips the same
   * Google conversation again, every scan -- which is measurably her data,
   * not a hypothetical (ticket 7e57bb7, step 2: her seven untitled Google
   * messages are four threads, so some of those threads hold several).
   *
   * And it does NOT over-reach to the whole thread id, which would be the
   * other way to get this wrong. The veto in canShareThreadGroup can open two
   * groups inside one thread for two genuinely distinct applications
   * (ed55128's measured Healthie prefix pair); dismissing one row must leave
   * the other offered, and it does, because this flag is per GROUP.
   */
  dismissed: boolean;
}

/**
 * A message the create branch has already accepted as a candidate, which is
 * exactly the set with a non-null company.
 *
 * A TYPE RATHER THAN A `?? ""` OR A `as string`: the CHECK constraint on
 * email_import_messages guarantees a company on an `application` verdict, the
 * create branch narrows it anyway (so a hand-edited row cannot get through),
 * and carrying that narrowing in the type is what lets the grouping code
 * compare companies without either asserting or inventing an empty-string
 * employer that would silently group two unrelated messages.
 */
type CandidateMessage = EmailImportMessage & { company: string };

/**
 * MAY THESE TWO CANDIDATES OF ONE THREAD BE THE SAME APPLICATION?
 *
 * A thin wrapper over ./thread-grouping.ts's `sameThreadApplication`, which
 * carries the whole of the rule and the reasoning behind it -- the
 * titled/untitled decision, the two-known-titles veto, and why the company is
 * compared through `companyKey`. IT IS THE SAME FUNCTION approve-one's thread
 * guard calls, and that is the review's finding rather than tidiness: when
 * this rule lived here alone and the guard matched on the thread id by itself,
 * the two disagreed in the one direction that loses a real application.
 *
 * Both companies are non-null by CandidateMessage's own narrowing.
 */
function canShareThreadGroup(a: CandidateMessage, b: CandidateMessage): boolean {
  return sameThreadApplication(a.company, a.role, b.company, b.role);
}

/**
 * COLLAPSES ONE SCAN'S CANDIDATES TO ONE ROW PER THREAD.
 *
 * `candidates` arrives in the message order both callers read in
 * (`received_at ASC, id ASC`), and groups are emitted in the order they were
 * opened -- so the rows keep oldest-mail-first ordering and are stable
 * between two requests over the same data.
 *
 * `threadApplications` is the cross-scan half (see
 * listEmailImportThreadApplications): a candidate whose thread has ALREADY
 * produced an application gets no row, even when this scan holds none of the
 * messages that created it.
 *
 * AND IT IS SUPPRESSED ONLY WHEN THE SAME VETO ALLOWS IT (review fix, probe
 * E). Suppressing on the thread id alone lost a real application: "Staff
 * Engineer" approved in one scan, "Staff Engineer, Automation" arriving in the
 * same thread in the next, offered no row, counted in no bucket she can see,
 * and absent from the pending count. A thread can legitimately hold two
 * applications, so the existing row's company and role have to be compared the
 * same way two candidates' are -- `sameThreadApplication`, one rule, three
 * call sites.
 *
 * A NULL THREAD ID NEVER GROUPS. It means "examined before migration
 * 1798400000000, not yet backfilled" -- not "no thread" -- so two NULLs are
 * not one conversation, exactly as two missing roles are not one role
 * (a4a782c). Such a message is passed through as its own row, which is the
 * pre-grouping behaviour and the right default: the backfill can fill the
 * column later, and until it does the honest answer is a visible row.
 */
function groupCandidatesByThread(
  candidates: readonly CandidateMessage[],
  threadApplications: ReadonlyMap<string, readonly EmailImportThreadApplication[]>,
): { rows: EmailImportCandidate[]; threadGroupedCount: number; dismissedCount: number } {
  const groups: ThreadCandidateGroup[] = [];
  /** Groups opened for each thread id. A list, not one group, because the
   * veto in canShareThreadGroup can legitimately open a second. */
  const byThread = new Map<string, ThreadCandidateGroup[]>();
  let threadGroupedCount = 0;

  for (const message of candidates) {
    const threadId = message.threadId;
    if (threadId === null) {
      groups.push({ representative: message, dismissed: message.dismissedAt !== null });
      continue;
    }
    const existing = threadApplications.get(threadId);
    if (
      existing?.some((application) =>
        sameThreadApplication(application.company, application.role, message.company, message.role),
      ) === true
    ) {
      // This thread already has a row on her dashboard that this message
      // could be about. Counted, never offered -- and NOT counted as
      // `alreadyTrackedCount`, which is a statement about the match key and
      // would stop being true.
      //
      // `.some`, not `.has`: a thread holding TWO applications suppresses a
      // third message matching EITHER of them, and suppresses a message
      // matching NEITHER not at all. That second half is the probe-E fix.
      threadGroupedCount += 1;
      continue;
    }

    const opened = byThread.get(threadId);
    if (opened === undefined) {
      const group: ThreadCandidateGroup = {
        representative: message,
        dismissed: message.dismissedAt !== null,
      };
      groups.push(group);
      byThread.set(threadId, [group]);
      continue;
    }
    const compatible = opened.find((group) => canShareThreadGroup(group.representative, message));
    if (compatible === undefined) {
      // Two known, differing titles (or employers) in one thread: the veto.
      const group: ThreadCandidateGroup = {
        representative: message,
        dismissed: message.dismissedAt !== null,
      };
      groups.push(group);
      opened.push(group);
      continue;
    }

    threadGroupedCount += 1;
    // A SKIP ANYWHERE IN THE GROUP SETS THE WHOLE GROUP ASIDE, and never the
    // reverse: nothing here can clear the flag. Order-independent, exactly as
    // the titled-wins rule below is -- whichever message of the conversation
    // Gmail hands back first, the group's offered/not-offered state is the
    // same. See ThreadCandidateGroup.dismissed for why the group rather than
    // the message is the unit.
    if (message.dismissedAt !== null) compatible.dismissed = true;
    // THE TITLED ONE WINS -- and only ever by replacing which UNCREATED
    // candidate is offered. Order-independent on purpose: a titled message
    // arriving after an untitled one takes the group, and an untitled one
    // arriving after a titled one does not give it back (the condition is
    // asymmetric), so a thread's offered row is the same whichever order
    // Gmail hands its mail back in.
    if (compatible.representative.role === null && message.role !== null) {
      compatible.representative = message;
    }
  }

  // SET ASIDE ROWS ARE COUNTED, NEVER OFFERED (ticket c62e5f7) -- the same
  // posture, and for the same reason, as `applicationDeletedCount`: an
  // examined, paid-for, confidently-classified candidate that appears in no
  // bucket a reader can see is the exact "the numbers don't add up" confusion
  // every count on this response exists to prevent. The arithmetic stays
  // whole: every candidate handed in is now either a row, a dismissed group,
  // or a thread-grouped sibling.
  const offered = groups.filter((group) => !group.dismissed);
  return {
    rows: offered.map((group) =>
      candidateFromMessage(
        group.representative,
        group.representative.company,
        group.representative.role,
      ),
    ),
    threadGroupedCount,
    dismissedCount: groups.length - offered.length,
  };
}

/**
 * THE PER-MESSAGE CLASSIFICATION, extracted from buildEmailImportScanResponse
 * (ticket 8cbe57b) so countPendingEmailImportDecisions can reuse it verbatim
 * over a different message set rather than inventing a second definition of
 * "pending" that could drift from what a scan actually shows. No behaviour
 * changed by the extraction -- see buildEmailImportScanResponse's own
 * comment for why this RE-RUNS DEDUP and the status decision on every call
 * rather than trusting anything stored.
 *
 * SYNCHRONOUS, not async -- matchingApplications above is the only thing
 * this loop used to await, and it never touches the database now.
 *
 * `threadApplications` (ticket 7e57bb7) is read by the GROUPING pass at the
 * bottom and by nothing in the loop itself: a message's verdict, its status
 * decision and its dedup result are all decided exactly as they were before
 * grouping existed, and grouping then decides how many ROWS the surviving
 * candidates become. Keeping it to the end is what makes "grouping cannot
 * swallow a status" structural -- see the THREAD GROUPING header above.
 */
function classifyEmailImportMessages(
  messages: readonly EmailImportMessage[],
  applications: readonly ApplicationWithCurrentStatus[],
  threadApplications: ReadonlyMap<string, readonly EmailImportThreadApplication[]>,
): ClassifiedEmailImportMessages {
  /** Messages the loop below decided should CREATE an application, in
   * received_at order. Grouped into `rows` after the loop. */
  const candidates: CandidateMessage[] = [];
  const uncertainRows: EmailImportUncertainCandidate[] = [];
  let uncertainCount = 0;
  let notApplicationCount = 0;
  let approvedCount = 0;
  let applicationDeletedCount = 0;
  let alreadyTrackedCount = 0;
  const statusUpdates: EmailStatusUpdate[] = [];
  const statusChoices: EmailStatusChoice[] = [];
  let statusUnchangedCount = 0;
  const byDomain = new Map<string, EmailImportSenderDomainCount>();

  const applicationsById = new Map(
    applications.map((row) => [row.application.id, row.application]),
  );

  for (const message of messages) {
    // SENTINEL KEY for "no domain at all" (senderDomain() above returned
    // null), so one Map<string, ...> can hold that bucket alongside every
    // real domain string without the two colliding. A plain "null" would NOT
    // be safe here: senderDomain() lowercases and never requires a TLD, so
    // an address like "careers@null" really does produce the four-character
    // domain string "null" (see the "keeps the no-domain bucket apart from a
    // sender domain that is literally the text null" test in
    // email-import.test.ts).
    // Prefixing with U+0000 rules that out: `message` here is always a row
    // read back from Postgres (all three callers go through
    // listEmailImportMessagesForScan / listApplicationVerdictMessagesForUser
    // in ./store.ts), and sender_domain is a `text` column (migration
    // 1798100000000, line 209) -- Postgres cannot store a NUL in `text`
    // (SQLSTATE 22021, same error search/run.ts's stripNul cites at its own
    // ingestion point), so `message.senderDomain` provably never contains
    // one. It is the engine enforcing this, not the From header.
    //
    // THIS PROJECT KEEPS BOTH CLAIMS ON RECORD rather than overwriting the
    // old one, per 77ee545's review: AS OF 77ee545 (and still true through
    // fdeb402), senderDomain() itself did NOT reject a NUL in its input --
    // handed one directly, it would simply pass it through into a domain
    // string. AS OF ticket 036c3c6, that is no longer true: the domain is
    // now matched positively (DOMAIN_PATTERN) rather than carved out by an
    // anchored regex, so a NUL is simply not a character the match can
    // include, the same as any other junk. Both statements are accurate for
    // the code as it stood when each was written; the guarantee this
    // sentinel actually RELIES on has always been the Postgres one above,
    // not senderDomain()'s own behaviour, which is why the sentinel's
    // correctness survived this change unaffected.
    //
    // Written as the \u0000 ESCAPE, not a literal NUL byte, on purpose
    // (ticket 77ee545). Same runtime string either way -- the collision
    // guarantee above is unchanged by this -- but a literal NUL on disk made
    // this file read as binary to GNU grep and to `rtk`'s filters, which is
    // the trap CLAUDE.md's RTK section tells every agent to work around with
    // `-a` without ever explaining why. Keep this an escape; do not
    // "simplify" it back to a raw NUL character in the source.
    const key = message.senderDomain ?? "\u0000null";
    let bucket = byDomain.get(key);
    if (bucket === undefined) {
      bucket = {
        domain: message.senderDomain,
        candidates: 0,
        uncertain: 0,
        notApplication: 0,
        total: 0,
      };
      byDomain.set(key, bucket);
    }
    bucket.total += 1;

    if (message.verdict === "uncertain") {
      uncertainCount += 1;
      bucket.uncertain += 1;
      uncertainRows.push({
        id: message.id,
        company: message.company,
        role: message.role,
        sender: message.sender,
        senderDomain: message.senderDomain,
        receivedAt: message.receivedAt.toISOString(),
        category: message.category as EmailCategory,
        applicationConfidence: message.applicationConfidence,
        reason: message.uncertainReason,
      });
      continue;
    }
    if (message.verdict === "not_application") {
      notApplicationCount += 1;
      bucket.notApplication += 1;
      continue;
    }

    bucket.candidates += 1;
    // THE RE-OFFER LOOP, CLOSED (ticket 945e806). This row was approved and
    // the user then deleted the application it created. The message row
    // survives the delete on purpose -- the FK is ON DELETE SET NULL as of
    // migration 1798300000000 -- so claimExaminedMessages still recognises
    // the Gmail id and no scan ever pays to classify this email again. What
    // it must NOT do is come back as a candidate, and nothing about the
    // row's other columns can say that: after the delete it reads exactly
    // like a classified, never-approved message, which is to say like a
    // candidate. So the flag is checked BEFORE the dedup call below (which
    // would find nothing, the application being gone) and counted rather
    // than offered.
    if (message.applicationDeletedAt !== null) {
      applicationDeletedCount += 1;
      continue;
    }
    if (message.applicationId !== null) {
      approvedCount += 1;
      continue;
    }

    // The CHECK constraint on email_import_messages guarantees the COMPANY is
    // non-null on an `application` verdict; narrowed rather than asserted so
    // a hand-edited row cannot reach createApplication with a null. The ROLE
    // is deliberately not required as of ticket a4a782c -- a null one is
    // offered and rendered as an explicit unknown.
    if (message.company === null) continue;

    const matches = matchingApplications(
      message.company,
      // A null role returns no matches, so an unknown-title email is never
      // counted as already tracked and two of them from one employer both
      // appear. The merge that would otherwise happen is ticket a4a782c's
      // central hazard -- see sameApplication.
      message.role,
      applications,
    );
    if (matches.length > 0) {
      // UNCHANGED MEANING, and deliberately counted BEFORE the status
      // decision below rather than instead of it. This number answers "how
      // many confident candidates did the tracker already hold", i.e. how
      // many rows were not created -- and that is still exactly true of such
      // a message whatever its status outcome turns out to be. So a message
      // can appear both here and in the status buckets; the two answer
      // different questions and neither is a partition of the other, the same
      // way `senderDomains[].candidates` deliberately overlaps
      // `approvedCount` (see EmailImportSenderDomainCount).
      alreadyTrackedCount += 1;
    }

    // THIS EMAIL HAS ALREADY MOVED A STATUS (ticket 904e7bc). Reported from
    // the stored fact rather than re-derived, which is the entire reason the
    // fact is stored: re-deriving asks the transition rule a second time and
    // gets "no" back, because the first request already made the move -- so
    // the user would watch a real result turn into "no changes" while her
    // scan was still running. See migration 1798500000000's header.
    //
    // CHECKED AFTER `alreadyTrackedCount`, NOT BEFORE, and the order is
    // load-bearing. An email that moved an exactly-matching application's
    // status is still an email that created nothing because the tracker
    // already held it, and that is what `alreadyTrackedCount` has always
    // meant. Checking this first short-circuited the count to zero for every
    // such message -- which is a silent redefinition of a field the wire
    // contract already published, not a new behaviour.
    if (message.statusAppliedAt !== null) {
      statusUpdates.push(
        statusUpdateForWire(
          message,
          // Null when she has since deleted it: the record that this email
          // acted outlives the row it acted on, and statusUpdateForWire then
          // names the employer from the email instead.
          message.statusApplicationId === null
            ? null
            : (applicationsById.get(message.statusApplicationId) ?? null),
        ),
      );
      continue;
    }

    // ---- THE STATUS DECISION (ticket 904e7bc) ----
    //
    // Taken BEFORE the create branch below, which is Nicole's ownership rule
    // in execution order: "about an application we DO have -> update its
    // status; about one we do NOT have -> create it. No email is ever
    // eligible for both." Every outcome but `not_a_status_email` ends this
    // message here, so an email with candidates is never also offered as a
    // row to create.
    const decision = decideEmailStatus(message, applications);
    if (decision.kind === "choose") {
      statusChoices.push({
        messageId: message.id,
        company: message.company,
        role: message.role,
        sender: message.sender,
        receivedAt: message.receivedAt.toISOString(),
        status: decision.status,
        candidates: decision.candidates.map((candidate) => ({
          applicationId: candidate.application.id,
          company: candidate.application.company,
          role: candidate.application.role,
          currentStatus: candidate.currentStatus,
        })),
      });
      continue;
    }
    if (decision.kind === "no_legal_change" && decision.via === "exact") {
      // THE EXACT PATH CONSUMES THE MESSAGE. sameApplication named THIS
      // application, it cannot legally move, and there is nothing else the
      // email could be about -- the common, correct no-op (a confirmation for
      // a row already at `applied` or beyond). Counted rather than dropped so
      // the response's arithmetic still adds up.
      statusUnchangedCount += 1;
      continue;
    }
    // A `no_legal_change` reached through the WIDENED path deliberately falls
    // THROUGH to the create branch below (review fix, case 3). All that was
    // established there is that the employer matches with an unknown role on
    // one side; "this employer's one row cannot move" is no reason to discard
    // an email that may be about a different application entirely. Before this
    // fix, an untitled Affirm rejection arriving while her only Affirm row was
    // already `rejected` became a tally in `statusUnchangedCount` -- which the
    // web renders nowhere -- where before this ticket it produced an
    // approvable untitled rejected candidate. Not counted either, because it
    // is about to be offered as a row, and a message in both buckets would
    // read as two findings.
    //
    // It cannot reach the create branch holding an exact match: an exact match
    // is always an exact-path candidate, so `matches.length > 0` and
    // `via === "widened"` cannot both hold. The guard after the switch is
    // still there, and still states why.
    if (decision.kind === "apply") {
      // NOT REACHABLE THROUGH ANY ROUTE: both callers run
      // applyEmailImportStatusUpdates immediately before this, so a message
      // whose decision is `apply` has `status_applied_at` set and was taken
      // by the branch above. Handled anyway, and handled by ASKING rather
      // than by acting, because this function's contract is that it writes
      // nothing: a future caller that forgets the apply step gets a
      // one-candidate choice the user can confirm, not a silent no-op and not
      // an unreviewed mutation from a read path.
      statusChoices.push({
        messageId: message.id,
        company: message.company,
        role: message.role,
        sender: message.sender,
        receivedAt: message.receivedAt.toISOString(),
        status: decision.status,
        candidates: [
          {
            applicationId: decision.applicationId,
            company: applicationsById.get(decision.applicationId)?.company ?? message.company,
            role: applicationsById.get(decision.applicationId)?.role ?? message.role,
            currentStatus:
              applications.find((row) => row.application.id === decision.applicationId)
                ?.currentStatus ?? null,
          },
        ],
      });
      continue;
    }
    // `not_a_status_email`: the tracker has nothing this email could be
    // about, so the CREATE half owns it from here.
    if (matches.length > 0) {
      // Unreachable in practice (an exact match is always a status
      // candidate), kept so "already tracked creates nothing" cannot be
      // broken by a future change to statusCandidatesFor.
      continue;
    }

    // One candidate -- not yet one ROW. Thread grouping below decides how
    // many rows this user's candidates become (ticket 7e57bb7).
    candidates.push({ ...message, company: message.company });
  }

  const { rows, threadGroupedCount, dismissedCount } = groupCandidatesByThread(
    candidates,
    threadApplications,
  );

  const senderDomains = [...byDomain.values()].sort(
    (a, b) =>
      b.candidates - a.candidates ||
      b.total - a.total ||
      (a.domain ?? "￿").localeCompare(b.domain ?? "￿"),
  );

  return {
    rows,
    uncertainRows,
    uncertainCount,
    notApplicationCount,
    approvedCount,
    applicationDeletedCount,
    dismissedCount,
    alreadyTrackedCount,
    threadGroupedCount,
    statusUpdates,
    statusChoices,
    statusUnchangedCount,
    senderDomains,
  };
}

/**
 * Turns a scan's stored rows into the response, RE-RUNNING DEDUP over every
 * unapproved candidate AND the status decision over every status-eligible one.
 *
 * Dedup on every scan, not just the first (this ticket's scope item 5): the
 * import entry point is permanent, so every scan after the first is
 * incremental and its candidate list is mostly mail whose application is
 * already tracked. Those are counted, not offered. This is also why the
 * check is here, on the way out, rather than at classification time -- an
 * application created between a scan's first request and its fifth has to
 * affect the rows the fifth one returns.
 *
 * THE SAME ARGUMENT NOW COVERS THE STATUS HALF (ticket 904e7bc), which is why
 * the choices are derived here and never stored: the set of applications a
 * status email could be about changes while a scan is open, so the only
 * honest candidate list is the one computed against the applications that
 * exist at the moment the response is built.
 *
 * IT STILL WRITES NOTHING. applyEmailImportStatusUpdates is a separate call
 * that its two callers (the scan step, and the resume route's
 * already-complete branch) make FIRST -- see the `apply` case below for what
 * this function does if it is ever reached without that having happened.
 */
export async function buildEmailImportScanResponse(
  scan: EmailImportScan,
  /**
   * What the CURRENT request created (ticket 762db9a), passed in rather than
   * derived, because it is the one thing on this response that is not a
   * function of the stored state: "created just now" and "created on some
   * earlier request of this scan" are indistinguishable in the database, and
   * conflating them would make a client re-add rows on every resume. Defaults
   * to none, which is the honest answer for any caller that did not create --
   * see settleEmailImportScan for the one that does.
   */
  created: readonly EmailImportCreatedApplication[] = [],
): Promise<EmailImportScanResponse> {
  const messages = await listEmailImportMessagesForScan(scan.id);

  // ONE READ FOR THE WHOLE LOOP, rather than per message. Needed by both the
  // status decision and by `statusUpdates`, which names the APPLICATION's own
  // company and role (the row on her dashboard) rather than the email's
  // reading of them. Fetched unconditionally, including for a scan with no
  // application verdicts in it at all: one indexed query on a few hundred
  // rows, against the alternative of a conditional that has to be kept in
  // step with every branch below that needs it.
  const applications = await listApplicationsWithCurrentStatus(scan.userId);
  // THE THIRD READ, AND IT HAS TO BE A READ (ticket 7e57bb7). A thread whose
  // application was created from a message this scan does not hold -- an
  // earlier window, a different scan -- is invisible to `messages` above, and
  // offering its sibling again is exactly the duplicate grouping exists to
  // stop. One indexed query on the partial (user_id, thread_id) index.
  const threadApplications = await listEmailImportThreadApplications(scan.userId);
  const classified = classifyEmailImportMessages(messages, applications, threadApplications);

  return {
    scanId: scan.id,
    windowStart: scan.windowStart.toISOString(),
    windowEnd: scan.windowEnd.toISOString(),
    lookbackDays: scan.lookbackDays,
    rows: classified.rows,
    createdApplications: [...created],
    createdCount: created.length,
    uncertainRows: classified.uncertainRows,
    uncertainCount: classified.uncertainCount,
    notApplicationCount: classified.notApplicationCount,
    approvedCount: classified.approvedCount,
    applicationDeletedCount: classified.applicationDeletedCount,
    dismissedCount: classified.dismissedCount,
    alreadyTrackedCount: classified.alreadyTrackedCount,
    threadGroupedCount: classified.threadGroupedCount,
    skippedCount: scan.skippedCount,
    outOfWindowCount: scan.outOfWindowCount,
    examinedCount: messages.length,
    // listEmailImportMessagesForScan orders by received_at ASC.
    oldestReceivedAt: messages.length > 0 ? messages[0].receivedAt.toISOString() : null,
    remaining: scan.pendingMessageIds.length,
    moreToList: scan.nextPageToken !== null,
    capped: scan.capped,
    complete: isEmailImportScanComplete(scan),
    senderDomains: classified.senderDomains,
    statusUpdates: classified.statusUpdates,
    statusChoices: classified.statusChoices,
    statusUnchangedCount: classified.statusUnchangedCount,
  };
}

/**
 * THE GLOBAL PENDING COUNT (ticket 8cbe57b): how many of this user's
 * examined emails are still something she has to decide about, across EVERY
 * scan she has ever run -- not only the one (if any) in memory right now.
 *
 * THIS IS WHY IT EXISTS AS ITS OWN FUNCTION, SEPARATE FROM A SCAN. Nicole's
 * count has to survive pressing Done and a full page reload ("if they do hit
 * done or leave before sorting, we could have the total pending in the
 * parens on the button"), and no count on EmailImportScanResponse answers
 * that: `rows`/`uncertainCount`/etc. there are scoped to the messages THAT
 * scan's own window reclaimed (listEmailImportMessagesForScan's
 * `WHERE scan_id = $1`), so a candidate from a scan run two weeks ago, over a
 * window that does not overlap today's, is invisible to it. "Pending" here
 * means the same thing it means on screen: an `application`-verdict message
 * that would still render as an approvable row, OR as an ambiguous status
 * choice she has not picked yet, OR as a row she has SET ASIDE.
 *
 * -----------------------------------------------------------------------
 * WHY A DISMISSED ROW IS ADDED BACK IN (ticket c62e5f7)
 * -----------------------------------------------------------------------
 *
 * Until c62e5f7 a skip wrote nothing, so a skipped row counted here by
 * accident: it was indistinguishable from one she had never looked at, and
 * the right answer and the accidental answer coincided. Now that a skip is
 * stored, excluding it from `rows` would silently drop it from this count
 * too, and that coincidence has to become a decision.
 *
 * IT IS ADDED BACK. Nicole's framing settles it: "they can be left until the
 * user wants to decide" makes skipping DEFERRAL, not a decision, and a
 * deferred row is work she still has. This count's whole job is to tell her
 * how much is left; a count that excluded skips would tell her she was
 * finished when she was not, which is the failure it exists to prevent.
 *
 * The obvious objection is real: a row she sets aside permanently then counts
 * forever, and eventually the number means nothing. The answer is NOT to
 * quietly exclude skips -- it is a separate, explicit "not mine" state
 * distinct from "not now", added when the number actually becomes useless
 * rather than guessed at now. Two states for two different intentions beats
 * one state that silently means both.
 *
 * THE COST OF THAT DECISION, STATED PLAINLY because it is the thing a future
 * reader will hit: a dismissed row is counted here and is absent from every
 * scan's `rows`, so once she presses Done there is no screen that will show
 * it to her again. The button can therefore read "(3)" while a fresh scan
 * offers nothing -- honest about how much is undecided, and with no
 * affordance to go and decide it. Un-dismissing exists as an endpoint (the
 * Reject button has always been a toggle, so the toggle needed both halves)
 * but there is nothing that surfaces an older session's skips to toggle. That
 * is the "not mine" state's job and it is deliberately not built here.
 *
 * Reuses classifyEmailImportMessages -- the exact per-message classification
 * buildEmailImportScanResponse runs -- over every `application`-verdict
 * message this user has, rather than a second, cheaper definition of
 * "pending" that could silently disagree with what a scan would actually
 * show her.
 *
 * DELIBERATELY DOES NOT CALL applyEmailImportStatusUpdates FIRST. That
 * function writes status events, and a GET that exists only to answer "how
 * many are left" must not mutate anything on the way to answering. The one
 * consequence: a message whose status change is legal and unambiguous but
 * has not yet been auto-applied (classifyEmailImportMessages's `apply`
 * branch) is counted here as a status choice rather than correctly
 * invisible -- exactly the gap that branch's own comment already names as
 * unreachable through the real scan routes, reached here because this is
 * the one caller allowed to ask without having applied first. It corrects
 * itself the moment any scan step next runs for this user, the same way the
 * rest of this feature already tolerates a transient lag between steps.
 */
export async function countPendingEmailImportDecisions(userId: string): Promise<number> {
  const [messages, applications, threadApplications] = await Promise.all([
    listApplicationVerdictMessagesForUser(userId),
    listApplicationsWithCurrentStatus(userId),
    // Grouping has to run here too, and with the same inputs: the button's
    // count would otherwise promise more rows than the scan it opens can show
    // (ticket 7e57bb7). This caller's `messages` is already every
    // application-verdict message for the user, so the map is largely
    // derivable from it -- asked for anyway, so there is ONE definition of
    // "this thread already has an application" rather than two that can drift.
    listEmailImportThreadApplications(userId),
  ]);
  const classified = classifyEmailImportMessages(messages, applications, threadApplications);
  // THE QUERY COUNT IS UNCHANGED BY THIS TICKET, and that is load-bearing:
  // 8cbe57b's review measured this endpoint at 162 queries for 160 unsettled
  // messages and collapsed it to a CONSTANT (the Promise.all above and
  // nothing else), and `dismissedCount` must not quietly undo that.
  // It cannot: it is read off the same single classification pass as `rows`,
  // from a column already in MESSAGE_SELECT. No statement anywhere in this
  // function scales with the number of messages -- see matchingApplications
  // for what the N+1 was and why it is gone.
  return classified.rows.length + classified.statusChoices.length + classified.dismissedCount;
}

function candidateFromMessage(
  message: EmailImportMessage,
  company: string,
  role: string | null,
): EmailImportCandidate {
  const category = message.category as EmailCategory;
  return {
    id: message.id,
    company,
    role,
    sender: message.sender,
    senderDomain: message.senderDomain,
    receivedAt: message.receivedAt.toISOString(),
    category,
    applicationConfidence: message.applicationConfidence,
    suggestedStatus: statusForCategory(category),
  };
}

export interface LookFurtherBackEstimate {
  /** The widened window's own start, ISO 8601. */
  windowStart: string;
  lookbackDays: number;
  /**
   * HOW MANY MESSAGES EXTENDING THE WINDOW WOULD ACTUALLY EXAMINE -- the
   * number this ticket exists to report BEFORE the cost is spent.
   *
   * Already-classified mail is excluded, because re-listing the original 90
   * days is free and re-reading it is not: a widened window re-lists
   * everything the first one did, and only the ids with no stored verdict
   * cost anything.
   */
  wouldExamine: number;
  /** Listed by the widened query and already classified, so free. */
  alreadyExamined: number;
  /** The widened listing hit the client's page cap, so `wouldExamine` is a
   * floor rather than the whole number. */
  capped: boolean;
}

/**
 * LOOK-FURTHER-BACK, ESTIMATE HALF: lists the widened window and reports
 * what reading it would cost, WITHOUT reading anything.
 *
 * It makes no getMessage call and no classifier call -- only
 * messages.list, which is free -- and that is a structural property of this
 * function rather than a promise about how it is used: there is no code path
 * here that can classify. "The cost is visible before it is spent" is
 * enforced by the function not being able to spend it.
 */
export async function estimateLookFurtherBack(
  deps: EmailImportScanDeps,
  scan: EmailImportScan,
  lookbackDays: number,
): Promise<LookFurtherBackEstimate> {
  const gmail = deps.gmailClientForUser(scan.userId);
  const windowStart = emailImportWindowStart(scan.windowEnd, lookbackDays);
  const page = await gmail.listMessageIds({
    query: buildApplicationMailQuery({ now: scan.windowEnd, lookbackDays }),
    pageSize: LIST_PAGE_SIZE,
  });
  const unexamined = await filterUnexaminedMessageIds(scan.userId, page.messageIds);
  return {
    windowStart: windowStart.toISOString(),
    lookbackDays,
    wouldExamine: unexamined.length,
    alreadyExamined: page.messageIds.length - unexamined.length,
    capped: page.capped,
  };
}

/**
 * LOOK-FURTHER-BACK, COMMIT HALF: widens the scan's own window and queues
 * the mail that widening exposed, then runs one ordinary step.
 *
 * The scan keeps its identity and its counts rather than becoming a second
 * scan, because from the user's side this is the same act of looking -- she
 * asked for more of the same window, not for a new report. The widened
 * window is written to the scan row, so a resume after this point resumes
 * the WIDER walk.
 */
export async function extendEmailImportScan(
  deps: EmailImportScanDeps,
  scan: EmailImportScan,
  lookbackDays: number,
): Promise<EmailImportScanResponse> {
  const gmail = deps.gmailClientForUser(scan.userId);
  const windowStart = emailImportWindowStart(scan.windowEnd, lookbackDays);
  const page = await gmail.listMessageIds({
    query: buildApplicationMailQuery({ now: scan.windowEnd, lookbackDays }),
    pageSize: LIST_PAGE_SIZE,
  });

  const claimed = await claimExaminedMessages(scan.userId, scan.id, page.messageIds);
  const alreadyExamined = new Set(claimed.map((row) => row.gmailMessageId));
  const pending = [...scan.pendingMessageIds];
  const queued = new Set(pending);
  for (const id of page.messageIds) {
    if (!alreadyExamined.has(id) && !queued.has(id)) {
      pending.push(id);
      queued.add(id);
    }
  }

  const widened = await saveEmailImportScanWalk({
    scanId: scan.id,
    pendingMessageIds: pending,
    nextPageToken: page.nextPageToken,
    pagesFetched: scan.pagesFetched + page.pagesFetched,
    capped: page.capped,
    skippedCount: scan.skippedCount,
    outOfWindowCount: scan.outOfWindowCount,
    windowStart,
    lookbackDays,
  });

  return await runEmailImportScanStep(deps, widened);
}
