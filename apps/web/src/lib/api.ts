import type { ListApplicationsResponse } from "@friendly-job-finder/shared";

// apps/api is a separate origin in dev (see docker-compose.yml / vite.config.ts
// -- 3000 vs 5173), and apps/api has no CORS plugin, so an absolute
// cross-origin fetch from here would be silently blocked by the browser
// (the server responds 200, but with no Access-Control-Allow-Origin header,
// so the browser never hands the response to JS -- fetch just rejects).
// "/api" is relative, so it stays same-origin against whatever page served
// this JS: in dev, vite.config.ts proxies "/api" -> http://localhost:3000;
// in production, the deploy is expected to front both apps behind one
// reverse proxy (or terminate at a gateway that sets real CORS) under the
// same "/api" convention -- VITE_API_BASE_URL exists only to override that
// for an environment that isn't shaped that way yet.
//
// NOTE: this is still only unit-tested with fetch mocked at this exact
// boundary -- see SplashPage.test.tsx. A real end-to-end check (actual Vite
// dev server + actual apps/api + a real browser or fetch client hitting
// the proxy) is not covered by the test suite; worth a follow-up
// integration-test ticket once there's infra for standing up both dev
// servers in CI.
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "/api";

export interface UploadResumeResult {
  ok: boolean;
  status: number;
}

export type ListApplicationsResult =
  | { ok: true; data: ListApplicationsResponse }
  | { ok: false; status: number };

/**
 * Fetches the signed-in user's applications from GET /applications.
 *
 * Deliberately returns the raw status on failure rather than throwing: the
 * one failure DashboardPage actually has to distinguish is 401
 * ("not signed in" -- redirect) from anything else ("something broke" --
 * show an error), and a discriminated result makes both callable without
 * try/catch at the call site.
 *
 * Cookies ride along for free: this is a same-origin request (through the
 * "/api" proxy, same as uploadResume above), and fetch's default credentials
 * mode already sends same-origin cookies -- no explicit `credentials`
 * option needed.
 */
export async function listApplications(): Promise<ListApplicationsResult> {
  const response = await fetch(`${API_BASE_URL}/applications`);

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  const data = (await response.json()) as ListApplicationsResponse;
  return { ok: true, data };
}

/**
 * Sends the resume file to the stub onboarding endpoint. The endpoint does
 * not parse or persist the file yet (future ticket) -- this call only
 * confirms the upload round-tripped.
 */
export async function uploadResume(file: File): Promise<UploadResumeResult> {
  const formData = new FormData();
  formData.append("resume", file);

  const response = await fetch(`${API_BASE_URL}/onboarding/resume`, {
    method: "POST",
    body: formData,
  });

  return { ok: response.ok, status: response.status };
}
