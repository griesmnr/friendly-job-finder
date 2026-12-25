import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DatabaseError } from "pg";
import { requireSession } from "../../auth/session.js";
import { GoogleOAuthNotConfiguredError } from "../../integrations/google/config.js";
import { GmailError, GoogleReauthRequiredError } from "../../integrations/google/gmail/client.js";
import { DEFAULT_LOOKBACK_DAYS } from "../../integrations/google/gmail/filter.js";
import { EmailClassificationError } from "../classifier.js";
import type { EmailCategory } from "../classifier.js";
import {
  type EmailImportScanDeps,
  type EmailImportScanResponse,
  type LookFurtherBackEstimate,
  buildEmailImportScanResponse,
  countPendingEmailImportDecisions,
  emailImportWindowStart,
  estimateLookFurtherBack,
  extendEmailImportScan,
  runEmailImportScanStep,
  settleEmailImportScan,
  statusForCategory,
} from "./scan.js";
import {
  type EmailImportScan,
  applyEmailImportStatusUpdate,
  approveEmailImportCandidate,
  createEmailImportScan,
  dismissEmailImportCandidate,
  getEmailImportMessage,
  getEmailImportScan,
  getLatestEmailImportScan,
  isEmailImportScanComplete,
  restoreEmailImportCandidate,
} from "./store.js";

/**
 * THE EMAIL-IMPORT ENDPOINTS (ticket d558d48, epic c7015f7; pending count
 * ticket 8cbe57b).
 *
 *   POST /email-import/scan                    start a scan, do one step
 *   POST /email-import/scan/resume             do one more step
 *   POST /email-import/scan/look-further-back  widen the window
 *   POST /email-import/candidates/:id/approve  create one application
 *   POST /email-import/candidates/:id/status   move one EXISTING application
 *                                              (ticket 904e7bc)
 *   POST   /email-import/candidates/:id/dismiss  set one row aside, undecided
 *   DELETE /email-import/candidates/:id/dismiss  put it back in play
 *                                              (both ticket c62e5f7)
 *   GET  /email-import/pending-count           how many are still undecided,
 *                                              across every scan ever run
 *                                              (ticket 8cbe57b)
 *
 * SINCE THE INVERSION (ticket 762db9a, epic 4ac17ee) THE SCAN ROUTES CREATE.
 * A confident candidate becomes an application during the scan, with no
 * approve call in the path -- Nicole, 2026-12-23: "this is the way i want to
 * go, and im ready for the backend to match." /approve therefore no longer
 * has a candidate to act on in the ordinary flow and answers
 * `already_approved` naming the row the scan created. It is KEPT rather than
 * removed: it is still the durable guard against a client holding an older
 * candidate list (7e57bb7's thread guard and ed55128's dedupe both live in its
 * transaction, which the scan now drives), and retiring the endpoint belongs
 * with the web child of the epic, not here.
 *
 * /approve and /status were the two halves of Nicole's one button, and are
 * still the only two places a CLIENT can turn a scan's findings into a change.
 * Which of them an email is eligible for is decided by the scan, never by the
 * client: a message with status candidates is never offered as a create
 * candidate, and `/status` refuses any application the message could not be
 * about. Pressing the wrong one is a 409, not a mis-filed application.
 *
 * THE DISMISS PAIR CHANGES NOTHING ABOUT ANY APPLICATION, which is what makes
 * it a different kind of endpoint from those two: it records that the user
 * has NOT decided yet. A dismissed row is not offered again, and still counts
 * as pending -- see countPendingEmailImportDecisions for why both halves of
 * that are deliberate. There are two routes rather than one toggle because
 * the Reject button has always been a toggle (ticket 8cbe57b), and an
 * idempotent endpoint per DIRECTION cannot be made to disagree with the
 * screen by two clicks arriving out of order, which a single flip-it endpoint
 * can.
 *
 * The pending-count route is the only GET and the only one with no scan in play at all
 * -- see countPendingEmailImportDecisions in ./scan.ts for why the count it
 * answers cannot be read off any scan response.
 *
 * Every one requires a session, like every other authenticated route here.
 *
 * -----------------------------------------------------------------------
 * WHY RESUME TAKES scanId IN THE BODY AND DEFAULTS TO "THE LATEST ONE"
 * -----------------------------------------------------------------------
 *
 * Because the thing it has to survive is a CLOSED LAPTOP, and a closed
 * laptop takes the client's memory of the scan id with it. A resume route
 * that could only be reached with an id the client no longer has would meet
 * the letter of "resumable" and none of its point. So the id is optional and
 * the default is this user's most recent scan -- which is the one she was
 * looking at, because a scan is started by pressing a button and there is
 * never a second one in flight.
 *
 * -----------------------------------------------------------------------
 * NO MAILBOX CONTENT REACHES A LOG LINE FROM HERE
 * -----------------------------------------------------------------------
 *
 * Not by care at each call site -- by having exactly one way out. Every
 * handler funnels failures through `failure()` below, which logs the error's
 * CLASS NAME and nothing else: not its message, not its stack, not a
 * stringification of it. That is the same discipline the Gmail client's
 * `transportReason` already applies to transport failures, applied to every
 * error this feature can produce, including ones from libraries this code
 * did not write.
 *
 * It matters here more than almost anywhere else in the app: the values
 * passing through these handlers are a private mailbox's subjects, bodies,
 * senders, and the classifier's model-authored `evidence` sentence, which
 * EmailReading's own comment says to treat exactly like body content. An
 * SDK that helpfully includes a request body in an exception message would
 * otherwise put an email into the log, and no amount of reviewing THIS
 * file's own log calls would catch that.
 */

