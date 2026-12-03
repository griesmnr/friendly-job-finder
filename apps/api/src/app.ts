import fastifyCookie from "@fastify/cookie";
import fastifyFormBody from "@fastify/formbody";
import fastifyRateLimit from "@fastify/rate-limit";
import { type ApplicationStatus, isApplicationStatus } from "@friendly-job-finder/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { registerApplicationRoutes } from "./applications/routes.js";
import { registerAuthRoutes } from "./auth/routes.js";
import type { EmailSender } from "./email/sender.js";
import { redactSensitiveQuery } from "./logging/redact.js";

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
   * -- specifically that a raw magic-link token never appears in a log line
   * (see src/logging/redact.ts). That property is not checkable from
   * outside the process, and it is worth a seam this small.
   */
  logDestination?: { write(msg: string): void };
  /** Test seam for the email provider -- see AuthRoutesOptions.emailSender. */
  emailSender?: EmailSender;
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
            // at the instance, rather than per route: GET /auth/verify
            // carries a live single-use credential in its query string, and
            // request/response/error logging would otherwise print it
            // verbatim. Doing it once here also means a future route that
            // takes a token in a URL is covered without anyone having to
            // remember.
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

  // Session cookie reading/writing for the auth routes below (and any
  // future route that needs request.cookies). No `secret` is configured:
  // the session cookie's value is an opaque 256-bit random token that is
  // looked up server-side, so a signature would add key management without
  // adding anything a forged value could get past -- see
  // src/auth/session.ts.
  app.register(fastifyCookie);

  // application/x-www-form-urlencoded bodies. Fastify parses only JSON and
  // text/plain out of the box, and the sign-in confirmation page
  // (GET /auth/verify) submits a plain HTML form -- no JavaScript, so no
  // way to choose a different content type. The official plugin rather
  // than a hand-rolled parser: urlencoded has enough corners (repeated
  // keys, "+" for space, percent-encoding) that bespoke parsing semantics
  // on a route that establishes sessions is not worth saving a dependency.
  app.register(fastifyFormBody);

  // Rate limiting. Registered with global: false so it does nothing unless
  // a route explicitly opts in via its `config.rateLimit` -- see
  // src/auth/routes.ts for the one route that currently does (POST
  // /auth/magic-link). Scoping it that way, rather than applying a blanket
  // limit to every route, keeps the blast radius equal to the ticket that
  // asked for it: this is a targeted fix for the magic-link endpoint's
  // cost/nuisance exposure, not a general API-wide policy.
  //
  // The store backing this (and every per-route limiter below) is an
  // in-memory Map living inside this Fastify instance's process. It is NOT
  // shared across processes -- if apps/api is ever scaled to more than one
  // instance (horizontally, or multiple Node workers behind a load
  // balancer), each instance enforces its own independent limit, so the
  // effective ceiling across the whole deployment multiplies by the
  // instance count instead of staying fixed. That is a known, accepted
  // limitation for v1 (single apps/api instance), not something this
  // ticket solves -- fixing it for real would mean a shared store (e.g.
  // Redis), which is explicitly out of scope here.
  app.register(fastifyRateLimit, { global: false });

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
  // ever grows -- e.g. a future JSON route (magic-link auth, applications
  // CRUD) sent a bogus content-type would get a raw Buffer body instead of
  // the correct, honest 415 Fastify gives out of the box. This parser is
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

  // Wrapped in its own register() rather than called directly on `app`, and
  // specifically registered AFTER the rate-limit plugin above: Fastify (via
  // avvio) boots sibling registrations in the order they were declared, and
  // a route's `config.rateLimit` is only honoured if @fastify/rate-limit's
  // `onRoute` hook is already installed at the moment that route is
  // defined. Calling registerAuthRoutes(app, ...) directly here -- i.e.
  // synchronously, not inside a register() of its own -- would define
  // /auth/magic-link before the rate-limit plugin above has actually
  // finished booting (plugin registration is deferred, not synchronous),
  // so its `config.rateLimit` would be silently ignored. Wrapping it like
  // this is what makes avvio sequence "rate-limit plugin boots" before
  // "auth routes get defined".
  app.register(async (instance) => {
    registerAuthRoutes(instance, { emailSender: options.emailSender });
  });
  // Called directly on `app`, NOT wrapped in its own register() the way
  // registerAuthRoutes is above -- fine today because no applications
  // route sets `config.rateLimit`. If one ever does, it will hit the exact
  // same silent-no-op trap documented on registerAuthRoutes's wrapper: a
  // route defined directly on `app` right after an unawaited
  // app.register(fastifyRateLimit, ...) can race ahead of that plugin's
  // onRoute hook and have its rate-limit config quietly ignored. Wrap this
  // call in its own app.register(async (instance) => {...}) too, the same
  // way, before adding rate limiting to anything registered here.
  registerApplicationRoutes(app);

  return app;
}
