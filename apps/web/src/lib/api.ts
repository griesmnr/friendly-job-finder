// apps/api is a separate dev server (see docker-compose.yml / vite.config.ts
// ports 3000 vs 5173). VITE_API_BASE_URL lets a deployed build point at a
// real origin; the localhost:3000 fallback matches apps/api's own default
// port (apps/api/src/server.ts) so local dev works with zero config.
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3000";

export interface UploadResumeResult {
  ok: boolean;
  status: number;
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
