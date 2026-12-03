import type { ApplicationStatus } from "@friendly-job-finder/shared";
import Fastify, { type FastifyInstance } from "fastify";

export interface HealthResponse {
  status: "ok";
  // Proves cross-package resolution: apps/api imports a real type from
  // packages/shared and uses it in a response shape, even though no
  // application data exists yet at this stage of the scaffold.
  sampleStatus: ApplicationStatus;
}

export function buildApp(): FastifyInstance {
  const app = Fastify({ logger: false });

  app.get("/health", async (): Promise<HealthResponse> => {
    return { status: "ok", sampleStatus: "applied" };
  });

  return app;
}
