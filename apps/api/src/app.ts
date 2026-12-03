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
  // application/json and text/plain, so without a catch-all parser any
  // other content type (multipart included) would 415 before the handler
  // even ran. This wildcard parser just buffers the raw bytes -- it is
  // intentionally a no-op beyond that, since this stub never reads the
  // body.
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, payload, done) => {
    done(null, payload);
  });

  app.post("/onboarding/resume", async (): Promise<OnboardingResumeResponse> => {
    // TODO(future ticket): validate file type/size, persist the resume
    // (object storage) and kick off resume parsing/analysis. This stub
    // deliberately does neither -- it only exists so the onboarding splash
    // page has a real endpoint to upload to. No file contents are read,
    // stored, or inspected here.
    return { status: "received" };
  });

  return app;
}
