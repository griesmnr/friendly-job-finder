import { type ApplicationStatus, isApplicationStatus } from "@friendly-job-finder/shared";
import Fastify, { type FastifyInstance } from "fastify";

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
}

export interface OnboardingResumeResponse {
  status: "received";
}

const DEFAULT_SAMPLE_STATUS: ApplicationStatus = "applied";

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? true });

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

  return app;
}
