import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import {
  type ApplicationStatus,
  type DataSourceId,
  isApplicationStatus,
} from "@friendly-job-finder/shared";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { registerAiSpendRoutes } from "./admin/ai-spend-routes.js";
import { registerApplicationPreferencesRoutes } from "./application-preferences/routes.js";
import { registerApplicationRoutes } from "./applications/routes.js";
import { registerApplyBotRoutes } from "./applybot/routes.js";
import { registerAuthRoutes } from "./auth/routes.js";
import { getPool } from "./db/client.js";
import { DEFAULT_MIGRATIONS_DIR, probeMigrationDrift } from "./db/migrationDrift.js";
import {
  type EmailApplicationClassifier,
  disabledEmailApplicationClassifier,
} from "./email/classifier.js";
import { registerEmailImportRoutes } from "./email/import/routes.js";
import { processGitCommit, processStartedAt } from "./health/build-info.js";
import { type DatabaseHealth, probeHealthDatabase } from "./health/db-check.js";
import type { AnthropicMessagesClient } from "./integrations/anthropic/client.js";
import { readGoogleOAuthConfig } from "./integrations/google/config.js";
import {
  type GmailClient,
  createGmailClient,
  googleAccessTokenAuthorizer,
} from "./integrations/google/gmail/client.js";
import { redactSensitiveQuery } from "./logging/redact.js";
import { registerPreferencesRoutes } from "./preferences/routes.js";
import {
  type ResumeAnalyzer,
  createResumeAnalysisScheduler,
  disabledResumeAnalyzer,
} from "./resumes/analysis.js";
import { RESUME_UPLOAD_MULTIPART_LIMITS } from "./resumes/config.js";
import { registerResumeRoutes } from "./resumes/routes.js";
import { registerTailoredResumeRoutes } from "./resumes/tailored-routes.js";
import { type TailoringSuggester, disabledTailoringSuggester } from "./resumes/tailoring.js";
import { registerSearchRoutes } from "./search/routes.js";
import { createSearchScheduler } from "./search/scheduler.js";
import type { JobSource } from "./sources/types.js";

export interface HealthResponse {
  /**
   * "degraded" (with an HTTP 503) when the database probe fails (ticket
   * 1cf0a21) -- "ok" is no longer unconditional. Deliberately NOT affected
   * by migration drift (src/db/migrationDrift.ts, ticket fc8f5b6): a
   * database that is reachable but behind on migrations is a different
   * condition and must not report degraded here.
   */
  status: "ok" | "degraded";
  // Proves cross-package resolution: apps/api imports both a type AND a
  // runtime value (isApplicationStatus) from packages/shared, even though no
  // application data exists yet at this stage of the scaffold.
  sampleStatus: ApplicationStatus;
  /** ISO timestamp of when this process booted (ticket ccb30a5). */
  startedAt: string;
  /** Short git HEAD SHA at boot, or "unknown" if git could not be read. */
  gitCommit: string;
  /** Result of the bounded `SELECT 1` reachability probe (ticket 1cf0a21). */
  database: DatabaseHealth;
  /**
   * Migration drift (ticket 9e93d4b): names of migration files on disk
   * with no applied row, or `null` whenever the check itself could not
   * complete -- several distinct causes can produce `null`; see
   * probeMigrationDrift's own doc comment (src/db/migrationDrift.ts) for
   * the full, current list rather than enumerating them here. `null`
   * must NEVER be read as "current". Deliberately NOT folded into
   * `status`/503 above: see this field's own probe
   * (src/db/migrationDrift.ts's probeMigrationDrift) and the
   * `DatabaseHealth` import's header comment for why reachability and
   * drift are different conditions and conflating them would make a
   * normal mid-deploy moment look like an outage.
   */
  migrationDrift: string[] | null;
}

