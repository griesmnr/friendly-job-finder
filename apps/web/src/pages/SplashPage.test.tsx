import { createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SplashPage from "./SplashPage.tsx";

/**
 * Renders SplashPage and waits past its mount-time session check (ticket
 * b2c6b89) until the onboarding UI actually appears, returning the render
 * result. Every test in this file that wants the onboarding UI itself
 * (rather than testing the redirect decision the check can make) uses this
 * instead of a bare render(), because SplashPage now starts in a
 * "checking" state and only shows onboarding once getSession() resolves --
 * see SplashPage.tsx's module comment for why it can't default to showing
 * onboarding immediately and correct itself afterward.
 */
async function renderSplash() {
  const view = render(<SplashPage />);
  await waitFor(() => {
    expect(screen.getByTestId("resume-upload-dropzone")).toBeInTheDocument();
  });
  return view;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Stubs global fetch to answer per-URL overrides (matched by substring,
 * same style as this file's existing landing-page stubSession), falling
 * back to a bare empty-body 200 for anything else not named. Used by the
 * resume-name tests below, which need POST /onboarding/resume to answer a
 * specific derived/edited name without having to special-case every other
 * call (GET /auth/session included) just to get there.
 */
function stubFetchByUrl(overrides: Record<string, () => Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      for (const [match, factory] of Object.entries(overrides)) {
        if (url.includes(match)) {
          return Promise.resolve(factory());
        }
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    }),
  );
}

describe("SplashPage", () => {
  beforeEach(() => {
    // A 200 with a JSON body shaped like a successful upload response
    // ({ status: "received", name: ... }). GET /auth/session's own
    // getSession() call (fired on mount) parses this fine but finds no
    // `hasResume`/`user` of its own in it, so `hasResume` reads as
    // `false` and this still reports the "not signed in / no resume
    // linked" outcome -- the right default for every test below that
    // isn't specifically exercising the signed-in redirect decision tree.
    // Shaped as a successful upload response (rather than an empty body,
    // as this used to be) so every test that uploads a file via this
    // default stub gets a real `name` back and the resume-name field
    // prefills instead of erroring.
    //
    // mockImplementation, NOT mockResolvedValue: a Response body can only
    // be read once, and both GET /auth/session (on mount) and POST
    // /onboarding/resume (on upload) now call response.json() in the same
    // test. mockResolvedValue would hand out the exact same Response
    // object to both calls -- the second .json() would throw "body stream
    // already read", silently turning every upload in this file into an
    // "error" state. A fresh Response per call avoids that.
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(jsonResponse({ status: "received", name: "Resume" })),
        ),
    );
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState({}, "", "/");
  });

  it("renders the warm onboarding copy, not generic placeholder text", async () => {
    await renderSplash();

    expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
    expect(screen.getByText(/upload your resume/i)).toBeInTheDocument();
    expect(screen.getAllByText(/sign in with google/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/lorem ipsum/i)).not.toBeInTheDocument();
  });

  it("offers Google sign-in as the one entry point once a resume is uploaded, with no competing connect-your-email CTA", async () => {
    // The page used to present two equal "Step 1 / Step 2" CTAs, the second
    // of which pointed at a placeholder page. Sign-in with Google IS the
    // email connection now, so a second one would contradict it.
    await renderSplash();

    expect(screen.queryByText(/connect your email/i)).not.toBeInTheDocument();
    expect(screen.queryByTestId("connect-email-cta")).not.toBeInTheDocument();
    expect(document.querySelectorAll('a[href="/connect-email"]')).toHaveLength(0);

    // Ticket 95e99a7: sign-in is gated on a successful resume upload -- see
    // the dedicated describe block below for the pre-upload disabled state.
    const file = new File(["%PDF-1.4 fake resume"], "resume.pdf", { type: "application/pdf" });
    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });

    const cta = screen.getByTestId("google-sign-in-cta");
    // A real <a> doing a top-level navigation to the API route, which is
    // what leaves this origin for accounts.google.com. Relative, so the
    // cookies apps/api sets are first-party.
    expect(cta.tagName).toBe("A");
    expect(cta).toHaveAttribute("href", "/api/auth/google");
    expect(cta).toHaveTextContent(/sign in with google/i);
  });

  describe("gating sign-in on a resume upload (ticket 95e99a7)", () => {
    it("renders Sign in with Google as a real disabled button -- not a styled link -- before any upload", async () => {
      await renderSplash();

      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("BUTTON");
      expect(cta).toBeDisabled();
      // Crucially, there is no href anywhere to navigate to -- this is not
      // a disabled-looking <a>, it is an inert control.
      expect(cta).not.toHaveAttribute("href");
      expect(screen.getByText(/add a resume above first/i)).toBeInTheDocument();
    });

    it("enables the real Sign in with Google link only after a successful upload", async () => {
      await renderSplash();

      expect(screen.getByTestId("google-sign-in-cta")).toBeDisabled();

      const file = new File(["%PDF-1.4 fake resume"], "resume.pdf", { type: "application/pdf" });
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });

      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      });

      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
    });

    it("keeps Sign in with Google disabled if the upload itself fails", async () => {
      await renderSplash();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

      const file = new File(["x"], "resume.pdf", { type: "application/pdf" });
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });

      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
          /something went wrong/i,
        );
      });

      expect(screen.getByTestId("google-sign-in-cta")).toBeDisabled();
    });

    it("explains a server-side resume_required rejection the same way as any other sign-in error", async () => {
      // apps/api's GET /auth/google redirects here with this reason if it
      // is ever reached without a valid resume cookie -- see
      // apps/api/src/auth/routes.ts. Reachable in practice only by
      // bypassing the disabled button above, but the message still has to
      // be a real, non-generic explanation rather than falling through to
      // the catch-all.
      window.history.replaceState({}, "", "/?error=resume_required");

      await renderSplash();

      expect(screen.getByTestId("sign-in-error").textContent).toMatch(/upload your resume first/i);
    });
  });

  it("says plainly that Gmail access is read-only, since that is what the consent screen grants", async () => {
    await renderSplash();

    expect(screen.getByText(/read-only gmail access/i)).toBeInTheDocument();
  });

  it("shows no sign-in error banner on a plain visit", async () => {
    await renderSplash();

    expect(screen.queryByTestId("sign-in-error")).not.toBeInTheDocument();
  });

  it("explains a sign-in that did not finish, using the reason apps/api redirected back with", async () => {
    for (const [reason, pattern] of [
      ["sign_in_cancelled", /whenever you're ready/i],
      ["sign_in_expired", /expired/i],
      ["email_unverified", /hasn't verified/i],
      ["sign_in_failed", /something went wrong signing you in/i],
    ] as const) {
      window.history.replaceState({}, "", `/?error=${reason}`);
      const view = await renderSplash();

      expect(screen.getByTestId("sign-in-error").textContent, reason).toMatch(pattern);

      view.unmount();
    }
  });

  it("never echoes an unrecognised error value onto the page", async () => {
    // The value comes from the URL, so it is caller-controlled text. It
    // must be mapped to a known message, never rendered.
    window.history.replaceState({}, "", "/?error=%3Cimg+src%3Dx+onerror%3Dalert(1)%3E");

    await renderSplash();

    const banner = screen.getByTestId("sign-in-error");
    expect(banner.textContent).toMatch(/something went wrong signing you in/i);
    expect(banner.textContent).not.toMatch(/onerror/i);
    expect(document.querySelector("img")).toBeNull();
  });

  it("uploads the selected resume file to the stub endpoint via the same-origin /api proxy path", async () => {
    await renderSplash();

    const file = new File(["%PDF-1.4 fake resume bytes"], "resume.pdf", {
      type: "application/pdf",
    });
    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/onboarding/resume")).toBe(
        true,
      );
    });

    const [url, requestInit] = vi
      .mocked(fetch)
      .mock.calls.find(([callUrl]) => callUrl === "/api/onboarding/resume") as [
      string,
      RequestInit,
    ];
    // Must be a relative "/api/..." URL, not an absolute cross-origin one:
    // the dev server only avoids the no-CORS-header browser block because
    // vite.config.ts proxies "/api" same-origin to apps/api. An absolute
    // "http://localhost:3000/..." URL here would be exactly the bug the
    // reviewer caught -- it looks fine in this mocked test but fails in a
    // real browser. (This still can't fully prove the proxy itself works
    // end to end without mocking fetch -- that needs a real browser/server
    // integration test, flagged as a follow-up in lib/api.ts.)
    expect(url).toBe("/api/onboarding/resume");
    expect(requestInit.method).toBe("POST");
    expect(requestInit.body).toBeInstanceOf(FormData);
    expect((requestInit.body as FormData).get("resume")).toBe(file);

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });
  });

  it("shows an error state if the upload request fails, and lets the same file be retried", async () => {
    await renderSplash();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    const file = new File(["x"], "resume.pdf", { type: "application/pdf" });
    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /something went wrong/i,
      );
    });

    // The input's value must be cleared after a selection so the browser
    // fires "change" again if the user re-picks the exact same file to
    // retry -- otherwise the retry the error message invites is a no-op.
    expect(input.value).toBe("");

    vi.mocked(fetch).mockResolvedValue(jsonResponse({ status: "received", name: "Resume" }));
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });
  });

  it("rejects an oversized file client-side with a specific message, without calling the upload endpoint", async () => {
    await renderSplash();
    vi.mocked(fetch).mockClear();

    const oversizedFile = new File([new Uint8Array(11 * 1024 * 1024)], "huge-resume.pdf", {
      type: "application/pdf",
    });
    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

    fireEvent.change(input, { target: { files: [oversizedFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/over 10mb/i);
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(input.value).toBe("");
  });

  it("uploads a file dropped onto the drop zone via the same flow as click-to-browse", async () => {
    await renderSplash();
    vi.mocked(fetch).mockClear();

    const file = new File(["%PDF-1.4 fake resume bytes"], "resume.pdf", {
      type: "application/pdf",
    });
    const dropzone = screen.getByTestId("resume-upload-dropzone");

    fireEvent.dragOver(dropzone, { dataTransfer: { files: [file] } });
    fireEvent.drop(dropzone, { dataTransfer: { files: [file] } });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    const [url, requestInit] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/onboarding/resume");
    expect(requestInit.method).toBe("POST");
    expect(requestInit.body).toBeInstanceOf(FormData);
    expect((requestInit.body as FormData).get("resume")).toBe(file);

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });
  });

  it("rejects an oversized file dropped onto the drop zone, without calling the upload endpoint", async () => {
    await renderSplash();
    vi.mocked(fetch).mockClear();

    const oversizedFile = new File([new Uint8Array(11 * 1024 * 1024)], "huge-resume.pdf", {
      type: "application/pdf",
    });
    const dropzone = screen.getByTestId("resume-upload-dropzone");

    fireEvent.drop(dropzone, { dataTransfer: { files: [oversizedFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/over 10mb/i);
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows drag-over visual feedback on dragOver and removes it on dragLeave", async () => {
    await renderSplash();

    const dropzone = screen.getByTestId("resume-upload-dropzone");

    // Use the explicit data attribute (rather than parsing className) so
    // this doesn't get confused by the "hover:border-primary" class, which
    // is always present in the class string regardless of drag state.
    expect(dropzone).toHaveAttribute("data-drag-over", "false");

    fireEvent.dragOver(dropzone, { dataTransfer: { files: [] } });
    expect(dropzone).toHaveAttribute("data-drag-over", "true");
    // The data attribute is a test hook; confirm it actually corresponds to
    // the real visual class, not just itself, by checking for the exact
    // token (not a substring match -- "hover:bg-muted" also contains
    // "bg-muted" as a substring and would false-positive that check).
    expect(dropzone.className.split(" ")).toContain("bg-muted");

    fireEvent.dragLeave(dropzone, { dataTransfer: { files: [] } });
    expect(dropzone).toHaveAttribute("data-drag-over", "false");
    expect(dropzone.className.split(" ")).not.toContain("bg-muted");
  });

  it("keeps the drag-over highlight when dragLeave bubbles from an inner child but the cursor stays in the zone", async () => {
    await renderSplash();

    const dropzone = screen.getByTestId("resume-upload-dropzone");
    const primaryText = screen.getByText(/click to choose a file, or drag one here/i);
    const secondaryText = screen.getByText(/pdf, doc, or docx, up to 10mb/i);

    fireEvent.dragOver(dropzone, { dataTransfer: { files: [] } });
    expect(dropzone).toHaveAttribute("data-drag-over", "true");

    // The drop zone is a <label> with two <span> children. "dragleave"
    // bubbles, so moving the cursor from one inner span to the other fires
    // dragleave on the zone's handler even though the pointer never left
    // the zone -- relatedTarget (the span being moved onto) is still a
    // descendant of the zone, so the highlight must survive.
    //
    // relatedTarget is a readonly property that jsdom's DragEvent
    // constructor doesn't accept through its init dict (verified: passing
    // `relatedTarget` to fireEvent.dragLeave's init silently drops it), so
    // it has to be set directly on the constructed event object instead.
    const dragLeaveEvent = createEvent.dragLeave(primaryText, { dataTransfer: { files: [] } });
    Object.defineProperty(dragLeaveEvent, "relatedTarget", { value: secondaryText });
    fireEvent(primaryText, dragLeaveEvent);
    expect(dropzone).toHaveAttribute("data-drag-over", "true");
  });

  it("calls preventDefault on dragOver and drop, the thing that stops a real browser from navigating away to the dropped file", async () => {
    await renderSplash();
    vi.mocked(fetch).mockClear();

    const dropzone = screen.getByTestId("resume-upload-dropzone");
    const file = new File(["%PDF-1.4 fake resume bytes"], "resume.pdf", {
      type: "application/pdf",
    });

    // fireEvent's shorthand helpers (fireEvent.dragOver / fireEvent.drop)
    // dispatch unconditionally and don't expose whether the handler called
    // preventDefault -- they'd pass even against a handler that never
    // calls it. createEvent builds the event object up front so we can
    // inspect defaultPrevented on it after dispatch.
    const dragOverEvent = createEvent.dragOver(dropzone, { dataTransfer: { files: [file] } });
    fireEvent(dropzone, dragOverEvent);
    expect(dragOverEvent.defaultPrevented).toBe(true);

    const dropEvent = createEvent.drop(dropzone, { dataTransfer: { files: [file] } });
    fireEvent(dropzone, dropEvent);
    expect(dropEvent.defaultPrevented).toBe(true);

    // Let the upload the drop triggered settle before the test ends, so
    // its state update doesn't land outside of act() on a later test.
    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });

  it("uses only the first dropped file when multiple files are dropped at once, ignoring the rest", async () => {
    await renderSplash();
    vi.mocked(fetch).mockClear();

    const first = new File(["first file"], "resume-v1.pdf", { type: "application/pdf" });
    const second = new File(["second file"], "resume-v2.pdf", { type: "application/pdf" });
    const dropzone = screen.getByTestId("resume-upload-dropzone");

    fireEvent.drop(dropzone, { dataTransfer: { files: [first, second] } });

    await waitFor(() => {
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    const [, requestInit] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    const uploaded = (requestInit.body as FormData).get("resume") as File;
    expect(uploaded.name).toBe("resume-v1.pdf");
    expect(uploaded.name).not.toBe("resume-v2.pdf");

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /got it — resume-v1\.pdf is in/i,
      );
    });
  });

  it("keeps the resume upload available without turning it into a second way in", async () => {
    // Judgment recorded by the ticket that made sign-in Google-only: the
    // upload stays, pre-auth, not presented as a numbered step, so the page
    // does not read as "do these two things" when only one of them signs
    // you in. Originally labeled "Optional" -- corrected after Nicole
    // flagged that this undersold the resume's real importance to the
    // product and sent the wrong message for an app whose whole trust
    // model is "ask before acting." Replaced with an explicit consent
    // statement instead, which doubles as the general promise this app
    // makes about any future action on the user's behalf (drafting/
    // sending emails, applying to jobs), not just this upload.
    await renderSplash();

    expect(screen.getByTestId("resume-upload-dropzone")).toBeInTheDocument();
    expect(screen.queryByText(/^optional$/i)).not.toBeInTheDocument();
    // Shortened copy (ticket 7d905d5) still carries the same consent
    // promise, just not in these exact words anymore -- see the dedicated
    // card-copy test below for the full replacement text.
    expect(screen.getByText(/without your say-so/i)).toBeInTheDocument();
    expect(screen.queryByText(/step 1/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/step 2/i)).not.toBeInTheDocument();
  });

  it("keeps the pre-upload card copy short while still saying why the resume is wanted and that nothing goes out without consent", async () => {
    // Ticket 7d905d5: Nicole's own words were that the previous (35-word)
    // copy already read as too long. This checks the replacement both
    // says what it needs to AND is materially shorter -- not just
    // different text of the same length.
    await renderSplash();

    const description = screen.getByText(/so i can match you to roles worth your time/i);
    expect(description).toBeInTheDocument();
    expect(description.textContent).toMatch(/without your say-so/i);
    expect(description.textContent?.trim().split(/\s+/).length).toBeLessThanOrEqual(20);
  });

  describe("resume name (ticket 7d905d5, epic 2876bb5 decision 2)", () => {
    it("shows the add-more-resumes-later cue only after a successful upload, not on the pre-upload card", async () => {
      await renderSplash();

      // Not present before any upload -- this is deliberately NOT part of
      // the (already too wordy, per Nicole) pre-upload card copy.
      expect(screen.queryByText(/add more resumes later/i)).not.toBeInTheDocument();

      const file = new File(["%PDF-1.4 fake resume"], "resume.pdf", { type: "application/pdf" });
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });

      await waitFor(() => {
        expect(screen.getByText(/add more resumes later/i)).toBeInTheDocument();
      });
    });

    it("prefills an editable resume name from the server's derived name after upload, without gating sign-in on it", async () => {
      stubFetchByUrl({
        "/onboarding/resume": () => jsonResponse({ status: "received", name: "Frontend Resume" }),
      });
      await renderSplash();

      const file = new File(["%PDF-1.4 fake resume"], "Frontend_Resume.pdf", {
        type: "application/pdf",
      });
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });

      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      });

      const nameInput = screen.getByTestId("resume-name-input") as HTMLInputElement;
      // Prefilled from the SERVER's response, not re-derived client-side --
      // and never empty, since the ticket requires a name to always exist
      // without ever blocking on it.
      expect(nameInput.value).toBe("Frontend Resume");
      expect(nameInput.value).not.toBe("");

      // The name field must never gate "Sign in with Google" -- that's
      // governed purely by uploadState === "success" (ticket 95e99a7),
      // unaffected by anything in this field.
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
    });

    it("lets the user edit the prefilled name and save it, sending the edit via the same upload contract (no unauthenticated rename route exists)", async () => {
      stubFetchByUrl({
        "/onboarding/resume": () => jsonResponse({ status: "received", name: "Resume" }),
      });
      await renderSplash();

      const file = new File(["%PDF-1.4 fake resume"], "resume.pdf", { type: "application/pdf" });
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });

      await waitFor(() => {
        expect((screen.getByTestId("resume-name-input") as HTMLInputElement).value).toBe("Resume");
      });

      // Swap the stub so the save round-trip reflects what the server
      // would actually store for the edited value.
      stubFetchByUrl({
        "/onboarding/resume": () =>
          jsonResponse({ status: "received", name: "Senior Engineer Resume" }),
      });

      const nameInput = screen.getByTestId("resume-name-input") as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: "Senior Engineer Resume" } });
      fireEvent.click(screen.getByTestId("resume-name-save"));

      await waitFor(() => {
        expect((screen.getByTestId("resume-name-input") as HTMLInputElement).value).toBe(
          "Senior Engineer Resume",
        );
      });

      // Saving (successfully) must not have disturbed uploadState or the
      // sign-in gate.
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      expect(screen.getByTestId("google-sign-in-cta")).toHaveAttribute("href", "/api/auth/google");
    });

    it("surfaces the server's invalid_name rejection when the name is cleared and saved, without disabling sign-in", async () => {
      stubFetchByUrl({
        "/onboarding/resume": () => jsonResponse({ status: "received", name: "Resume" }),
      });
      await renderSplash();

      const file = new File(["%PDF-1.4 fake resume"], "resume.pdf", { type: "application/pdf" });
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });

      await waitFor(() => {
        expect((screen.getByTestId("resume-name-input") as HTMLInputElement).value).toBe("Resume");
      });

      stubFetchByUrl({
        "/onboarding/resume": () =>
          jsonResponse({ error: "invalid_name", message: "name must not be empty." }, 400),
      });

      const nameInput = screen.getByTestId("resume-name-input") as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: "   " } });
      fireEvent.click(screen.getByTestId("resume-name-save"));

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-error").textContent).toMatch(/must not be empty/i);
      });

      // A rejected name save is visible but must NOT disable sign-in --
      // this is the "never blocking" half of the ticket's acceptance
      // criteria. The already-uploaded resume stays named "Resume".
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
    });
  });

  /**
   * The mount-time session check itself (ticket b2c6b89) -- the decision
   * tree SplashPage now runs via GET /auth/session, mirroring the one
   * apps/api/src/auth/routes.ts's Google OAuth callback runs right after a
   * fresh sign-in. These stub fetch by URL (rather than the single
   * blanket mock the rest of this file uses) because they need
   * /auth/session to answer something specific while leaving any other
   * call (none expected here, since none of these land on the upload flow)
   * alone.
   *
   * Ticket 5c0fd31 removed the fork that used to send a resume-linked user
   * with no saved search preferences to "/preferences" instead of
   * "/dashboard" -- every signed-in, resume-linked visitor now lands on
   * "/dashboard" regardless of `preferencesConfigured`, so these cases
   * cover that field both ways landing in the same place.
   */
  describe("landing-page decision tree from a signed-in session (ticket b2c6b89, updated by 5c0fd31)", () => {
    function stubSession(sessionBody: unknown) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/auth/session")) {
            return Promise.resolve(jsonResponse(sessionBody));
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );
    }

    it("redirects a signed-in user with a linked resume AND saved preferences straight to /dashboard, without ever rendering the onboarding UI", async () => {
      stubSession({
        user: { id: "u1", email: "nicole@example.com" },
        gmail: { connected: true, readonlyGranted: true },
        hasResume: true,
        preferencesConfigured: true,
      });
      const replaceSpy = vi.spyOn(window.history, "replaceState");
      const pushSpy = vi.spyOn(window.history, "pushState");

      render(<SplashPage />);

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      // Replace, not push -- this is a redirect the visitor didn't ask
      // for, so "/" must not stay Back-able (same reasoning as
      // DashboardPage's own gate).
      expect(replaceSpy).toHaveBeenCalledWith({}, "", "/dashboard");
      expect(pushSpy).not.toHaveBeenCalled();
      // The onboarding UI must never have appeared at all, not even
      // briefly.
      expect(screen.queryByText(/here to help you find a job/i)).not.toBeInTheDocument();
      expect(screen.queryByTestId("resume-upload-dropzone")).not.toBeInTheDocument();

      replaceSpy.mockRestore();
      pushSpy.mockRestore();
    });

    it("redirects a signed-in user with a linked resume but NO saved search_preferences row to /dashboard too (ticket 5c0fd31), without ever rendering the onboarding UI", async () => {
      // Ticket 5c0fd31: this used to redirect to "/preferences" instead --
      // Nicole wants a first-time, never-configured user to land on the
      // dashboard and see DashboardPage's own EmptyState (with its "Tell
      // me what you're looking for" CTA into /preferences) rather than be
      // routed around the dashboard before ever seeing it.
      stubSession({
        user: { id: "u1", email: "nicole@example.com" },
        hasResume: true,
        preferencesConfigured: false,
      });
      const replaceSpy = vi.spyOn(window.history, "replaceState");

      render(<SplashPage />);

      await waitFor(() => {
        expect(window.location.pathname).toBe("/dashboard");
      });

      expect(replaceSpy).toHaveBeenCalledWith({}, "", "/dashboard");
      expect(screen.queryByText(/here to help you find a job/i)).not.toBeInTheDocument();
      expect(screen.queryByTestId("resume-upload-dropzone")).not.toBeInTheDocument();

      replaceSpy.mockRestore();
    });

    it("still shows the onboarding UI, with no redirect, for a signed-in user with no resume linked yet", async () => {
      stubSession({
        user: { id: "u1", email: "nicole@example.com" },
        hasResume: false,
        preferencesConfigured: false,
      });

      render(<SplashPage />);

      await waitFor(() => {
        expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
      });
      expect(window.location.pathname).toBe("/");
    });

    it("shows the onboarding UI, with no redirect, when GET /auth/session reports the visitor is not signed in", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/auth/session")) {
            return Promise.resolve(new Response(null, { status: 401 }));
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      render(<SplashPage />);

      await waitFor(() => {
        expect(screen.getByText(/here to help you find a job/i)).toBeInTheDocument();
      });
      expect(window.location.pathname).toBe("/");
    });
  });
});