export interface EmailImportRouteOptions {
  deps: EmailImportScanDeps;
}

/**
 * The widest window this app will ask Gmail for: ten years.
 *
 * Not a technical limit -- Gmail will happily answer `after:` bounds older
 * than that. It is a cost ceiling, since every extra year of history is more
 * mail to read at ce48a37's measured per-email price, and a request body is
 * the wrong place to be able to spend an unbounded amount of someone's
 * money. Ten years is comfortably longer than any job search's useful
 * history.
 */
export const MAX_LOOKBACK_DAYS = 3650;

interface ScanBody {
  lookbackDays?: unknown;
}

interface ResumeBody {
  scanId?: unknown;
}

interface LookFurtherBackBody {
  scanId?: unknown;
  lookbackDays?: unknown;
  confirm?: unknown;
}

interface StatusBody {
  applicationId?: unknown;
}

/** 400 payloads, and the shape every error in this file uses. */
interface ErrorBody {
  error: string;
  message: string;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: ErrorBody };

function parseLookbackDays(raw: unknown, fallback: number): Parsed<number> {
  if (raw === undefined || raw === null) return { ok: true, value: fallback };
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > MAX_LOOKBACK_DAYS) {
    return {
      ok: false,
      error: {
        error: "invalid_lookback_days",
        message: `lookbackDays must be a whole number of days between 1 and ${MAX_LOOKBACK_DAYS}.`,
      },
    };
  }
  return { ok: true, value: raw };
}

/**
 * The application the user picked. REQUIRED and non-empty -- unlike
 * `scanId`, there is no sensible default: "apply this email to whichever
 * application you like" is precisely the guess this whole feature refuses to
 * make.
 *
 * Shape only. Whether the id is one this message could be about is not a
 * parsing question and is answered under the locks, in
 * applyEmailImportStatusUpdate.
 */
function parseApplicationId(raw: unknown): Parsed<string> {
  if (typeof raw !== "string" || raw.trim() === "") {
    return {
      ok: false,
      error: {
        error: "invalid_application_id",
        message: "applicationId must be a non-empty string: say which application to update.",
      },
    };
  }
  return { ok: true, value: raw };
}

function parseScanId(raw: unknown): Parsed<string | null> {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "string" || raw.trim() === "") {
    return {
      ok: false,
      error: { error: "invalid_scan_id", message: "scanId must be a non-empty string." },
    };
  }
  return { ok: true, value: raw };
}

const ALREADY_RUNNING: ErrorBody = {
  error: "scan_already_running",
  message: "An email import is already running for this account. Wait for it to answer.",
};

/** Shared by both candidate routes -- one spelling of "no such candidate",
 * used for a row that was never there and for one that vanished between the
 * read and the lock. */