export interface BuildAppOptions {
  /** Defaults to true so boot and request logs are never silent in normal operation. */
  logger?: boolean;
  /**
   * Where log lines go. Defaults to pino's own destination (stdout).
   *
   * This is here so the test suite can assert on what is actually written
   * -- specifically that no raw OAuth credential (an authorization code, an
   * access token, a refresh token) ever appears in a log line (see
   * src/logging/redact.ts). That property is not checkable from outside the
   * process, and it is worth a seam this small.
   */
  logDestination?: { write(msg: string): void };
  /**
   * What analyzes an uploaded resume for title suggestions (ticket
   * c025609, src/resumes/analysis.ts). Defaults to a disabled analyzer
   * that never makes a call -- so every test that builds an app without
   * thinking about this gets "feature off", never a live Anthropic
   * request. src/server.ts is the one place that passes the real,
   * ANTHROPIC_API_KEY-backed analyzer.
   */
  resumeAnalyzer?: ResumeAnalyzer;
  /**
   * Job-source adapters live search runs against, keyed by data source id
   * (ticket 395fabc; passed straight through to
   * src/search/run.ts's runJobSearch as JobSearchDeps.sources). Defaults
   * to `{}` -- no adapters configured -- so every test that builds an app
   * without thinking about this gets "every selected source reports 'no
   * adapter configured'" (see runJobSearch) rather than a real network
   * call, the same "off by default, explicit opt-in" contract
   * `resumeAnalyzer` above uses. src/server.ts is the one place that
   * passes the real registry, built from env by
   * src/search/sources.ts's createConfiguredSources().
   */
  searchSources?: Partial<Record<DataSourceId, JobSource>>;
  /**
   * What a search run's match-scoring step calls through to (ticket
   * ef3d963, epic 9e55f38's scope-gap comment): passed straight through to
   * src/search/scheduler.ts's SearchSchedulerDeps.anthropicClient, which
   * builds the real, per-user, concurrency-capped ScoreJobFn from it at
   * the moment each search run starts (see that file's buildScoreJob).
   * Defaults to `null` -- scoring off -- so every test that builds an app
   * without thinking about this gets "no scoring happens", the same
   * "feature present but nothing configured yet" contract `resumeAnalyzer`
   * and `searchSources` above already use. src/server.ts is the one place
   * that passes the real, ANTHROPIC_API_KEY-backed client -- the SAME
   * instance `resumeAnalyzer` above is built from, not a second one.
   */
  anthropicClient?: AnthropicMessagesClient | null;
  /**
   * How long a client gets to finish SENDING a request, in milliseconds.
   * Defaults to REQUEST_TIMEOUT_MS, which is the only value production
   * ever uses.
   *
   * This exists as a seam for the same reason `logDestination` above
   * does: the property it configures is not observable from outside the
   * process on any realistic timescale. REQUEST_TIMEOUT_MS is five
   * minutes, so a test that waits for the real timeout to fire would take
   * five minutes; test/upload-limits.test.ts builds an app with a short
   * one instead and drives a real socket against it, and separately
   * asserts that the DEFAULT is REQUEST_TIMEOUT_MS and is actually in
   * force on the server. Nothing but a test should pass this.
   */
  requestTimeoutMs?: number;
  /**
   * What POST /applications/:id/tailored-resume/suggestions calls to turn a
   * job posting plus a resume into approvable changes (ticket e974eb6,
   * src/resumes/tailoring.ts). Defaults to `disabledTailoringSuggester` --
   * so every test that builds an app without thinking about this gets
   * "tailoring is off", never a live Anthropic request, the same "off by
   * default, explicit opt-in" contract `resumeAnalyzer` and
   * `anthropicClient` above already use.
   *
   * src/server.ts is the one place that passes the real one, built by
   * buildTailoringAiDependencies (src/integrations/anthropic/wiring.ts) so
   * the call is labelled `resume_tailoring` and records its own spend.
   */
  tailoringSuggester?: TailoringSuggester;
  /**
   * What POST /applications/:id/tailored-resume/score-projection scores
   * BOTH of its documents through -- the projected
   * (all-suggestions-applied) one and the user's unmodified resume, two
   * calls on the one client since ticket ff3402d -- using the existing
   * match scorer over in-memory .docx bytes (ticket 218d9d9).
   * Defaults to `null`, which means "projection off": the route answers
   * `scoring_disabled` with no numbers and no calls, the same off-by-default
   * contract as `anthropicClient` and `tailoringSuggester` above, so a
   * test that builds an app without thinking about this can never make a
   * live request.
   *
   * src/server.ts is the one place that passes a real one, built by
   * buildTailoringAiDependencies (src/integrations/anthropic/wiring.ts) so
   * the call is labelled `tailoring_score_projection` and its spend is
   * told apart from `anthropicClient`'s identical-but-differently-labelled
   * `match_scoring`.
   */
  tailoringScoreClient?: AnthropicMessagesClient | null;
  /**
   * What the email-import scan classifies each candidate email with (ticket
   * d558d48, epic c7015f7; src/email/classifier.ts). Defaults to
   * `disabledEmailApplicationClassifier` -- so a test that builds an app
   * without thinking about this gets "the classifier is off", every email
   * reports `skipped: "disabled"`, and no live Anthropic request is
   * possible. Same off-by-default contract as `resumeAnalyzer`,
   * `anthropicClient` and `tailoringSuggester` above.
   *
   * src/server.ts is the one place that passes the real one, built by
   * buildEmailImportAiDependencies (src/integrations/anthropic/wiring.ts) so
   * the call is labelled `email_application_classification` and records its
   * own spend.
   */
  emailClassifier?: EmailApplicationClassifier;
  /**
   * How the email import gets a Gmail client for one user (ticket d558d48).
   *
   * Defaults to the real one: this user's stored Google grant, through
   * d50845b's client and fe288d1's token refresh. UNLIKE every other option
   * here, the default is NOT a disabled stub -- it cannot reach Gmail
   * without a grant either way, because `readGoogleOAuthConfig()` throws
   * GoogleOAuthNotConfiguredError when the server has no OAuth client and
   * the route answers 503, and a user with no stored grant gets
   * GoogleReauthRequiredError and a 409. Read lazily, inside the factory,
   * so building an app still touches no environment.
   *
   * A test passes its own to drive a fake mailbox; nothing in the suite
   * reaches real Gmail, because no test has both a Google OAuth client
   * configured and a stored grant with a live token.
   */
  gmailClientForUser?: (userId: string) => GmailClient;
  /**
   * How many messages ONE email-import scan request reads and classifies
   * before answering with what is left. Defaults to
   * MESSAGE_BUDGET_PER_REQUEST, which is the only value production ever
   * uses.
   *
   * This exists as a seam for the same reason `requestTimeoutMs` above
   * does: the property it configures is not observable from outside the
   * process on any realistic timescale. The default budget is 25, so a test
   * that wanted to see a scan stop mid-walk at the real number would need a
   * 26-message fixture and 26 scripted classifications to assert a bound
   * that has nothing to do with the number. Nothing but a test should pass
   * this.
   */
  emailImportMessageBudget?: number;
}

