import { RESUME_FORMAT_HINT, UNSUPPORTED_RESUME_FORMAT_MESSAGE } from "@friendly-job-finder/shared";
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

  it("offers ONLY .docx in the picker and says why in one short line (ticket 87295d9)", async () => {
    // Nicole's decision (ccec216, 2026-12-16): .docx only, at BOTH upload
    // surfaces, with the BENEFIT named rather than the restriction, in one
    // line. Legacy .doc went too -- it was offered here and yielded
    // neither suggested titles nor a match score.
    await renderSplash();

    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
    expect(input).toHaveAttribute("accept", ".docx");
    // Specifically gone, not merely "docx is mentioned somewhere".
    expect(input.getAttribute("accept")).not.toMatch(/pdf|\.doc(?!x)/);

    const hint = screen.getByTestId("resume-format-hint").textContent ?? "";
    expect(hint).toBe(RESUME_FORMAT_HINT);
    expect(hint).toContain("without you reformatting it");
    // One line, not a paragraph -- brevity was the condition she attached
    // to explaining the requirement at all.
    expect(hint.length).toBeLessThan(120);
  });

  it("shows the SERVER's reason when an upload is refused, instead of the generic retry line (ticket 87295d9)", async () => {
    // The picker's `accept` is a hint: a visitor who DRAGS a PDF in gets
    // here, and this is a brand-new visitor's first interaction with the
    // app. "Something went wrong. Mind trying again?" would be untrue
    // (nothing went wrong) and useless (the same PDF can never succeed).
    await renderSplash();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: "unsupported_format",
            message: UNSUPPORTED_RESUME_FORMAT_MESSAGE,
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["%PDF-1.7"], "resume.pdf", { type: "application/pdf" })] },
    });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toContain(
        UNSUPPORTED_RESUME_FORMAT_MESSAGE,
      );
    });
    expect(screen.getByTestId("resume-upload-status").textContent).not.toMatch(
      /something went wrong/i,
    );
    // Still gated: a refused upload is not an upload.
    expect(screen.getByTestId("google-sign-in-cta")).toBeDisabled();

    // And a later, accepted file clears the refusal rather than leaving it
    // on screen next to a success.
    vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 200 }));
    fireEvent.change(input, {
      target: {
        files: [new File(["PK\u0003\u0004"], "resume.docx", { type: "application/octet-stream" })],
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it/i);
    });
    expect(screen.getByTestId("resume-upload-status").textContent).not.toContain(
      UNSUPPORTED_RESUME_FORMAT_MESSAGE,
    );
  });

  it("falls back to the generic retry line for a failure the server did NOT explain (500)", async () => {
    // The counterpart to the test above: the generic copy is still right
    // for a transient failure, so surfacing the server's message must not
    // have replaced it everywhere. (The 500 path is also covered by the
    // retry test below; this one pins specifically that an unexplained
    // failure does not render an empty message.)
    await renderSplash();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 500 })));

    fireEvent.change(screen.getByTestId("resume-upload-input"), {
      target: { files: [new File(["x"], "resume.docx", { type: "application/octet-stream" })] },
    });

    await waitFor(() => {
      expect(screen.getByTestId("resume-upload-status").textContent).toBe(
        "Something went wrong. Mind trying again?",
      );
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

  /**
   * Review fix (ticket 371974b, F6): on main, `setFileName` ran BEFORE the
   * size check, so an oversized pick from idle -- no previous upload --
   * still named the rejected file in the dropzone label. This ticket moved
   * `setFileName` below the check (for residual 1's sake: a previous
   * SUCCESS must not be clobbered), which also changed this idle case as
   * an unstated side effect. Decided to keep the new behavior (see
   * handleFile's own comment on the size check for why) and pin it here
   * rather than leave it untested either way.
   */
  it("leaves the dropzone label on its placeholder text for an oversized pick from idle, rather than naming the rejected file there too", async () => {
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
    expect(screen.getByTestId("resume-upload-dropzone").textContent).toMatch(
      /click to choose a file/i,
    );
    expect(screen.getByTestId("resume-upload-dropzone").textContent).not.toMatch(
      /huge-resume\.pdf/,
    );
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
    // The format line, which ticket 87295d9 rewrote from "PDF, DOC, or
    // DOCX, up to 10MB" to the .docx-only reason (plus a separate size
    // line) -- any of the zone's inner spans works for this test, which is
    // about dragleave bubbling, not about the copy.
    const secondaryText = screen.getByTestId("resume-format-hint");

    fireEvent.dragOver(dropzone, { dataTransfer: { files: [] } });
    expect(dropzone).toHaveAttribute("data-drag-over", "true");

    // The drop zone is a <label> with several <span> children. "dragleave"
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
   * ticket dba7bb4: an explicit Save control beside the resume-name input,
   * because Nicole found that pressing Enter "doesn't read as saving".
   * The save behaviour itself (handleNameBlur, exercised by the describe
   * block above) is UNCHANGED -- this button calls that exact function,
   * so these tests are about the affordance: the button appearing, its
   * enabled/disabled state and label tracking nameSaveState (the SAME
   * state the status line above already uses), and Enter/blur continuing
   * to work alongside it.
   */
  describe("Save button next to the resume name input (ticket dba7bb4)", () => {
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

    it("renders a Save button next to the name input, disabled with a visible reason when there is nothing to save yet", async () => {
      stubUploadAndNameSave();
      await renderSplash();
      await uploadAndGetNameInput();

      const saveButton = screen.getByTestId("resume-name-save-button") as HTMLButtonElement;
      expect(saveButton).toBeInTheDocument();
      expect(saveButton).toBeDisabled();
      expect(saveButton.textContent).toMatch(/save/i);

      // Ticket 4c74773's house rule: a disabled Save button must say why,
      // not just grey out silently. The field hasn't been touched since
      // the upload assigned it "Resume 1", so the reason is "nothing
      // changed", not an empty-name rejection.
      expect(screen.getByTestId("resume-name-save-button-reason").textContent).toMatch(
        /no changes to save/i,
      );
    });

    it("enables the button once the field differs from the last saved name, and saves on click -- without needing Enter or blur", async () => {
      stubUploadAndNameSave({ name: "Frontend Resume" });
      await renderSplash();
      const nameInput = await uploadAndGetNameInput();
      const saveButton = screen.getByTestId("resume-name-save-button") as HTMLButtonElement;

      fireEvent.change(nameInput, { target: { value: "Frontend Resume" } });
      expect(saveButton).not.toBeDisabled();
      expect(screen.queryByTestId("resume-name-save-button-reason")).not.toBeInTheDocument();

      fireEvent.click(saveButton);

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saved/i);
      });

      const nameCalls = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          (typeof input === "string" ? input : (input as URL).toString()).includes(
            "/onboarding/resume/name",
          ),
        );
      // Exactly one PATCH -- clicking Save does not also fire a second
      // save via a stray blur (see the onMouseDown preventDefault on the
      // button in SplashPage.tsx).
      expect(nameCalls).toHaveLength(1);
      expect(nameInput.value).toBe("Frontend Resume");

      // Having just saved successfully, the field now matches
      // savedResumeName again, so the button goes back to disabled. The
      // status line says "Saved.", which is the explanation the disabled
      // button needs, so the reason line must not render -- they would
      // contradict if both appeared.
      expect(saveButton).toBeDisabled();
      expect(screen.queryByTestId("resume-name-save-button-reason")).not.toBeInTheDocument();
    });

    it("shows 'Saving...' on the button itself while a save is in flight, matching nameSaveState", async () => {
      let resolveFetch: (value: Response) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/onboarding/resume/name")) {
            return new Promise<Response>((resolve) => {
              resolveFetch = resolve;
            });
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      await renderSplash();
      const nameInput = await uploadAndGetNameInput();
      const saveButton = screen.getByTestId("resume-name-save-button") as HTMLButtonElement;

      fireEvent.change(nameInput, { target: { value: "In Flight" } });
      fireEvent.click(saveButton);

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saving/i);
      });
      // Same state driving both: the button's own label and disabled-ness
      // track nameSaveState exactly like the status line does, not a
      // second piece of state that could drift from it.
      expect(saveButton.textContent).toMatch(/saving/i);
      // Disabled WHILE this exact in-flight request is outstanding --
      // not a guarantee against every overlapping click. handleNameChange
      // resets nameSaveState to "idle" on every keystroke (so a visitor
      // can correct a rejected name without being stuck), which means
      // typing again during this same in-flight save re-enables the
      // button before the request settles, same as blur already allows
      // on main. Not a regression this ticket introduces or needs to
      // close -- just not claiming more than the disabled attribute
      // actually guarantees here.
      expect(saveButton).toBeDisabled();
      // Not the "nothing to save" reason -- a save already being in
      // flight explains itself via the label, so no redundant reason
      // text renders underneath while it is.
      expect(screen.queryByTestId("resume-name-save-button-reason")).not.toBeInTheDocument();

      await act(async () => {
        resolveFetch(jsonResponse({ name: "In Flight" }));
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saved/i);
      });
    });

    it("shows 'Saved.' alone after a successful save, with no reason line (ticket 5dad9d1)", async () => {
      // Proves the generalised condition is load-bearing: the reason line
      // must not render when nameSaveState !== "idle", because a status
      // line is already on screen. This test fails if nameSaveState is not
      // checked, or if only specific states are excluded on an enumeration
      // list (like the old "!== 'saving' && !== 'error'" approach).
      stubUploadAndNameSave({ name: "Saved Name" });
      await renderSplash();
      const nameInput = await uploadAndGetNameInput();

      fireEvent.change(nameInput, { target: { value: "Saved Name" } });
      fireEvent.click(screen.getByTestId("resume-name-save-button"));

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saved/i);
      });

      // The status line is the explanation; the reason must not appear
      // alongside it, even though hasUnsavedNameChange is false.
      expect(screen.queryByTestId("resume-name-save-button-reason")).not.toBeInTheDocument();
      expect(nameInput.value).toBe("Saved Name");
    });

    it("Enter still saves -- the existing keydown-triggered blur path is untouched by the new button", async () => {
      stubUploadAndNameSave({ name: "Enter Saved" });
      await renderSplash();
      const nameInput = await uploadAndGetNameInput();

      nameInput.focus();
      fireEvent.change(nameInput, { target: { value: "Enter Saved" } });
      fireEvent.keyDown(nameInput, { key: "Enter" });

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saved/i);
      });

      const nameCalls = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          (typeof input === "string" ? input : (input as URL).toString()).includes(
            "/onboarding/resume/name",
          ),
        );
      expect(nameCalls).toHaveLength(1);
      expect(nameInput.value).toBe("Enter Saved");
    });

    it("blur still saves with the button present -- tabbing away commits the edit same as before", async () => {
      stubUploadAndNameSave({ name: "Blurred Save" });
      await renderSplash();
      const nameInput = await uploadAndGetNameInput();

      fireEvent.change(nameInput, { target: { value: "Blurred Save" } });
      fireEvent.blur(nameInput);

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saved/i);
      });

      const nameCalls = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          (typeof input === "string" ? input : (input as URL).toString()).includes(
            "/onboarding/resume/name",
          ),
        );
      expect(nameCalls).toHaveLength(1);
      expect(nameInput.value).toBe("Blurred Save");
    });

    it("does not claim 'No changes to save' next to a failed-save status -- the button stays disabled but gives no reason that contradicts it (review Fix A)", async () => {
      // Non-ok response -- handleNameBlur's `else` branch: reverts
      // resumeName to savedResumeName and sets nameSaveState to "error".
      vi.stubGlobal(
        "fetch",
        vi.fn().mockImplementation((input: RequestInfo | URL) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/onboarding/resume/name")) {
            return Promise.resolve(jsonResponse({ error: "rejected" }, 400));
          }
          return Promise.resolve(new Response(null, { status: 200 }));
        }),
      );

      await renderSplash();
      const nameInput = await uploadAndGetNameInput();
      const saveButton = screen.getByTestId("resume-name-save-button") as HTMLButtonElement;

      fireEvent.change(nameInput, { target: { value: "Will fail" } });
      fireEvent.blur(nameInput);

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/couldn't save/i);
      });

      // The field reverted to "Resume 1" (handleNameBlur's own, unchanged
      // behaviour), so hasUnsavedNameChange is false and the button is
      // still disabled -- there is genuinely nothing different from
      // savedResumeName to send until the user retypes. But it must NOT
      // render the "nothing to save" reason underneath a status line that
      // just said the save failed -- that pairing is the exact
      // contradiction the review flagged (status: "Couldn't save...",
      // reason: "No changes to save.", directly beneath it).
      expect(nameInput.value).toBe("Resume 1");
      expect(saveButton).toBeDisabled();
      expect(screen.queryByTestId("resume-name-save-button-reason")).not.toBeInTheDocument();
    });

    it("a real click -- mousedown, then blur if the browser's default focus move was not prevented, then click, all in the SAME browser task -- saves exactly once, not twice", async () => {
      // fireEvent.click alone (used by the tests above) does not model a
      // real browser click, and neither does calling fireEvent.blur and
      // fireEvent.click as two separate top-level statements: each
      // individual fireEvent call is its own act(), which flushes
      // React's pending state update (nameSaveState -> "saving", which
      // disables the button) to the DOM before the next statement runs --
      // so a SEPARATELY-dispatched click would hit an already-disabled
      // button and never reach handleNameBlur at all, masking the real
      // defect behind a different safety net (the "saving" disabled
      // state) instead of actually exercising the mousedown guard.
      //
      // A real browser dispatches mousedown -> (default: move focus,
      // firing blur) -> mouseup -> click all within ONE task, before
      // React's own batched re-render (and the DOM's disabled attribute)
      // ever commits -- so the click DOES still reach a conceptually
      // "stale" (not-yet-disabled) button. Wrapping all three dispatches
      // in a single outer `act()` reproduces exactly that: React defers
      // its flush until this whole act() call returns, just like a real
      // browser defers its re-render past the end of the click gesture.
      //
      // Proven by mutation: deleting the button's onMouseDown prop in
      // SplashPage.tsx makes mouseDown.defaultPrevented false here, so
      // the manual blur below fires in addition to the click -- sending
      // the PATCH twice (length 2) where this asserts 1.
      stubUploadAndNameSave({ name: "Click Saved" });
      await renderSplash();
      const nameInput = await uploadAndGetNameInput();
      const saveButton = screen.getByTestId("resume-name-save-button") as HTMLButtonElement;

      fireEvent.change(nameInput, { target: { value: "Click Saved" } });

      act(() => {
        const mouseDown = createEvent.mouseDown(saveButton, { bubbles: true, cancelable: true });
        fireEvent(saveButton, mouseDown);
        if (!mouseDown.defaultPrevented) {
          fireEvent.blur(nameInput);
        }
        fireEvent.click(saveButton);
      });

      await waitFor(() => {
        expect(screen.getByTestId("resume-name-save-status").textContent).toMatch(/saved/i);
      });

      const nameCalls = vi
        .mocked(fetch)
        .mock.calls.filter(([input]) =>
          (typeof input === "string" ? input : (input as URL).toString()).includes(
            "/onboarding/resume/name",
          ),
        );
      expect(nameCalls).toHaveLength(1);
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
   * ticket 371974b went further: that generation guard is correct for
   * RENDERING, but it cannot reach a side effect that lives outside React
   * state entirely. CORRECTED (review): an earlier draft of this comment
   * claimed the server decides which upload "sticks" by whichever
   * request IT finishes last -- apps/api/src/resumes/routes.ts says
   * otherwise: POST /onboarding/resume creates a fresh anonymous row and
   * a fresh correlation token on every upload, with nothing shared for
   * two requests to race over server-side. The real race is in the
   * BROWSER -- whichever response's Set-Cookie the browser happens to
   * apply last to its cookie jar is the upload that ends up linked, once
   * sign-in completes. handleFile now also aborts the previous request and
   * waits for it to fully settle before sending the next one (see
   * handleFile's and `uploadQueueRef`'s own comments in SplashPage.tsx),
   * which is what most of the tests below actually exercise -- they
   * assert REQUEST SEQUENCING (when fetch was called, and with which
   * file's bytes), not just the eventual render, because a test that only
   * checks the final DOM state can't tell a correctly serialized sequence
   * of requests from two requests that happened to race and still land in
   * the right order by luck. That's exactly how the old three-pick test
   * here passed even with the generation guard deleted outright -- see
   * the replacement below.
   */
  describe("overlapping resume uploads (ticket dbfdf5a, serialized by 371974b)", () => {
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
     *
     * Deliberately does NOT react to the `AbortSignal` handleFile passes
     * in -- a held-open entry stays open even after its own controller is
     * aborted, exactly the residual risk ticket 371974b names and accepts
     * ("abort() rejects locally... [but does not guarantee] the server
     * stops"): this is what lets a test simulate a request that was
     * nominally aborted but still goes on to settle with a real response,
     * which is precisely the scenario the generation guard (kept
     * alongside the new serialization, not replaced by it) has to keep
     * handling. Tests that want the realistic, spec-compliant shape
     * instead -- an aborted fetch's promise actually rejecting -- do that
     * explicitly via `rejectUpload` with an `AbortError`, below.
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
     * React. Used both for a genuine network-level failure (a dropped
     * connection, not a non-2xx response) and, with an `AbortError`, to
     * simulate the realistic outcome of this component's own abort()
     * call -- see `isAbortError` in SplashPage.tsx.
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

    function uploadCallCount() {
      return vi
        .mocked(fetch)
        .mock.calls.filter(
          ([url, init]) =>
            url === "/api/onboarding/resume" &&
            (init as RequestInit | undefined)?.method === "POST",
        ).length;
    }

    it("aborts A's request and does not issue B's until A's has fully settled -- request sequencing, not just the eventual render (ticket 371974b)", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "a.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      expect(pending[0].file).toBe("a.pdf");
      expect(uploadCallCount()).toBe(1);

      // Capture the actual AbortSignal handleFile passed into A's fetch
      // call (via uploadResume -> api.ts), so the next assertion pins BOTH
      // the `abort()` call below AND the `signal` forwarding in api.ts --
      // delete either one and `signalA` either never flips or doesn't
      // exist to check.
      const [, initA] = vi
        .mocked(fetch)
        .mock.calls.find(
          ([url, init]) =>
            url === "/api/onboarding/resume" &&
            (init as RequestInit | undefined)?.method === "POST",
        ) as [string, RequestInit];
      const signalA = initA.signal as AbortSignal;
      expect(signalA.aborted).toBe(false);

      // B is picked while A is still open. This must abort A's signal
      // SYNCHRONOUSLY -- handleFile's abort() call runs before its first
      // `await`, so no flush is needed to observe it -- but must NOT, by
      // itself, let a second request go out: fix (a)'s second half is
      // exactly this, wait for A's own promise to settle before B's
      // request is sent at all.
      pickFile(input, "b.pdf");

      expect(signalA.aborted).toBe(true);

      // Drain two full MACROTASK turns -- not just a bare microtask --
      // while A is deliberately left unsettled (this stub never reacts to
      // the abort signal, so A's fetch promise stays open until this test
      // explicitly rejects it below). The only thing standing between B's
      // pick and firing its own request is `await previousTurn` in
      // handleFile/uploadQueueRef genuinely waiting on A's promise to
      // settle; weakening that to `await Promise.resolve()` lets B's
      // request slip out within a single microtask, which two macrotask
      // turns gives ample room to surface.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(pending).toHaveLength(1);
      expect(pending[0].file).toBe("a.pdf");
      expect(uploadCallCount()).toBe(1);
      expect(screen.getByTestId("resume-upload-status").textContent).not.toMatch(
        /something went wrong/i,
      );

      // A's request now settles exactly the way a real aborted fetch
      // does -- rejecting locally with AbortError.
      await rejectUpload(
        pending,
        "a.pdf",
        new DOMException("The operation was aborted.", "AbortError"),
      );

      // That abort must not surface as an error either -- it is
      // expected, caused by this component itself, not a failure.
      expect(screen.getByTestId("resume-upload-status").textContent).not.toMatch(
        /something went wrong/i,
      );

      // ONLY NOW should B's request have gone out.
      await waitFor(() => expect(pending).toHaveLength(1));
      expect(pending[0].file).toBe("b.pdf");
      expect(uploadCallCount()).toBe(2);

      await resolveUpload(pending, "b.pdf", 200);

      // B ends up both displayed and (per the request that just actually
      // landed) linked.
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — b\.pdf/i);
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
      expect(screen.getByTestId("resume-name-input")).toBeInTheDocument();
      expect(uploadCallCount()).toBe(2);
    });

    it("carries B's own file bytes on the one request that actually succeeds, never A's (ticket 371974b)", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      const fileA = new File(["A bytes"], "a.pdf", { type: "application/pdf" });
      const fileB = new File(["B bytes"], "b.pdf", { type: "application/pdf" });

      fireEvent.change(input, { target: { files: [fileA] } });
      await waitFor(() => expect(pending).toHaveLength(1));

      fireEvent.change(input, { target: { files: [fileB] } });
      await rejectUpload(
        pending,
        "a.pdf",
        new DOMException("The operation was aborted.", "AbortError"),
      );
      await waitFor(() => expect(pending).toHaveLength(1));

      const uploadCalls = vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => url === "/api/onboarding/resume");
      expect(uploadCalls).toHaveLength(2);
      const [, requestInit] = uploadCalls[1] as [string, RequestInit];
      expect((requestInit.body as FormData).get("resume")).toBe(fileB);

      await resolveUpload(pending, "b.pdf", 200);
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — b\.pdf/i);
    });

    it("drops a stale SUCCESS that arrives for an aborted pick after a newer one has already superseded it -- the residual risk fix (a) accepts, since abort() rejects locally but does not guarantee the server (or an already in-flight response) actually stops (ticket 371974b)", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "a.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));

      // B supersedes A. This stub (unlike a real fetch) does not react
      // to the abort signal at all, so A's held-open promise is
      // completely unaffected by it -- exactly modelling a request whose
      // abort did not actually stop it from eventually completing.
      pickFile(input, "b.pdf");

      // A's request resolves as a genuine SUCCESS, arriving well after B
      // was already picked.
      await resolveUpload(pending, "a.pdf", 200);

      // Must NOT show success for a resume nobody confirmed is "b.pdf"
      // -- A's response describes a pick that is no longer the one on
      // screen, and B's own request has not even been sent yet (it is
      // still queued, per fix (a)'s serialization). If this fails, the
      // generation guard that's supposed to drop A's stale result is
      // gone.
      expect(screen.getByTestId("resume-upload-status").textContent).not.toMatch(/got it/i);
      expect(screen.getByTestId("google-sign-in-cta")).toBeDisabled();

      // B's own request must be the only thing now on the wire.
      await waitFor(() => expect(pending).toHaveLength(1));
      expect(pending[0].file).toBe("b.pdf");

      await resolveUpload(pending, "b.pdf", 200);
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — b\.pdf/i);
    });

    it("drops a stale network FAILURE the same way, via the catch branch's own generation check (ticket 371974b)", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "a.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));

      pickFile(input, "b.pdf");

      // A rejects with a genuine network error (not an abort) arriving
      // late, after B has already superseded it.
      await rejectUpload(pending, "a.pdf", new TypeError("Failed to fetch"));

      expect(screen.getByTestId("resume-upload-status").textContent).not.toMatch(
        /something went wrong/i,
      );

      await waitFor(() => expect(pending).toHaveLength(1));
      expect(pending[0].file).toBe("b.pdf");

      await resolveUpload(pending, "b.pdf", 200);
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — b\.pdf/i);
    });

    /**
     * Residual 2 (ticket 371974b): the three-pick test this replaces
     * (`three overlapping picks resolving out of order end on the
     * last-started file`, from ticket dbfdf5a) asserted three picks and
     * resolved them in an order that still happened to match pick order
     * for the WINNING response -- it passed even with the generation
     * guard deleted outright, because the mock settled the last-picked
     * file last regardless. This version forces a genuinely out-of-order
     * settlement (A -- the FIRST pick -- settles LAST, after both B and
     * C have already been picked) against a gap a naive "just abort the
     * one immediately-previous pick" fix misses entirely: C's single
     * abort() call lands on A (still the active request when C is
     * picked -- B never got the chance to become active, since it was
     * still queued behind A), so B has nothing aborting it. B must
     * recognise, once its own turn in the queue arrives, that a newer
     * pick (C) has already superseded it, and step aside without ever
     * sending its own request -- otherwise B's request has nothing left
     * that will ever abort it, and C's request never gets a turn either.
     */
    it("three rapid picks settling out of order (the FIRST pick's response lands LAST, after both others have been picked) end on the last-started file, with the middle pick's own request never even sent", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "a.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));

      // B is picked while A is still open -- queued, not yet active.
      pickFile(input, "b.pdf");
      // C is picked immediately after, while B is STILL queued behind A
      // -- this is the exact gap described above.
      pickFile(input, "c.pdf");

      // A settles last, chronologically, among the three picks' own
      // start times.
      await resolveUpload(pending, "a.pdf", 404);

      // Only C's request must ever reach the wire -- B's must never be
      // sent at all.
      await waitFor(() => {
        expect(pending).toHaveLength(1);
        expect(pending[0].file).toBe("c.pdf");
      });
      expect(uploadCallCount()).toBe(2);

      await resolveUpload(pending, "c.pdf", 200);

      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/got it — c\.pdf/i);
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
     * Residual 1 (ticket 371974b): an oversized pick must leave a
     * previous SUCCESSFUL upload fully intact -- uploadState, fileName,
     * canSignIn, and the name field all stay exactly as they were -- and
     * show the size error ALONGSIDE it, not instead of it. This replaces
     * the old assertion (from ticket dbfdf5a, before 371974b's review
     * raised this as a residual) that the name field unmounted; it must
     * now stay mounted, because the successful resume it belongs to is
     * never cleared. Decided this way, not the other way, on Nicole's
     * standing position that more information is better and density is
     * not a concern.
     */
    it("an oversized pick leaves a previous successful upload fully intact and shows the size error alongside it, rather than clearing the success (ticket 371974b, residual 1)", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "resume.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      await resolveUpload(pending, "resume.pdf", 200);
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /got it — resume\.pdf/i,
      );

      vi.mocked(fetch).mockClear();
      const oversized = new File([new Uint8Array(11 * 1024 * 1024)], "huge-resume.pdf", {
        type: "application/pdf",
      });
      fireEvent.change(input, { target: { files: [oversized] } });

      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/over 10mb/i);
      });
      // The success message is still there too -- both shown together.
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /got it — resume\.pdf/i,
      );
      expect(fetch).not.toHaveBeenCalled();

      // The previous success is untouched: still the real link, still
      // enabled, still showing the name field for the resume that
      // actually succeeded.
      const cta = screen.getByTestId("google-sign-in-cta");
      expect(cta.tagName).toBe("A");
      expect(cta).toHaveAttribute("href", "/api/auth/google");
      expect(screen.getByTestId("resume-name-input")).toBeInTheDocument();
      expect(screen.getByTestId("resume-upload-dropzone").textContent).toMatch(/resume\.pdf/);
    });

    /**
     * Review fix (ticket 371974b): the oversized-message separator used to
     * check only `uploadState === "success" || "uploading"`, so the ERROR
     * branch got none. Concrete repro this pins: upload a resume, have the
     * server reject it with a 500, then pick an oversized file -- the
     * status paragraph (which is `aria-live="polite"`, so a screen reader
     * hits this too) used to read
     * "Something went wrong. Mind trying again?huge-resume.pdf is over
     * 10MB..." with no space or punctuation between the two sentences.
     * Residual 1's own test above only ever exercises the success +
     * oversized combination; this is the error + oversized one.
     */
    it("separates the error message from the oversized-file message instead of mashing them together (ticket 371974b review fix)", async () => {
      const pending = stubOverlappingUploads();
      await renderSplash();
      const input = screen.getByTestId("resume-upload-input") as HTMLInputElement;

      pickFile(input, "resume.pdf");
      await waitFor(() => expect(pending).toHaveLength(1));
      await resolveUpload(pending, "resume.pdf", 500);
      expect(screen.getByTestId("resume-upload-status").textContent).toMatch(
        /something went wrong/i,
      );

      vi.mocked(fetch).mockClear();
      const oversized = new File([new Uint8Array(11 * 1024 * 1024)], "huge-resume.pdf", {
        type: "application/pdf",
      });
      fireEvent.change(input, { target: { files: [oversized] } });

      await waitFor(() => {
        expect(screen.getByTestId("resume-upload-status").textContent).toMatch(/over 10mb/i);
      });
      const statusText = screen.getByTestId("resume-upload-status").textContent ?? "";
      // Both messages are present...
      expect(statusText).toMatch(/something went wrong\. mind trying again\?/i);
      expect(statusText).toMatch(/huge-resume\.pdf is over 10mb/i);
      // ...and NOT mashed together with no separator between them.
      expect(statusText).not.toMatch(/again\?huge-resume\.pdf/i);
      expect(statusText).toMatch(/again\?\s+huge-resume\.pdf/i);
      expect(fetch).not.toHaveBeenCalled();
    });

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
      // Ticket 371974b, residual 1: the previous success (and its name
      // field) must stay mounted now -- the oversized pick shows
      // alongside it, not instead of it.
      expect(screen.queryByTestId("resume-name-input")).toBeInTheDocument();

      // The rename's response, still held open from before the
      // oversized pick, must resolve without throwing -- whether its own
      // generation check decides to apply or drop it.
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
