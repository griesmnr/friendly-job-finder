import fastifyCookie from "@fastify/cookie";
import { type ApplicationStatus, isApplicationStatus } from "@friendly-job-finder/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { registerApplicationRoutes } from "./applications/routes.js";
import { registerAuthRoutes } from "./auth/routes.js";
import { redactSensitiveQuery } from "./logging/redact.js";
import { registerPreferencesRoutes } from "./preferences/routes.js";

export interface HealthResponse {
  status: "ok";
  // Proves cross-package resolution: apps/api imports both a type AND a
  // runtime value (isApplicationStatus) from packages/shared, even though no
  // application data exists yet at this stage of the scaffold.
  sampleStatus: ApplicationStatus;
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
}

export interface OnboardingResumeResponse {
  status: "received";
}

const DEFAULT_SAMPLE_STATUS: ApplicationStatus = "applied";

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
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

  // Session cookie reading/writing for the auth routes below, and for the
  // two short-lived cookies that carry a sign-in attempt's `state` nonce
  // and PKCE verifier across the trip to Google (src/auth/config.ts). No
  // `secret` is configured: every cookie this app sets holds an opaque
  // random value that is checked against something server-side -- a
  // session row, or the `state` parameter Google echoes back -- so a
  // signature would add key management without adding anything a forged
  // value could get past. See src/auth/session.ts.
  app.register(fastifyCookie);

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

  app.get("/health", async (): Promise<HealthResponse> => {
    // Runs isApplicationStatus (a real function from packages/shared, not
    // just an erased type) against an overridable candidate, falling back
    // to the default when it's missing or invalid.
    const candidate = process.env.SAMPLE_STATUS ?? DEFAULT_SAMPLE_STATUS;
    const sampleStatus = isApplicationStatus(candidate) ? candidate : DEFAULT_SAMPLE_STATUS;

    return { status: "ok", sampleStatus };
  });

  // The onboarding splash page (apps/web) posts the resume file here as
  // multipart/form-data. Fastify's built-in parsers only cover
  // application/json and text/plain, so without *some* parser registered,
  // multipart would 415 before the handler ever ran. Scoped narrowly to
  // "multipart/form-data" (not "*"): a wildcard parser would silently
  // swallow every other content type too, across every route this app
  // ever grows -- e.g. a JSON route (auth, applications CRUD) sent a bogus
  // content-type would get a raw Buffer body instead of the correct,
  // honest 415 Fastify gives out of the box. This parser is
  // a no-op beyond buffering, since this stub never reads the body.
  app.addContentTypeParser(
    "multipart/form-data",
    { parseAs: "buffer" },
    (_request, payload, done) => {
      done(null, payload);
    },
  );

  app.post<{ Body: Buffer }>(
    "/onboarding/resume",
    {
      // Fastify's default bodyLimit is 1MB, which rejects perfectly
      // ordinary resume PDFs/DOCXs with a plain 413 -- raised here to give
      // real files headroom. Kept as a per-route override (not a global
      // default) since this is the one upload route; other routes should
      // keep Fastify's normal limit unless they have the same reason not
      // to. Mirrored client-side in apps/web/src/pages/SplashPage.tsx so
      // users see a specific message before they even upload, not just a
      // bare 413.
      bodyLimit: 10 * 1024 * 1024,
    },
    async (): Promise<OnboardingResumeResponse> => {
      // TODO(future ticket): validate file type/size, persist the resume
      // (object storage) and kick off resume parsing/analysis. This stub
      // deliberately does neither -- it only exists so the onboarding
      // splash page has a real endpoint to upload to. No file contents
      // are read, stored, or inspected here.
      return { status: "received" };
    },
  );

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
  app.register(async (instance) => {
    registerAuthRoutes(instance);
  });
  // Called directly on `app`, NOT wrapped in its own register() the way
  // registerAuthRoutes is above -- fine today because no plugin with an
  // onRoute hook is registered. Before adding one (a rate limiter, say)
  // and giving any applications route per-route config for it, wrap this
  // call in its own app.register(async (instance) => {...}) too: see the
  // trap documented on registerAuthRoutes's wrapper above.
  registerApplicationRoutes(app);
  // Same reasoning, same lack of per-route plugin config today.
  registerPreferencesRoutes(app);

  return app;
}