const DEFAULT_SAMPLE_STATUS: ApplicationStatus = "applied";

/**
 * How long a client gets to finish sending a whole request: 5 minutes
 * (ticket cac43a7).
 *
 * THE DEFECT THIS FIXES. Fastify's own default is `requestTimeout: 0`,
 * i.e. no limit, and this app never set one. A client that sent headers
 * plus a partial body therefore held the connection AND a paused busboy
 * stream open FOREVER -- confirmed against the real route, still open
 * with no response after 6 seconds and with nothing that would ever end
 * it. That costs nothing to do and needs no account, because POST
 * /onboarding/resume is unauthenticated.
 *
 * SERVER-WIDE, AND DELIBERATELY SO. `requestTimeout` is a Node
 * http.Server property, not a Fastify route option, so there is no
 * route-scoped version of it to choose instead. It is acceptable
 * unscoped because IT BOUNDS ONLY THE RECEIVE PHASE: a request whose body
 * has fully arrived is never cancelled by it, however long its handler
 * then takes. Measured, not assumed -- a handler sleeping 2s under a
 * 500ms requestTimeout still answered 200.
 *
 * **CORRECTED 2027-01-01 (ticket f2c6c46): the sentence that stood here --
 * "Nothing in this app streams a response or hijacks a socket" -- is no
 * longer true.** GET /applybot/held-session/stream does both: it calls
 * `reply.hijack()` and pipes a `text/event-stream` of screencast frames from
 * the ApplyBot worker for as long as the user is watching a held page. The
 * CONCLUSION is unchanged and was re-measured rather than assumed -- see
 * test/applybot-held-session-stream.test.ts, which runs that route under a
 * deliberately tiny `requestTimeoutMs` and asserts frames keep arriving well
 * past it, because the request itself (a GET with no body) is complete the
 * moment its headers land. The only route that could run long the OLD way
 * (POST /search/run) still answers 202 immediately and works in the
 * background.
 *
 * WHY 5 MINUTES. It is Node's own documented default for this property
 * (Fastify overrides it to 0), so this is un-breaking a default rather
 * than inventing a number, and MAX_RESUME_SIZE_BYTES (10 MB) over 300
 * seconds only asks a genuine uploader for 273 kbit/s -- below any
 * connection a friend is likely to be on, and the pre-auth upload is the
 * largest body this app accepts. The point is to convert "held forever"
 * into "held at most this long"; a tighter number would start refusing
 * real slow uploads long before it meaningfully changed what an abuser
 * can do, which is bounded by connection COUNT rather than duration, and
 * is rate limiting's job (out of this ticket's scope, by its own
 * statement).
 *
 * THE TRAP THAT MAKES THE TWO DERIVED VALUES BELOW NECESSARY, measured
 * against Node 22.23: `requestTimeout` is silently raised to
 * `headersTimeout` when headersTimeout is the larger of the two. With
 * Fastify's default headersTimeout of 60s, any requestTimeout under 60s
 * is simply NOT the timeout you set. 5 minutes is comfortably above it,
 * so production is unaffected and both derived values below are the
 * Node defaults they already were -- but a future attempt to tighten
 * this would otherwise look like it worked and not have.
 */
