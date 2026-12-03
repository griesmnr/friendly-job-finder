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
 * This function never rejects. Two distinct things can go wrong besides an
 * HTTP error status, and both are caught here rather than left to crash the
 * caller:
 *
 *  1. fetch() itself can reject -- offline, DNS failure, a CORS block --
 *     with no Response and so no status to report.
 *  2. response.json() can reject even on a 200: an empty body, or a
 *     misconfigured reverse proxy / gateway returning an HTML error page
 *     with a 200 status (not hypothetical -- this is exactly the shape of
 *     failure a misrouted proxy produces).
 *
 * Both are reported back as `{ ok: false, status: 0 }` -- 0 is not a real
 * HTTP status (browsers already use it for network-level failures, e.g.
 * TypeError: Failed to fetch), so it can never be confused with a real 401
 * and always falls into DashboardPage's generic "something went wrong"
 * branch rather than its sign-in redirect.
 *
 * Cookies ride along for free: this is a same-origin request (through the
 * "/api" proxy, same as uploadResume above), and fetch's default credentials
 * mode already sends same-origin cookies -- no explicit `credentials`
 * option needed.
 */
export async function listApplications(): Promise<ListApplicationsResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/applications`);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as ListApplicationsResponse;
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export interface SessionUser {
  id: string;
  email: string;
}

export type GetSessionResult =
  | { ok: true; data: { user: SessionUser } }
  | { ok: false; status: number };

/**
 * Fetches the signed-in user's own identity from GET /auth/session --
 * `{ user: { id, email } }` on success (see apps/api/src/auth/routes.ts).
 * Used by DashboardPage purely to derive a display name for the greeting;
 * it is NOT this app's auth gate (see the module comment on
 * DashboardPage.tsx for why GET /applications' own 401 already serves that
 * role, and why adding this call doesn't change that).
 *
 * Same never-rejects, discriminated-result contract as listApplications
 * above, for the same two reasons (fetch itself can reject; a 200 can still
 * carry a body that isn't valid JSON) -- see its comment for the detail.
 * Both map to `{ ok: false, status: 0 }`.
 */
export async function getSession(): Promise<GetSessionResult> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/auth/session`);
  } catch {
    return { ok: false, status: 0 };
  }

  if (!response.ok) {
    return { ok: false, status: response.status };
  }

  try {
    const data = (await response.json()) as { user: SessionUser };
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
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
