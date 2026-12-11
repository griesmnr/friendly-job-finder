import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

describe("SplashPage", () => {
  beforeEach(() => {
    // A 200 with an empty body: GET /auth/session's own getSession() call
    // (fired on mount) fails to parse this as JSON and reports
    // { ok: false, status: 0 } -- the same outcome as "not signed in" --
    // which is the right default for every test below that isn't
    // specifically exercising the signed-in redirect decision tree.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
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

    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 200 }));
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
  });

  /**
   * Epic 2876bb5 decision 2's SECOND revision (ticket 5069124). An earlier
   * version of this suite asserted the opposite -- that the name was
   * read-only, with no input anywhere -- which was correct for the design
   * that shipped in between (7d905d5's rejected re-POST-on-save attempt
   * led Nicole to cut pre-auth editing entirely). It's back because
   * apps/api now exposes a pre-auth, cookie-authenticated,
   * name-only PATCH /onboarding/resume/name -- see that route's doc
   * comment in apps/api/src/resumes/routes.ts -- so an edit no longer
   * costs a re-upload of the file. The upload-on-pick flow itself is
   * UNCHANGED: these tests upload exactly the way the tests above do and
   * then act on the field that appears afterward.
   */
  describe("editable resume name after a successful upload (ticket 5069124)", () => {
    /**
     * Routes fetch by URL, like the later "landing-page decision tree"
     * describe block below -- needed here because, unlike most of this
     * file, a single test now legitimately makes two DIFFERENT real
     * requests (the upload, then the name save) that must get different
     * canned responses.
     */
    function stubUploadAndNameSave(nameSaveBody: unknown = { name: "Frontend Resume" }) {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/onboarding/resume/name")) {
            return Promise.resolve(jsonResponse(nameSaveBody));
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );
    }

    async function uploadAndGetNameInput() {
      const file = new File(["%PDF-1.4 fake resume"], "Frontend_Resume.pdf", {
        type: "application/pdf",
      });
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });

      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      });

      return screen.getByRole("textbox", { name: /resume name/i }) as HTMLInputElement;
    }

    it("shows the assigned name in an editable field prefilled with 'Resume 1', not a read-only label", async () => {
      stubUploadAndNameSave();
      await renderSplash();

      const nameInput = await uploadAndGetNameInput();

      expect(nameInput).toBeInTheDocument();
      expect(nameInput.value).toBe("Resume 1");
      expect(screen.queryByTestId("resume-name-display")).not.toBeInTheDocument();
    });

    it("saves an edit through exactly one name-only PATCH request, carrying no file bytes -- the file is NOT re-sent", async () => {
      stubUploadAndNameSave({ name: "Frontend Resume" });
      await renderSplash();

      const nameInput = await uploadAndGetNameInput();

      fireEvent.change(nameInput, { target: { value: "Frontend Resume" } });
      fireEvent.blur(nameInput);

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saved/i);
      });

      const calls = vi.mocked(fetch).mock.calls;
      const urlOf = (call: (typeof calls)[number]) => {
        const [input] = call;
        return typeof input === "string" ? input : (input as URL).toString();
      };

      // The upload endpoint was hit exactly once -- the original pick,
      // and NOT again to save this edit. This is precisely the defect
      // (re-POSTing the whole file to save a name) that got 7d905d5's
      // first attempt rejected, so it's asserted by absence here rather
      // than merely asserting the new path's success.
      const uploadCalls = calls.filter(
        (call) => urlOf(call).includes("/onboarding/resume") && !urlOf(call).includes("/name"),
      );
      expect(uploadCalls).toHaveLength(1);

      const nameCalls = calls.filter((call) => urlOf(call).includes("/onboarding/resume/name"));
      expect(nameCalls).toHaveLength(1);

      const [, nameInit] = nameCalls[0] as [RequestInfo | URL, RequestInit];
      expect(nameInit.method).toBe("PATCH");
      // Not FormData/multipart -- a bare JSON string body, carrying only
      // the name.
      expect(nameInit.body).not.toBeInstanceOf(FormData);
      expect(typeof nameInit.body).toBe("string");
      expect(JSON.parse(nameInit.body as string)).toEqual({ name: "Frontend Resume" });

      expect(nameInput.value).toBe("Frontend Resume");
    });

    it("sends no save request when the field is blurred unchanged", async () => {
      stubUploadAndNameSave();
      await renderSplash();

      const nameInput = await uploadAndGetNameInput();
      fireEvent.blur(nameInput);
      await Promise.resolve();

      const nameCalls = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          (typeof input === "string" ? input : (input as URL).toString()).includes(
            "/onboarding/resume/name",
          ),
        );
      expect(nameCalls).toHaveLength(0);
    });

    it("sends no save request when the field is blurred empty, and does not gate sign-in", async () => {
      stubUploadAndNameSave();
      await renderSplash();

      const nameInput = await uploadAndGetNameInput();
      fireEvent.change(nameInput, { target: { value: "   " } });
      fireEvent.blur(nameInput);
      await Promise.resolve();

      const nameCalls = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          (typeof input === "string" ? input : (input as URL).toString()).includes(
            "/onboarding/resume/name",
          ),
        );
      expect(nameCalls).toHaveLength(0);

      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
    });

    it("keeps Sign in with Google reachable whether the name field is left untouched or emptied (epic 2876bb5 decision 2's non-blocking rule)", async () => {
      stubUploadAndNameSave();
      await renderSplash();

      const nameInput = await uploadAndGetNameInput();

      // Untouched.
      let cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");

      // Emptied -- still must not disable or remove the real link. Sign-in
      // is gated purely on uploadState === "success" (ticket 95e99a7),
      // never on this field.
      fireEvent.change(nameInput, { target: { value: "" } });
      cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
    });

    /**
     * The two races ticket 5069124's review found (Fix 2): neither
     * handleFile nor handleNameBlur guarded against ITS OWN request
     * resolving out of order. Both are fixed with the same mechanism (a
     * shared request-generation ref), so both get a dedicated test here
     * rather than trusting one to imply the other.
     */
    it("drops a rename response that arrives after a NEWER upload has already started -- the realistic race", async () => {
      let resolveNameSave: (value: Response) => void = () => {};
      const namePromise = new Promise<Response>((resolve) => {
        resolveNameSave = resolve;
      });

      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/onboarding/resume/name")) {
            return namePromise;
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      await renderSplash();

      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      const fileA = new File(["%PDF-1.4 fake resume"], "a.pdf", { type: "application/pdf" });
      fireEvent.change(input, { target: { files: [fileA] } });
      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      });

      let nameInput = screen.getByRole("textbox", { name: /resume name/i }) as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: "A's name" } });
      fireEvent.blur(nameInput);
      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saving/i);
      });

      // Pick a DIFFERENT file before A's rename resolves -- a fresh
      // upload, a fresh pending row, a fresh cookie, and (per
      // handleFile's own comment) a bump of the shared request
      // generation that invalidates A's still-in-flight rename.
      const fileB = new File(["%PDF-1.4 fake resume"], "b.pdf", { type: "application/pdf" });
      fireEvent.change(input, { target: { files: [fileB] } });
      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      });

      nameInput = screen.getByRole("textbox", { name: /resume name/i }) as HTMLInputElement;
      expect(nameInput.value).toBe("Resume 1");

      // NOW let A's stale rename response land, well after B is on
      // screen.
      await act(async () => {
        resolveNameSave(
          new Response(JSON.stringify({ name: "A's name" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
        await namePromise;
      });

      // Must still read "Resume 1" -- B's resume, the one actually on
      // screen and actually in the database -- not A's stale name, and
      // must not claim anything was saved for it.
      expect(nameInput.value).toBe("Resume 1");
      expect(screen.getByTestId("resume-name-save-status").textContent ?? "").not.toMatch(/saved/i);
    });

    it("keeps the newer edit's result even when an OLDER save's response arrives after it -- two overlapping blurs", async () => {
      const resolvers: Array<(value: Response) => void> = [];
      const responses: Promise<Response>[] = [];

      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/onboarding/resume/name")) {
            const response = new Promise<Response>((resolve) => {
              resolvers.push(resolve);
            });
            responses.push(response);
            return response;
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      await renderSplash();
      const nameInput = await uploadAndGetNameInput();

      // First edit + blur -- save request #1 fires and is held open.
      fireEvent.change(nameInput, { target: { value: "First" } });
      fireEvent.blur(nameInput);
      await waitFor(() => {
        expect(resolvers).toHaveLength(1);
      });

      // Second edit + blur, BEFORE the first request resolves -- save
      // request #2 fires and is also held open.
      fireEvent.change(nameInput, { target: { value: "Second" } });
      fireEvent.blur(nameInput);
      await waitFor(() => {
        expect(resolvers).toHaveLength(2);
      });

      // Resolve them OUT OF ORDER: the NEWER request (#2) first, then the
      // STALE one (#1) -- the exact shape the review's "other" scenario
      // named: the server stores by arrival order, but the client's two
      // responses can still land in either order.
      await act(async () => {
        resolvers[1](jsonResponse({ name: "Second" }));
        await responses[1];
      });
      await act(async () => {
        resolvers[0](jsonResponse({ name: "First" }));
        await responses[0];
      });

      // Must read "Second", confirmed saved -- the stale response for
      // request #1 ("First") must have been dropped, not applied on top.
      expect(nameInput.value).toBe("Second");
      expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saved/i);
    });

    it("reverts the field to the last known-saved name on a failed save, matching the status text (review Fix 5)", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/onboarding/resume/name")) {
            return Promise.resolve(
              jsonResponse({ error: "invalid_name", message: "name must not be empty." }, 400),
            );
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      await renderSplash();
      const nameInput = await uploadAndGetNameInput();

      fireEvent.change(nameInput, { target: { value: "Will fail" } });
      fireEvent.blur(nameInput);

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/couldn't save/i);
      });

      // The field itself must match what the status text claims -- it
      // stayed as it was (the last value the server actually confirmed),
      // not the rejected text the visitor typed.
      expect(nameInput.value).toBe("Resume 1");
    });

    it("reverts the field the same way on a real network error, not just a non-ok response (review Fix 3)", async () => {
      // The previous test only exercised handleNameBlur's non-ok/400
      // branch. The catch branch has its own `setResumeName(savedResumeName)`
      // call, and nothing proved it was reachable or correct -- a mutation
      // deleting just that line survived the suite until this test (review
      // Fix 3).
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/onboarding/resume/name")) {
            return Promise.reject(new TypeError("Failed to fetch"));
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      await renderSplash();
      const nameInput = await uploadAndGetNameInput();

      fireEvent.change(nameInput, { target: { value: "Will error out" } });
      fireEvent.blur(nameInput);

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/couldn't save/i);
      });

      expect(nameInput.value).toBe("Resume 1");
    });
  });

  /**
   * ticket dbfdf5a: handleFile bumped requestGenerationRef (added by
   * 5069124, for the name-save flow) but never captured it to recheck
   * after its own `await uploadResume(file)`, so two overlapping uploads
   * resolved in ARRIVAL order -- the later-landing response won
   * regardless of which file was actually on screen. Found by the opus
   * re-review of 5069124, pre-existing and identical on main.
   *
   * Each test here drives multiple concurrent uploads by holding their
   * fetch responses open and resolving them in a chosen order, the same
   * technique the overlapping-rename tests above use for
   * /onboarding/resume/name.
   */
  describe("overlapping resume uploads (ticket dbfdf5a)", () => {
    type PendingUpload = {
      file: string;
      resolve: (response: Response) => void;
      reject: (error: unknown) => void;
      settled: Promise<Response>;
    };

    /**
     * Routes fetch by URL/method like stubUploadAndNameSave above, but
     * holds every POST /onboarding/resume open instead of resolving it
     * immediately, keyed by the uploaded file's name so a test can
     * resolve whichever one it wants, in whatever order it wants. Any
     * other request (the mount-time session check, or a name-save PATCH)
     * gets the same benign 200 the rest of this file uses by default.
     */
    function stubOverlappingUploads() {
      const pending: PendingUpload[] = [];

      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url === "/api/onboarding/resume" && init?.method === "POST") {
            const file = (init.body as FormData).get("resume") as File;
            let resolve!: (response: Response) => void;
            let reject!: (error: unknown) => void;
            const settled = new Promise<Response>((res, rej) => {
              resolve = res;
              reject = rej;
            });
            pending.push({ file: file.name, resolve, reject, settled });
            return settled;
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      return pending;
    }

    /** Resolves the held-open upload for `fileName` and flushes it through React. */
    async function resolveUpload(pending: PendingUpload[], fileName: string, status: number) {
      const index = pending.findIndex((entry) => entry.file === fileName);
      const [entry] = pending.splice(index, 1);
      await act(async () => {
        entry.resolve(new Response(null, { status }));
        await entry.settled;
      });
    }

    /**
     * Rejects the held-open upload for `fileName` and flushes it through
     * React -- the network-level failure path (a dropped connection, not
     * a non-2xx response), which is what `uploadResume`'s bare `await
     * fetch(...)` actually propagates as (see lib/api.ts) and what
     * handleFile's `catch` block exists to handle. A multi-megabyte
     * upload abandoned mid-flight because the visitor picked a different
     * file is, if anything, MORE likely to end this way than with a
     * clean 500.
     */
    async function rejectUpload(pending: PendingUpload[], fileName: string, error: unknown) {
      const index = pending.findIndex((entry) => entry.file === fileName);
      const [entry] = pending.splice(index, 1);
      await act(async () => {
        entry.reject(error);
        await entry.settled.catch(() => {});
      });
    }

    function pickFile(input: HTMLInputElement, name: string) {
      const file = new File([`%PDF-1.4 fake resume for ${name}`], name, {
        type: "application/pdf",
      });
      fireEvent.change(input, { target: { files: [file] } });
    }

    it("the reviewer's exact scenario -- B's 200 lands, then A's stale 500 lands -- reports SUCCESS, shows b.pdf, keeps canSignIn true, and keeps the name field mounted", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "a.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      pickFile(input, "b.pdf");
      await waitFor(() => expect(pending).toHaveLength(2));

      // B's 200 lands first.
      await resolveUpload(pending, "b.pdf", 200);
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — b\.pdf/i);

      // THEN A's stale 500 lands.
      await resolveUpload(pending, "a.pdf", 500);

      // All four, per the ticket: still SUCCESS, still b.pdf, canSignIn
      // still true, name field still mounted -- A's late failure must not
      // have touched any of it.
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — b\.pdf/i);
      expect(screen.getByTestId("resume-upload-dropzone").textContent).toMatch(/b\.pdf/);
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
      expect(screen.getByTestId("resume-name-input")).toBeInTheDocument();
    });

    it("the reviewer's exact scenario through the NETWORK-FAILURE path -- B's 200 lands, then A's stale request REJECTS -- still reports SUCCESS, shows b.pdf, keeps canSignIn true, and keeps the name field mounted", async () => {
      // uploadResume's `await fetch(...)` (lib/api.ts) has no try/catch of
      // its own, so a dropped connection propagates as a REJECTED promise,
      // not a resolved non-ok Response -- that's what handleFile's `catch`
      // block exists for. The test above only ever resolves with a status
      // code, so it can't exercise -- or protect -- that branch's own
      // generation check.
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "a.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      pickFile(input, "b.pdf");
      await waitFor(() => expect(pending).toHaveLength(2));

      // B's 200 lands first.
      await resolveUpload(pending, "b.pdf", 200);
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — b\.pdf/i);

      // THEN A's stale request REJECTS (network-level failure, not a 500).
      await rejectUpload(pending, "a.pdf", new TypeError("Failed to fetch"));

      // Same four assertions as the 500 version above -- A's late network
      // failure must not have touched any of it either.
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — b\.pdf/i);
      expect(screen.getByTestId("resume-upload-dropzone").textContent).toMatch(/b\.pdf/);
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
      expect(screen.getByTestId("resume-name-input")).toBeInTheDocument();
    });

    it("the mirror -- B's error lands first, then A's LATE success must not flip the page back to claiming success for a row the cookie no longer points at", async () => {
      // A is the file still uploading when B is picked; B is what's on
      // screen and what the (real) fjf_resume_token cookie would point at
      // if B's own request is the one that actually created a row. A's
      // success arrives later purely due to network timing, even though
      // B -- the LAST-STARTED upload -- is the one the visitor is looking
      // at and the one whose own outcome must win.
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "a.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      pickFile(input, "b.pdf");
      await waitFor(() => expect(pending).toHaveLength(2));

      // B -- the file on screen -- fails first.
      await resolveUpload(pending, "b.pdf", 500);
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /something went wrong/i,
      );
      expect(screen.getByTestId("google-sign-in-cta")).toBeDisabled();

      // A's success lands LATE. Applying it would make the page claim
      // success for b.pdf (the file still shown) while putting the
      // visitor behind a row (A's) that nothing on screen refers to --
      // the exact "quieter and worse" case the ticket describes. It must
      // be dropped: A is not the last-started upload.
      await resolveUpload(pending, "a.pdf", 200);

      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /something went wrong/i,
      );
      expect(screen.getByTestId("resume-upload-dropzone").textContent).toMatch(/b\.pdf/);
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("BUTTON");
      expect(cta).toBeDisabled();
      expect(screen.queryByTestId("resume-name-input")).not.toBeInTheDocument();
    });

    it("three overlapping picks resolving out of order end on the last-started file, same as the name-save flow already does for saves", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "a.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      pickFile(input, "b.pdf");
      await waitFor(() => expect(pending).toHaveLength(2));
      pickFile(input, "c.pdf");
      await waitFor(() => expect(pending).toHaveLength(3));

      // Resolve out of order: the middle pick fails, then the first
      // pick succeeds, then -- last -- the last-started pick succeeds.
      await resolveUpload(pending, "b.pdf", 404);
      await resolveUpload(pending, "a.pdf", 200);
      await resolveUpload(pending, "c.pdf", 200);

      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — c\.pdf/i);
      expect(screen.getByTestId("resume-upload-dropzone").textContent).toMatch(/c\.pdf/);
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
      expect(screen.getByTestId("resume-name-input")).toBeInTheDocument();
    });

    it("a single upload with no competing pick still reports success -- the guard must not drop the only response there is", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "resume.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      await resolveUpload(pending, "resume.pdf", 200);

      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
    });

    it("a single upload's genuine failure still reports failure -- the guard must not mask a real error as stale", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "resume.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      await resolveUpload(pending, "resume.pdf", 500);

      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /something went wrong/i,
      );
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("BUTTON");
      expect(cta).toBeDisabled();
    });

    it("stays disabled, as a real inert button, while an upload is still in flight (mid-upload)", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "resume.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));

      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/uploading/i);
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("BUTTON");
      expect(cta).toBeDisabled();
      expect(cta).not.toHaveAttribute("href");
    });

    /**
     * The bump-before-the-size-check-vs-after ordering (preserved
     * unchanged from 5069124, where review ruled it correct) means an
     * oversized pick never invalidates a rename genuinely still in
     * flight for the CURRENT (unchanged) resume -- nothing was uploaded,
     * so there is no new generation to bump to. This can't be observed
     * by re-reading the name field's saved state afterward: picking an
     * oversized file flips uploadState to "too-large", which (correctly,
     * unrelated to this ticket) unmounts the name field until a valid
     * file is chosen again, so there is no further DOM state to assert
     * against. What this test CAN and does assert: the oversized pick
     * itself still behaves exactly as it does with no rename in flight
     * (rejected client-side, no second network call), and the earlier
     * rename's response, once it lands, resolves cleanly with no
     * unhandled rejection or thrown error -- i.e. handleNameBlur's own
     * generation check still runs against an UNCHANGED ref and does not
     * blow up reading it. The placement itself (bump strictly after the
     * size check's early return) is otherwise unchanged from the
     * reviewed-correct 5069124 code and is visible directly in the diff.
     */
    it("an oversized file picked mid-rename does not trigger a second upload call or throw when the in-flight rename later resolves", async () => {
      let resolveNameSave: (value: Response) => void = () => {};
      const namePromise = new Promise<Response>((resolve) => {
        resolveNameSave = resolve;
      });

      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/onboarding/resume/name")) {
            return namePromise;
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
      pickFile(input, "resume.pdf");
      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
      });

      const nameInput = screen.getByRole("textbox", { name: /resume name/i }) as HTMLInputElement;
      fireEvent.change(nameInput, { target: { value: "New name" } });
      fireEvent.blur(nameInput);
      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saving/i);
      });

      vi.mocked(fetch).mockClear();
      const oversized = new File([new Uint8Array(11 * 1024 * 1024)], "huge-resume.pdf", {
        type: "application/pdf",
      });
      fireEvent.change(input, { target: { files: [oversized] } });

      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/over 10mb/i);
      });
      expect(fetch).not.toHaveBeenCalled();
      expect(screen.queryByTestId("resume-name-input")).not.toBeInTheDocument();

      // The rename's response, still held open from before the oversized
      // pick, must resolve without throwing -- whether its own generation
      // check decides to apply or drop it. A throw here would fail this
      // test on its own; there is nothing further to assert against once
      // the oversized pick has unmounted the name field.
      await act(async () => {
        resolveNameSave(jsonResponse({ name: "New name" }));
        await namePromise;
      });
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