export const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

/** Node's own defaults for the two properties REQUEST_TIMEOUT_MS interacts with. */
const DEFAULT_HEADERS_TIMEOUT_MS = 60 * 1000;
const DEFAULT_CONNECTIONS_CHECKING_INTERVAL_MS = 30 * 1000;

/**
 * The production Gmail client for one user: their stored grant, through
 * d50845b's client.
 *
 * `readGoogleOAuthConfig()` is called HERE, per request, rather than at boot
 * -- a server with no Google credentials still starts and serves every other
 * route (see that function's own error text), and this is where its absence
 * turns into a 503 on the one feature that needs it.
 */
function defaultGmailClientForUser(userId: string): GmailClient {
  return createGmailClient({
    authorizer: googleAccessTokenAuthorizer({ userId, config: readGoogleOAuthConfig() }),
  });
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const app = Fastify({
    // See REQUEST_TIMEOUT_MS above for the whole reasoning, including why
    // the two `http` values are derived rather than chosen: both are
    // Math.min against Node's own default, so at the production timeout
    // they ARE Node's defaults (60s and 30s) and this changes exactly one
    // property -- while any shorter timeout (a test's) stays truthful
    // instead of being silently raised to headersTimeout, and is noticed
    // within its own duration rather than on the next 30-second sweep.
    requestTimeout: requestTimeoutMs,
    http: {
      headersTimeout: Math.min(DEFAULT_HEADERS_TIMEOUT_MS, requestTimeoutMs),
      connectionsCheckingInterval: Math.min(
        DEFAULT_CONNECTIONS_CHECKING_INTERVAL_MS,
        requestTimeoutMs,
      ),
    },
    logger:
      (options.logger ?? true) === false
        ? false
        : {
            // Mirrors Fastify's own default req serializer, except that the
            // URL is passed through redactSensitiveQuery first. Set here,
            // at the instance, rather than per route: GET
            // /auth/google/callback carries a live, redeemable
            // authorization code in its query string, and
            // request/response/error logging would otherwise print it
            // verbatim. Doing it once here also means a future route that
            // takes a credential in a URL is covered without anyone having
            // to remember.
            serializers: {
              req(rawRequest) {
                // At runtime Fastify hands the serializer its own request
                // object (hence host/ip), while the type says
                // IncomingMessage; narrowed structurally rather than with
                // `any`.
                const request = rawRequest as unknown as {
                  method?: string;
                  url?: string;
                  host?: string;
                  ip?: string;
                  socket?: { remotePort?: number };
                };
                return {
                  method: request.method,
                  url: redactSensitiveQuery(request.url ?? ""),
                  host: request.host,
                  remoteAddress: request.ip,
                  remotePort: request.socket?.remotePort,
                };
              },
            },
            ...(options.logDestination === undefined ? {} : { stream: options.logDestination }),
          },
  });

  // Rejects malformed UTF-8 BYTES on the wire -- an actual invalid byte
  // sequence in the request body, not a JSON `\u`-escaped lone surrogate
  // inside otherwise-valid-UTF-8 text (that case is well-formed at the byte
  // level and is instead caught at the route layer -- see checkText in
  // src/application-preferences/routes.ts and parseStringList in
  // src/preferences/routes.ts) -- with a clean 400, instead of silently
  // replacing each bad byte with U+FFFD and handing every route a
  // corrupted-but-well-formed-looking string.
  //
  // Found during ticket d76418e's audit (follow-up to 048f161): Fastify's
  // default `application/json` content-type parser decodes the raw body
  // with plain `buffer.toString()`, which is Node's non-fatal UTF-8 decode
  // -- it substitutes U+FFFD for each bad byte and never throws, so by the
  // time JSON.parse (and then any route's own validation, including
  // isWellFormed() checks) sees the string, the damage already happened
  // and looks like valid input. No route-layer check can catch this,
  // because isWellFormed() is true for a string that already contains
  // U+FFFD -- U+FFFD is itself a well-formed code point.
  //
  // Fixed app-wide, once, here, rather than left as a v1-accepted
  // limitation. Node's TextDecoder supports a `fatal` option that throws
  // instead of substituting, and this is the one chokepoint every JSON
  // route's body passes through, so fixing it here covers all of them
  // instead of duplicating a check in each route file. Registered on the
  // root instance, before any route is declared, so it replaces Fastify's
  // default parser everywhere (`application/json` content-type parsers are
  // per-content-type, not per-route, in Fastify).
  //
  // This parser does ONE thing of its own: decode the raw bytes with a
  // fatal TextDecoder and answer 400 `invalid_utf8_body` if they are not
  // valid UTF-8. Everything after that is delegated to Fastify's OWN
  // default JSON parser, obtained via app.getDefaultJsonParser(), with
  // the decoded text. That delegation is load-bearing, not a convenience:
  // Fastify's default parser uses secure-json-parse, which rejects bodies
  // containing `__proto__` or `constructor.prototype` keys (prototype-
  // poisoning protection), and also supplies Fastify's real
  // FST_ERR_CTP_EMPTY_JSON_BODY / FST_ERR_CTP_INVALID_JSON_BODY errors. An
  // earlier revision of this parser called plain JSON.parse() here instead,
  // which silently dropped that protection for every JSON route in the
  // app -- do not reintroduce that (test/json-body-parser.test.ts covers
  // it). The poisoning actions are read back from the instance's own
  // config so a future `onProtoPoisoning`/`onConstructorPoisoning` option
  // passed to Fastify() above still takes effect; both default to "error".
  const defaultJsonParser = app.getDefaultJsonParser(
    app.initialConfig.onProtoPoisoning ?? "error",
    app.initialConfig.onConstructorPoisoning ?? "error",
  );
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (request: FastifyRequest, body: Buffer, done) => {
      let text: string;
      try {
        // `fatal: true` is the difference from Fastify's own default
        // decode (plain buffer.toString()): it throws on a malformed byte
        // sequence instead of silently substituting U+FFFD for it.
        // `ignoreBOM: true` keeps a leading byte order mark in the text
        // rather than letting TextDecoder strip it. Fastify's default
        // decode (buffer.toString()) keeps it, and secure-json-parse strips
        // exactly one BOM itself, so keeping it here preserves that exact
        // behavior: a single BOM still parses, while a double BOM or a
        // BOM-only body reaches the default parser unchanged and gets its
        // FST_ERR_CTP_INVALID_JSON_BODY, as it does on main.
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
      } catch {
        done(
          Object.assign(new Error("Body contains a malformed UTF-8 byte sequence."), {
            statusCode: 400,
            code: "invalid_utf8_body",
          }),
          undefined,
        );
        return;
      }
      // Empty-body, JSON syntax, and prototype-poisoning handling all
      // happen in Fastify's own parser -- see the comment above.
      defaultJsonParser(request, text, done);
    },
  );

  // Session cookie reading/writing for the auth routes below, and for the
  // two short-lived cookies that carry a sign-in attempt's `state` nonce
  // and PKCE verifier across the trip to Google (src/auth/config.ts). No
  // `secret` is configured: every cookie this app sets holds an opaque
  // random value that is checked against something server-side -- a
  // session row, or the `state` parameter Google echoes back -- so a
  // signature would add key management without adding anything a forged
  // value could get past. See src/auth/session.ts.
  app.register(fastifyCookie);

  // Backs both resume upload routes (src/resumes/routes.ts) -- without it,
  // a multipart/form-data POST has no registered content-type parser at
  // all and Fastify answers a plain 415 before any route code runs.
  //
  // EVERY LIMIT IS CHOSEN, and the reasoning for each number lives with
  // it in src/resumes/config.ts's RESUME_UPLOAD_MULTIPART_LIMITS (ticket
  // cac43a7). Before that, only `fileSize` and `files` were set here and
  // `fields`/`parts`/`fieldSize` were library defaults nobody had
  // decided on, which left an unauthenticated caller able to make this
  // process read ~1 GB per request.
  //
  // CORRECTED, same ticket: this comment used to say `fileSize` matches
  // MAX_RESUME_SIZE_BYTES "so a too-large upload fails the same way
  // whichever limit trips first (this plugin's own, or the route's
  // bodyLimit)". There is no "whichever trips first" -- the routes'
  // bodyLimit never applies to a multipart body at all. See
  // MAX_RESUME_SIZE_BYTES' own comment.
  //
  // Wrapped with fastify-plugin internally (not something this app did),
  // so -- unlike @fastify/rate-limit's onRoute hook, see the
  // avvio-ordering note on registerAuthRoutes below -- its hooks apply
  // regardless of where in the boot sequence this call sits relative to
  // route registration.
  app.register(fastifyMultipart, { limits: RESUME_UPLOAD_MULTIPART_LIMITS });

  // @fastify/formbody and @fastify/rate-limit were both registered here for
  // magic-link sign-in and were removed with it (ticket 3036c3d):
  // formbody existed for the no-JavaScript confirmation form that POSTed a
  // token, and the rate limiter for the one route that cost real email
  // quota per request. Google sign-in has neither -- the browser arrives on
  // a GET with a query string, and src/auth/routes.ts documents why neither
  // OAuth route needs a limiter. Anything that adds an HTML form post or a
  // rate-limited route has to re-register the corresponding plugin, and
  // must read the avvio-ordering note at the registerAuthRoutes call site
  // below before doing so.

  app.get("/health", async (_request, reply): Promise<HealthResponse> => {
    // Runs isApplicationStatus (a real function from packages/shared, not
    // just an erased type) against an overridable candidate, falling back
    // to the default when it's missing or invalid.
    const candidate = process.env.SAMPLE_STATUS ?? DEFAULT_SAMPLE_STATUS;
    const sampleStatus = isApplicationStatus(candidate) ? candidate : DEFAULT_SAMPLE_STATUS;

    // Ticket 1cf0a21: a bounded SELECT 1, not just the liveness fields
    // below. Previously this route never called getPool() at all, so it
    // answered 200 even with POSTGRES_* entirely unset -- Railway would
    // call a database-less deploy healthy while every real request 500s.
    // probeHealthDatabase() never throws and never hangs past its own
    // timeout (src/health/db-check.ts), so this can't turn a liveness
    // check into a second way for the process to look unhealthy when it
    // is really the probe itself that's stuck.
    const database: DatabaseHealth = await probeHealthDatabase(getPool);
    if (database !== "ok") {
      // 503, not 500: the PROCESS is fine and answering -- it is the
      // dependency that failed. A host's probe and a human's glance should
      // both see "not ready", not "broken route".
      reply.code(503);
    }

    // Ticket 9e93d4b: only attempt the drift probe when the database is
    // already known reachable. Skipping it otherwise isn't just an
    // optimization -- probeMigrationDrift would independently resolve
    // getPool() and attempt its own query against the same unreachable
    // target and, correctly, report `null` ("could not determine") either
    // way, so this short-circuit changes no OUTCOME, only avoids a second
    // doomed connection attempt stacked on the one probeHealthDatabase just
    // made.
    const migrationDrift =
      database === "ok" ? await probeMigrationDrift(getPool, DEFAULT_MIGRATIONS_DIR) : null;

    return {
      status: database === "ok" ? "ok" : "degraded",
      sampleStatus,
      startedAt: processStartedAt,
      gitCommit: processGitCommit,
      database,
      migrationDrift,
    };
  });

  // Wrapped in its own register() rather than called directly on `app`.
  // Nothing requires it today -- the plugin that did (@fastify/rate-limit)
  // is gone -- but the wrapper is what makes adding one safe later, so it
  // stays, with the reasoning intact: Fastify (via avvio) boots sibling
  // registrations in the order they were declared, and a plugin's `onRoute`
  // hook only applies to routes defined AFTER that plugin has finished
  // booting. Plugin registration is deferred, not synchronous, so routes
  // defined directly on `app` right after an unawaited app.register(...)
  // can race ahead of the plugin and have their per-route config (e.g.
  // `config.rateLimit`) silently ignored -- a bug with no error message.
  // Registering routes inside their own register() is what sequences
  // "plugins above boot" before "these routes get defined".
  // Resume analysis (ticket c025609) is started from the OAuth callback,
  // when a resume is linked to a signed-in user, and from POST /resumes,
  // when a signed-in user uploads another one (ticket fcd575c) -- never
  // from the anonymous pre-auth upload route. Created on the root
  // instance so its onClose hook (which drains in-flight analyses) runs
  // on app.close().
  const resumeAnalysis = createResumeAnalysisScheduler(
    app,
    options.resumeAnalyzer ?? disabledResumeAnalyzer,
  );
  app.register(async (instance) => {
    registerAuthRoutes(instance, { resumeAnalysis });
  });
  // Called directly on `app`, NOT wrapped in its own register() the way
  // registerAuthRoutes is above -- fine today because no plugin with an
  // onRoute hook is registered. Before adding one (a rate limiter, say)
  // and giving any applications route per-route config for it, wrap this
  // call in its own app.register(async (instance) => {...}) too: see the
  // trap documented on registerAuthRoutes's wrapper above.
  // Live search (ticket 395fabc, epic c8d2314). Created on the root
  // instance, same reasoning as resumeAnalysis above: its onClose hook
  // (draining any in-flight search) must run on app.close().
  //
  // CONSTRUCTED HERE, ABOVE registerApplicationRoutes, RATHER THAN BESIDE
  // registerSearchRoutes BELOW -- moved up by ticket 8c8a3f8, which gave
  // the applications routes a dependency on it (PUT
  // /applications/:id/job-description scores the row it just saved, via
  // scoreApplicationOnSave). Only the CONSTRUCTION moved; registerSearchRoutes
  // is still called in its original position, so no route's registration
  // order changed. It stays BELOW createResumeAnalysisScheduler, which is
  // load-bearing and not alphabetical: Fastify runs onClose hooks in
  // REVERSE registration order, and src/shutdown.ts's SIGKILL BUDGET
  // comment documents the resulting sequence (search-run drain, then
  // scoring drain, then resume-analysis drain) and budgets 8s to each.
  const searchScheduler = createSearchScheduler(app, {
    sources: options.searchSources ?? {},
    anthropicClient: options.anthropicClient ?? null,
  });
  registerApplicationRoutes(app, {
    // Ticket 8c8a3f8: the saved description's own scoring. The SAME
    // scheduler instance registerSearchRoutes gets below, not a second one
    // -- the process-wide concurrency limiter, the shared per-pair claim
    // set and the shutdown drain all live in that closure, and a second
    // instance would quietly double the first two (see
    // createScoringConcurrencyLimiter's and createScoringClaims's own doc
    // comments).
    scoreApplicationOnSave: (userId, applicationId) =>
      searchScheduler.scoreApplicationOnSave(userId, applicationId),
  });
  // Same reasoning, same lack of per-route plugin config today.
  registerPreferencesRoutes(app, { resumeAnalysis });
  // Same reasoning, same lack of per-route plugin config today.
  registerApplicationPreferencesRoutes(app);
  // Same reasoning, same lack of per-route plugin config today. ApplyBot's
  // pause-and-resume surface (ticket b1f1a40, child #6) -- no dependency
  // to pass through, unlike most of the routes around it: everything it
  // needs (jobs.ts, submission/store.ts) is already module-level.
  registerApplyBotRoutes(app);
  // Same reasoning again. registerApplicationRoutes above already uses
  // requireResume (src/resumes/routes.ts) even though it's registered
  // AFTER this call -- that's fine, since requireResume is a plain
  // imported function, not something this registration has to run first
  // to make available.
  // `resumeAnalysis` goes to a THIRD registration as of ticket fcd575c:
  // POST /resumes (the authenticated upload, ticket 0c56e1f) schedules
  // analysis for the resume it creates, the same way the OAuth callback
  // does for the one it links. The SAME instance, not a second one -- the
  // in-flight map that backs GET /preferences/suggested-titles' `pending`
  // flag and app.close()'s drain has to cover resumes from both paths.
  registerResumeRoutes(app, { resumeAnalysis });
  // Same lack of per-route plugin config today as every registration
  // above. `searchScheduler` itself is constructed further up, next to
  // registerApplicationRoutes -- see the comment there for why.
  registerSearchRoutes(app, { searchScheduler });
  // Tailored resumes (ticket e974eb6, epic 491aaa0). Same reasoning as
  // every registration above about per-route plugin config; these routes
  // live under /applications/:id/ but are the resume feature's, which is
  // why they are their own module rather than more of applications/routes.ts.
  registerTailoredResumeRoutes(app, {
    tailoringSuggester: options.tailoringSuggester ?? disabledTailoringSuggester,
    scoreProjectionClient: options.tailoringScoreClient ?? null,
  });
  // Email import (ticket d558d48, epic c7015f7): the four endpoints the
  // import UI calls, wiring the Gmail read client, the classifier, the token
  // refresh and ed55128's dedup together. Same reasoning as every
  // registration above about per-route plugin config.
  registerEmailImportRoutes(app, {
    deps: {
      classifier: options.emailClassifier ?? disabledEmailApplicationClassifier,
      gmailClientForUser:
        options.gmailClientForUser ?? ((userId: string) => defaultGmailClientForUser(userId)),
      ...(options.emailImportMessageBudget === undefined
        ? {}
        : { messageBudget: options.emailImportMessageBudget }),
    },
  });
  // Operator-only AI spend reporting (ticket 18aefc8, epic cc203ca). Always
  // registered -- same lazy-configuration contract as Google sign-in above:
  // OPERATOR_EMAIL is read at REQUEST time (operator.ts), not here, so
  // leaving it unset never affects build, lint or the rest of the test
  // suite. See ai-spend-routes.ts's header for why this is not on
  // apps/web and not linked from anywhere a normal user reaches.
  registerAiSpendRoutes(app);

  return app;
}