const CANDIDATE_NOT_FOUND: ErrorBody = {
  error: "candidate_not_found",
  message: "No such email-import candidate for this account.",
};

/** Ticket c62e5f7. The candidate exists and this account owns it; what does
 * not exist is anything left to defer about it. */
const NOT_DISMISSABLE: ErrorBody = {
  error: "not_dismissable",
  message:
    "This email isn't an undecided candidate, so there's nothing to set aside -- it was either never offered, or it's already been decided.",
};

const NO_SCAN: ErrorBody = {
  error: "no_scan",
  message: "There is no email-import scan to resume for this account. Start one first.",
};

/**
 * THE ONE EXIT FOR EVERY FAILURE, and the reason no mailbox content can
 * reach a log line from this feature.
 *
 * `errorName` is the only thing taken off the error. Deliberately not
 * `err.message`, not `err.stack`, not `String(err)`: the error may have been
 * constructed by an SDK that put a request body in it, and this feature's
 * request bodies are private email. The route's own response message is
 * composed from values this process chose, exactly like
 * describeGmailFailure's.
 */
function failure(request: FastifyRequest, reply: FastifyReply, err: unknown): FastifyReply {
  const errorName = err instanceof Error && err.name !== "" ? err.name : "unknown error";

  if (err instanceof GoogleOAuthNotConfiguredError) {
    request.log.warn({ errorName }, "email import: Google OAuth is not configured on this server");
    return reply.code(503).send({
      error: "google_not_configured",
      message:
        "This server has no Google OAuth client configured, so it cannot read any mailbox. Nothing was scanned.",
    } satisfies ErrorBody);
  }

  if (err instanceof GoogleReauthRequiredError) {
    // THE ONE RE-CONSENT SIGNAL. d50845b's amended 401 rule: only
    // `invalid_grant` from the token exchange proves the grant is gone, and
    // only getGoogleAccessToken can see that -- a bare Gmail 401 is not
    // evidence of revocation and must not send a user through consent.
    request.log.info({ errorName }, "email import: Google access must be granted again");
    return reply.code(409).send({
      error: "google_reauth_required",
      message:
        "This account's Google access is no longer valid, so Gmail could not be read. Connect Google again.",
    } satisfies ErrorBody);
  }

  if (err instanceof GmailError) {
    request.log.warn({ errorName }, "email import: Gmail request failed");
    return reply.code(502).send({
      error: "gmail_unavailable",
      message: "Gmail could not be read just now. Nothing was lost -- the scan can be resumed.",
    } satisfies ErrorBody);
  }

  if (err instanceof EmailClassificationError) {
    request.log.warn(
      // `reason` is one of five fixed codes on the error class, not free
      // text and not derived from the email -- safe, and the only thing
      // that makes this failure diagnosable at all.
      { errorName, reason: err.reason },
      "email import: the classifier returned a reply that could not be read",
    );
    return reply.code(502).send({
      error: "classifier_failed",
      message: "An email could not be classified just now. The scan can be resumed.",
    } satisfies ErrorBody);
  }

  // TICKET fdeb402: a pg `DatabaseError`'s `.name` is the literal string
  // "error" (see errorName above), so without this branch a deadlock
  // (40P01), a foreign-key violation (23503), a CHECK violation (23514) and
  // a NOT NULL violation (23502) were all indistinguishable in the log --
  // "unexpected failure" and nothing else. `code` is the SQLSTATE and is
  // always present on a real DatabaseError; `constraint` is only set when
  // the violation was a constraint (not, say, a deadlock), hence the
  // `undefined` default rather than a required field. Neither is
  // mailbox content -- both are Postgres' own fixed vocabulary for what it
  // rejected, exactly like `reason` on the EmailClassificationError branch
  // above.
  if (err instanceof DatabaseError) {
    request.log.error(
      { errorName, code: err.code, constraint: err.constraint },
      "email import: unexpected failure",
    );
    return reply.code(500).send({
      error: "email_import_failed",
      message:
        "The email import could not be completed. Nothing was lost -- the scan can be resumed.",
    } satisfies ErrorBody);
  }

  request.log.error({ errorName }, "email import: unexpected failure");
  return reply.code(500).send({
    error: "email_import_failed",
    message:
      "The email import could not be completed. Nothing was lost -- the scan can be resumed.",
  } satisfies ErrorBody);
}

export function registerEmailImportRoutes(
  app: FastifyInstance,
  options: EmailImportRouteOptions,
): void {
  const { deps } = options;

  /**
   * USER IDS WITH A SCAN STEP IN FLIGHT RIGHT NOW.
   *
   * Same guard, and the same reasoning, as SearchScheduler.trigger's 409:
   * a step is a read-modify-write over the scan row's counters and work
   * queue (see saveEmailImportScanWalk), so two of them at once on one scan
   * would lose a counter and pay twice for the same emails. Added and
   * removed synchronously around the await, so a second request arriving in
   * the same tick cannot miss the entry.
   *
   * Keyed by USER and not by scan, because the first route has no scan id to
   * key on yet, and because one user has one import in flight by
   * construction: it is a button.
   *
   * Created per registration rather than at module scope so two apps in one
   * test process do not share it. Per-process, with the residue
   * saveEmailImportScanWalk's own comment states.
   */
  const inFlight = new Set<string>();

  /**
   * START A SCAN.
   *
   * Always a NEW scan rather than resuming whatever was last left open: the
   * button this serves says "Import applications from email", and pressing
   * it means "look now", over a window ending now. A half-finished scan from
   * last week is still resumable by its id.
   *
   * Answers with the first step's results, not with an empty "started" --
   * for a small mailbox that is the whole answer, and for a large one it is
   * the first page of it with `remaining` saying so.
   */
  app.post<{ Body: ScanBody }>(
    "/email-import/scan",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const body = (request.body ?? {}) as ScanBody;

      const lookbackDays = parseLookbackDays(body.lookbackDays, DEFAULT_LOOKBACK_DAYS);
      if (!lookbackDays.ok) return reply.code(400).send(lookbackDays.error);

      if (inFlight.has(user.id)) return reply.code(409).send(ALREADY_RUNNING);
      inFlight.add(user.id);
      try {
        const windowEnd = new Date();
        const scan = await createEmailImportScan({
          userId: user.id,
          windowEnd,
          windowStart: emailImportWindowStart(windowEnd, lookbackDays.value),
          lookbackDays: lookbackDays.value,
        });
        const response: EmailImportScanResponse = await runEmailImportScanStep(deps, scan);
        return reply.code(201).send(response);
      } catch (err) {
        return failure(request, reply, err);
      } finally {
        inFlight.delete(user.id);
      }
    },
  );

  /**
   * DO ONE MORE STEP OF A SCAN -- the closed-laptop endpoint.
   *
   * Idempotent in the only sense that matters here: resuming a finished scan
   * does no Gmail work and no classification (there is nothing pending and
   * nothing left to list), and simply reports the scan again. So a client
   * that polls one time too many costs nothing.
   */
  app.post<{ Body: ResumeBody }>(
    "/email-import/scan/resume",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const body = (request.body ?? {}) as ResumeBody;

      const scanId = parseScanId(body.scanId);
      if (!scanId.ok) return reply.code(400).send(scanId.error);

      if (inFlight.has(user.id)) return reply.code(409).send(ALREADY_RUNNING);
      inFlight.add(user.id);
      try {
        const scan = await loadScan(user.id, scanId.value);
        if (scan === null) return reply.code(404).send(NO_SCAN);

        // A finished scan is reported, not re-walked. Checked here rather
        // than inside the step so that "resume does no work when there is
        // none" is visible at the route and cannot be reintroduced by a
        // change to the step's listing condition -- but through the SAME
        // derivation the response reports, never a second spelling of it.
        if (isEmailImportScanComplete(scan)) {
          // THE SETTLE PHASE STILL RUNS (ticket 904e7bc for the status half,
          // 762db9a for the create half), even though no mailbox work does. It
          // is not part of "walking the mailbox" -- it reads only what is
          // already stored -- and the picture it decides against can have
          // changed since the last step: an application deleted by hand, a row
          // un-dismissed, an application created from a different scan's mail.
          // Skipping it here would make a completed scan's response claim
          // "nothing to do" about work it declined to look at.
          //
          // THE SAME FUNCTION THE STEP RUNS, not a status-only subset of it.
          // Before the inversion this branch could only apply statuses, because
          // creating was the user's click; now creating is the scan's job, and
          // a completed scan that refused to create would leave a confident
          // candidate sitting in `rows` with nothing left to press.
          const created = await settleEmailImportScan(scan);
          return reply.code(200).send(await buildEmailImportScanResponse(scan, created));
        }

        const response: EmailImportScanResponse = await runEmailImportScanStep(deps, scan);
        return reply.code(200).send(response);
      } catch (err) {
        return failure(request, reply, err);
      } finally {
        inFlight.delete(user.id);
      }
    },
  );

  /**
   * LOOK FURTHER BACK, IN TWO HALVES, AND THE DEFAULT HALF IS THE FREE ONE.
   *
   * Without `confirm: true` this reports how many messages widening the
   * window WOULD examine and examines none of them -- the cost is visible
   * before it is spent, which is this part of the ticket's whole point. The
   * estimate costs only messages.list calls, which are free.
   *
   * `confirm: true` widens the scan's own window and runs a step.
   *
   * It must widen: a `lookbackDays` at or below the scan's current one is
   * rejected rather than silently accepted, because narrowing a window
   * would strand the mail already classified inside it under a window that
   * no longer contains it -- and "look further back" cannot mean "look less
   * far back".
   */
  app.post<{ Body: LookFurtherBackBody }>(
    "/email-import/scan/look-further-back",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const body = (request.body ?? {}) as LookFurtherBackBody;

      const scanId = parseScanId(body.scanId);
      if (!scanId.ok) return reply.code(400).send(scanId.error);
      if (body.lookbackDays === undefined || body.lookbackDays === null) {
        return reply.code(400).send({
          error: "invalid_lookback_days",
          message: "lookbackDays is required: say how far back to look.",
        } satisfies ErrorBody);
      }
      const lookbackDays = parseLookbackDays(body.lookbackDays, DEFAULT_LOOKBACK_DAYS);
      if (!lookbackDays.ok) return reply.code(400).send(lookbackDays.error);
      if (body.confirm !== undefined && typeof body.confirm !== "boolean") {
        return reply.code(400).send({
          error: "invalid_confirm",
          message: "confirm must be a boolean.",
        } satisfies ErrorBody);
      }

      if (inFlight.has(user.id)) return reply.code(409).send(ALREADY_RUNNING);
      inFlight.add(user.id);
      try {
        const scan = await loadScan(user.id, scanId.value);
        if (scan === null) return reply.code(404).send(NO_SCAN);

        if (lookbackDays.value <= scan.lookbackDays) {
          return reply.code(400).send({
            error: "not_further_back",
            message: `This scan already covers ${scan.lookbackDays} days. Looking further back needs a larger lookbackDays.`,
          } satisfies ErrorBody);
        }

        if (body.confirm === true) {
          const response: EmailImportScanResponse = await extendEmailImportScan(
            deps,
            scan,
            lookbackDays.value,
          );
          return reply.code(200).send(response);
        }

        const estimate: LookFurtherBackEstimate = await estimateLookFurtherBack(
          deps,
          scan,
          lookbackDays.value,
        );
        return reply.code(200).send({
          scanId: scan.id,
          examined: false,
          ...estimate,
        });
      } catch (err) {
        return failure(request, reply, err);
      } finally {
        inFlight.delete(user.id);
      }
    },
  );

  /**
   * APPROVE ONE CANDIDATE -- creates the application IMMEDIATELY (ticket
   * e0eaaf8). There is no batch create, and there is deliberately no
   * un-approve: 1957c32 is open and is Nicole's decision.
   *
   * Dedup runs on EVERY approval, not only on the scan that produced the
   * row, because minutes can pass between the two and the application may
   * have arrived from a live search or by hand in between. A duplicate
   * answers 200 naming the row that already tracks it -- not an error,
   * because from the user's side "it's already there" is the thing she
   * wanted to be true.
   */
  app.post<{ Params: { id: string } }>(
    "/email-import/candidates/:id/approve",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;

      try {
        const candidate = await getEmailImportMessage(user.id, request.params.id);
        if (candidate === null) {
          return reply.code(404).send(CANDIDATE_NOT_FOUND);
        }
        if (candidate.verdict !== "application" || candidate.company === null) {
          // Not approvable, and this is the one place that has to say so: an
          // `uncertain` row is counted, never offered.
          //
          // A MISSING ROLE IS NO LONGER A REASON (ticket a4a782c). c7015f7's
          // rule was "an import that cannot confidently identify a company
          // and a role is not created"; the company half stands -- without an
          // employer there is nothing to create -- and the role half is what
          // turned 42 of the 53 unresolved messages on Nicole's real import
          // into tally marks. An unknown title is approved as NULL and shown
          // as an explicit unknown.
          return reply.code(409).send({
            error: "not_approvable",
            message:
              "This email was not confidently identified as an application with a known company, so no application can be created from it.",
          } satisfies ErrorBody);
        }

        const category = candidate.category as EmailCategory;
        const result = await approveEmailImportCandidate({
          userId: user.id,
          messageRowId: candidate.id,
          company: candidate.company,
          role: candidate.role,
          status: statusForCategory(category),
          // A FIXED CODE PLUS THE CATEGORY, which is one of seven constants
          // -- never the subject, the body, or the model's evidence
          // sentence. This string is stored and served back by GET
          // /applications, so it is held to the same no-content rule as a
          // log line.
          rawNote: `Imported from email (${category})`,
        });

        if (result.outcome === "created") {
          return reply.code(201).send({
            created: true,
            application: {
              id: result.application.id,
              company: result.application.company,
              role: result.application.role,
              origin: result.application.origin,
              createdAt: result.application.createdAt.toISOString(),
            },
            status: result.status,
          });
        }

        if (result.outcome === "duplicate") {
          return reply.code(200).send({
            created: false,
            reason: "already_tracked",
            applicationId: result.applicationId,
          });
        }

        if (result.outcome === "application_deleted") {
          // Ticket 945e806: this message WAS approved and the user then
          // deleted the application it created. Approving again would
          // recreate exactly the row she removed, which is the loop delete
          // exists to avoid -- reached here rather than through a re-scan,
          // by a client holding a candidate list from before the delete.
          //
          // 409, not 404: the candidate exists and this account owns it.
          // Saying "no such candidate" would be a lie that invites a reload
          // and another attempt.
          return reply.code(409).send({
            error: "application_deleted",
            message:
              "The application created from this email was deleted, so it will not be created again.",
          } satisfies ErrorBody);
        }

        if (result.outcome === "not_found") {
          // The row was deleted between the read above and the lock.
          return reply.code(404).send(CANDIDATE_NOT_FOUND);
        }
        return reply.code(200).send({
          created: false,
          reason: "already_approved",
          applicationId: result.applicationId,
        });
      } catch (err) {
        return failure(request, reply, err);
      }
    },
  );

  /**
   * APPLY ONE STATUS CHANGE TO ONE EXISTING APPLICATION (ticket 904e7bc) --
   * the "she picks" half of Nicole's auto-versus-ask rule.
   *
   * Reached only for an AMBIGUOUS status email: one that matched more than one
   * of her applications, which the scan response reported in `statusChoices`
   * having changed nothing. The unambiguous ones never come here -- the scan
   * applied them itself, because "approving a change she was always going to
   * approve is pure friction" (Nicole, 2026-12-22).
   *
   * THE BODY'S `applicationId` IS A CHOICE, NOT AN INSTRUCTION. The store's
   * applyEmailImportStatusUpdate re-derives this message's candidate set
   * under its own locks and refuses anything outside it, and re-checks the
   * transition rule -- so this endpoint cannot be used to set an arbitrary
   * application to an arbitrary status, and cannot be used to make a move the
   * scan itself would have refused. The client chooses WHICH; it does not get
   * to choose WHETHER.
   *
   * No `inFlight` guard, for the same reason approve-one has none: there is no
   * read-modify-write over the scan row here, and two clicks on one choice
   * serialise on the message row's lock and answer `already_applied`.
   */
  app.post<{ Params: { id: string }; Body: StatusBody }>(
    "/email-import/candidates/:id/status",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      const body = (request.body ?? {}) as StatusBody;

      const applicationId = parseApplicationId(body.applicationId);
      if (!applicationId.ok) return reply.code(400).send(applicationId.error);

      try {
        const candidate = await getEmailImportMessage(user.id, request.params.id);
        if (candidate === null) {
          return reply.code(404).send(CANDIDATE_NOT_FOUND);
        }

        const result = await applyEmailImportStatusUpdate({
          userId: user.id,
          messageRowId: candidate.id,
          applicationId: applicationId.value,
          // A FIXED CODE PLUS THE CATEGORY -- never the subject, the body, or
          // the model's evidence sentence. Identical to the string the scan's
          // automatic path writes, deliberately: the status timeline must not
          // record WHO decided in a field whose whole contract is that it
          // carries no email content, and from the application's point of view
          // both are "this status came from email".
          rawNote: `Status from email (${candidate.category})`,
        });

        if (result.outcome === "applied") {
          return reply.code(200).send({
            updated: true,
            applicationId: result.applicationId,
            company: result.company,
            role: result.role,
            status: result.status,
          });
        }

        if (result.outcome === "already_applied") {
          // 200, not an error: from her side "it's already done" is the thing
          // she wanted to be true. Same posture as approve-one's
          // `already_approved`.
          return reply.code(200).send({
            updated: false,
            reason: "already_applied",
            applicationId: result.applicationId,
          });
        }

        if (result.outcome === "illegal_transition") {
          return reply.code(409).send({
            error: "status_change_refused",
            message:
              "That application's status can't be changed by this email, so nothing was changed.",
          } satisfies ErrorBody);
        }

        if (result.outcome === "not_a_candidate") {
          // 409, not 404: both the email and the application exist and this
          // account owns both. What does not exist is any reason to think the
          // one is about the other.
          return reply.code(409).send({
            error: "not_a_status_candidate",
            message: "This email isn't about that application, so nothing was changed.",
          } satisfies ErrorBody);
        }

        if (result.outcome === "not_eligible") {
          return reply.code(409).send({
            error: "not_a_status_update",
            message:
              "This email can't change an application's status -- it was either never confidently identified, or it created an application of its own.",
          } satisfies ErrorBody);
        }

        // `not_found`: the message row or the application went away between
        // the read above and the locks.
        return reply.code(404).send(CANDIDATE_NOT_FOUND);
      } catch (err) {
        return failure(request, reply, err);
      }
    },
  );

  /**
   * SET ONE ROW ASIDE WITHOUT DECIDING IT (ticket c62e5f7) -- the server side
   * of the Reject button.
   *
   * THE BUG THIS CLOSES. A skip used to be React state and nothing else, and
   * `resetImportState()` cleared it from three call sites including Done. So
   * "they can be left until the user wants to decide" (Nicole) shipped as
   * "they can be left until she presses Done": she skipped ten rows, pressed
   * Done, and the next scan offered all ten again as fresh unmarked
   * candidates. The pending count was right the whole time, which is exactly
   * what hid it -- the button honestly said ten things were left while the
   * list had lost WHICH ten.
   *
   * IDEMPOTENT: dismissing an already-dismissed row answers 200 without
   * moving the timestamp. Two clicks are a user action, not a server
   * complaint, and a 409 for a row already in the state asked for would be a
   * lie the client would have to special-case.
   *
   * No `inFlight` guard, for the reason approve-one has none: there is no
   * read-modify-write over the scan row here, and the store's own WHERE
   * clause is what settles a race with a concurrent approve -- whichever
   * lands first, the other finds the row no longer matching and says so.
   */
  app.post<{ Params: { id: string } }>(
    "/email-import/candidates/:id/dismiss",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      try {
        // ONE STATEMENT, NOT A READ THEN A WRITE. Unlike /approve and
        // /status, which must read the candidate to know what to create or
        // move, every rule about whether this row may be set aside is
        // expressible in a WHERE clause -- so it lives there, and there is no
        // window for a concurrent approve to land in between. See
        // dismissEmailImportCandidate.
        const result = await dismissEmailImportCandidate(user.id, request.params.id);
        if (result.outcome === "not_found") {
          return reply.code(404).send(CANDIDATE_NOT_FOUND);
        }
        if (result.outcome === "not_dismissable") {
          return reply.code(409).send(NOT_DISMISSABLE);
        }
        return reply.code(200).send({ dismissed: true } satisfies EmailImportDismissBody);
      } catch (err) {
        return failure(request, reply, err);
      }
    },
  );

  /**
   * PUT A SET-ASIDE ROW BACK IN PLAY (ticket c62e5f7).
   *
   * THIS EXISTS BECAUSE THE REJECT BUTTON IS A TOGGLE, not because
   * un-dismissing was asked for in its own right: `handleRejectRow` flips a
   * row between "Skipped." and pending on successive clicks and has done
   * since 8cbe57b. Persisting only the first half of that toggle would leave
   * the screen saying "pending" while the server said "set aside", and the
   * row would then vanish from the next scan having just been shown as back
   * in play.
   *
   * WHAT IT IS NOT: a way back to a skip from an EARLIER session. Nothing
   * surfaces a dismissed row again -- see countPendingEmailImportDecisions,
   * which states that cost rather than leaving it to be discovered.
   *
   * Idempotent, and deliberately NOT fussy about eligibility: clearing the
   * flag can never produce a state the schema forbids, and a row that was
   * never set aside is already in the state this asks for. The only failure
   * is the row not existing.
   */
  app.delete<{ Params: { id: string } }>(
    "/email-import/candidates/:id/dismiss",
    { preHandler: requireSession },
    async (request, reply) => {
      const user = request.authUser as NonNullable<typeof request.authUser>;
      try {
        const result = await restoreEmailImportCandidate(user.id, request.params.id);
        if (result.outcome === "not_found") {
          return reply.code(404).send(CANDIDATE_NOT_FOUND);
        }
        return reply.code(200).send({ dismissed: false } satisfies EmailImportDismissBody);
      } catch (err) {
        return failure(request, reply, err);
      }
    },
  );

  /**
   * THE PENDING COUNT (ticket 8cbe57b) -- "Update from email (39)".
   *
   * A plain GET, no scan involved: it exists specifically for the moment
   * there is nothing in memory at all, which is the case Nicole named --
   * "if they do hit done or leave before sorting" and come back later or
   * reload. See countPendingEmailImportDecisions for what "pending" means
   * and why it cannot be read off a scan response.
   *
   * No `inFlight` guard: this reads, it never writes, so it cannot race a
   * scan step's read-modify-write over the scan row the way starting or
   * resuming one can.
   */
  app.get("/email-import/pending-count", { preHandler: requireSession }, async (request, reply) => {
    const user = request.authUser as NonNullable<typeof request.authUser>;
    try {
      const pendingCount = await countPendingEmailImportDecisions(user.id);
      return reply.code(200).send({ pendingCount } satisfies EmailImportPendingCountBody);
    } catch (err) {
      return failure(request, reply, err);
    }
  });
}

/** GET /email-import/pending-count's body. Declared locally rather than
 * imported from packages/shared, matching this file's existing posture
 * (scan.ts/routes.ts keep their own local types as the source of truth; see
 * the EmailImportScanResponse mirror's own comment in packages/shared). */
interface EmailImportPendingCountBody {
  pendingCount: number;
}

/**
 * Both dismiss routes' body (ticket c62e5f7): the row's resulting STATE, not a
 * report of what changed.
 *
 * `{ dismissed: true }` from the POST and `{ dismissed: false }` from the
 * DELETE, in BOTH the "it changed" and the "it was already like that" cases --
 * which is what makes the pair idempotent from the client's side as well as
 * the database's. Deliberately NOT a timestamp: the client renders "Skipped."
 * and nothing about when.
 */
interface EmailImportDismissBody {
  dismissed: boolean;
}

/** The named scan, or -- when no id was given -- this user's most recent
 * one. See the module comment on why "most recent" is the right default. */
async function loadScan(userId: string, scanId: string | null): Promise<EmailImportScan | null> {
  return scanId === null
    ? await getLatestEmailImportScan(userId)
    : await getEmailImportScan(userId, scanId);
}
