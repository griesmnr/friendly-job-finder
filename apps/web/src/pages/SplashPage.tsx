import { motion } from "framer-motion";
import { type ChangeEvent, type DragEvent, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getSession, googleSignInUrl, uploadResume } from "@/lib/api";
import { navigate } from "@/lib/router";

type UploadState = "idle" | "uploading" | "success" | "error" | "too-large";

/**
 * Whether the onboarding UI should render at all, versus a brief loading
 * placeholder while the mount-time session check (below) is in flight, or
 * a redirect is already underway.
 *
 * Starts "checking", not "show": the acceptance criteria for ticket b2c6b89
 * require that a fully-onboarded signed-in user who lands on "/" never sees
 * this page's onboarding UI, not even briefly. Defaulting to "show" and
 * correcting afterward would render it for at least one frame in a real
 * browser. "checking" stays in effect (never flips to "show") for a visitor
 * who gets redirected -- see checkSession's effect inside the component
 * below -- so the onboarding UI genuinely never mounts for that case; this
 * component just unmounts once App.tsx reacts to the navigate() call.
 */
type SplashGateState = "checking" | "show";

const cardVariants = {
  hidden: { opacity: 0, y: 16 },
  visible: { opacity: 1, y: 0 },
};

// Keep in sync with the bodyLimit on POST /onboarding/resume
// (apps/api/src/app.ts) -- checking client-side first gives a specific,
// honest message instead of a generic "Something went wrong" after a 413
// round-trip, but the server limit is the real enforcement.
const MAX_RESUME_SIZE_BYTES = 10 * 1024 * 1024;

/**
 * Messages for the `?error=` reason apps/api redirects back with when a
 * sign-in does not finish. The keys are the SignInErrorReason union in
 * apps/api/src/auth/config.ts -- a contract between the two apps.
 *
 * Only known reasons are rendered. An unrecognised value falls through to
 * the generic message rather than being echoed onto the page: this value
 * comes from the URL, so printing it would be putting caller-controlled
 * text in front of the user (and the next person to add
 * `dangerouslySetInnerHTML` nearby would make that an XSS).
 */
const SIGN_IN_ERROR_MESSAGES: Record<string, string> = {
  sign_in_cancelled: "No problem — sign in with Google whenever you're ready.",
  sign_in_expired: "That sign-in took too long and expired. Give it another go.",
  email_unverified:
    "Google hasn't verified that email address yet, so it can't be used to sign in. Verify it with Google, then try again.",
  sign_in_failed: "Something went wrong signing you in. Mind trying again?",
  // apps/api's GET /auth/google redirects here with this reason when it
  // receives no valid resume correlation cookie (ticket 95e99a7) -- the
  // server-side half of the same gate this page enforces by disabling its
  // own "Sign in with Google" button below. Reachable in practice only by
  // outrunning or bypassing that disabled state (a stale tab, a direct
  // navigation, an expired upload cookie), not through ordinary use.
  resume_required: "Upload your resume first, then sign in with Google.",
};

const GENERIC_SIGN_IN_ERROR = SIGN_IN_ERROR_MESSAGES.sign_in_failed;

/**
 * Reads the sign-in error reason out of the current URL, once, at mount.
 *
 * Deliberately not reactive: this parameter only ever arrives via a
 * full-page redirect from apps/api's OAuth callback, so there is no
 * in-app navigation that could change it while the page is mounted.
 */
function readSignInError(): string | null {
  const reason = new URLSearchParams(window.location.search).get("error");
  if (reason === null || reason === "") {
    return null;
  }
  return SIGN_IN_ERROR_MESSAGES[reason] ?? GENERIC_SIGN_IN_ERROR;
}

/**
 * The logged-out splash screen -- the first thing any visitor sees, and the
 * ONLY way into the app.
 *
 * It used to offer two steps, "upload your resume" then "connect your
 * email", the second of which pointed at a placeholder page. Both of those
 * are gone as a pair of equal CTAs: signing in with Google IS connecting
 * the email account (one consent screen covers identity and Gmail read
 * access).
 *
 * RESUME UPLOAD IS REQUIRED, AND COMES FIRST (ticket 95e99a7). This
 * reverses an earlier call made before real sign-in existed, which left
 * the upload as a dismissible, optional extra. Nicole's own live testing
 * settled both the "required" question (she reached the dashboard having
 * never uploaded a resume -- "you need to have both things before you
 * redirect them") and the ORDER question, in that order, then corrected
 * the order itself in a follow-up: resume upload belongs BEFORE sign-in,
 * not after, because asking a visitor for a low-stakes thing (a file)
 * before a high-stakes one (mailbox access) is better onboarding
 * psychology -- the exact reasoning this component already carried in its
 * very first version, below, before it was a requirement. "Sign in with
 * Google" is disabled (a real `disabled` button, not a styled-to-look-
 * disabled link) until `uploadState === "success"`.
 *
 * THIS DISABLED BUTTON IS NOT THE ENFORCEMENT. It is the UX reflection of
 * one: apps/api's GET /auth/google independently refuses to start a
 * sign-in without a valid resume correlation cookie (see that route's
 * comment in apps/api/src/auth/routes.ts), regardless of what this
 * component renders -- a disabled attribute stops nothing for a caller
 * that skips the browser (curl, a stale tab, dev tools). If the server
 * ever does reject one anyway, SIGN_IN_ERROR_MESSAGES.resume_required is
 * what explains it back to whoever got redirected here.
 *
 * The resume itself is genuinely stored now (apps/api/src/resumes/
 * routes.ts), anonymously, and linked to the real user inside the Google
 * OAuth callback once sign-in completes -- see that module and
 * src/db/queries.ts's linkResumeToUser for the mechanism. No UI exists
 * here to re-view or replace an already-uploaded resume; that's out of
 * this ticket's scope.
 *
 * SESSION-CHECK-ON-MOUNT (ticket b2c6b89). This page used to render its
 * onboarding UI unconditionally, with no idea whether the visitor was
 * already fully signed in -- so a returning user with a resume on file and
 * search preferences already saved who navigated back to "/" (a bookmark,
 * a stale tab, clicking a logo) just saw the onboarding pitch again instead
 * of landing back on their own dashboard. On mount, this component now
 * calls getSession() (apps/web/src/lib/api.ts) and runs the SAME decision
 * tree apps/api's Google OAuth callback runs right after a fresh sign-in
 * (apps/api/src/auth/routes.ts):
 *
 *   - not signed in                   -> render this page
 *   - signed in, no resume linked yet -> render this page
 *   - signed in, resume linked        -> navigate to "/dashboard"
 *
 * Ticket 5c0fd31 removed a third branch that used to send a signed-in,
 * resume-linked user straight to "/preferences" whenever they had never
 * saved search preferences (ticket b2c6b89's original behavior). That
 * fork is gone: every signed-in, resume-linked visitor lands on
 * "/dashboard" now, whether or not they have saved preferences --
 * DashboardPage's own EmptyState is the first-time user's entry point
 * instead (see that page's EmptyState doc comment).
 *
 * The navigate() call passes { replace: true } -- same reasoning as
 * DashboardPage's own redirect: this is a redirect the visitor did not ask
 * for, so it must not leave "/" sitting in history for Back to bounce off
 * of again.
 */
/**
 * The name every resume uploaded through this page gets, read-only. Epic
 * 2876bb5 decision 2 was REVISED after an editable, filename-prefilled
 * version of this field was built and rejected on review: saving an edit
 * pre-auth had no way to avoid re-uploading the whole file (there is no
 * session yet for an unauthenticated rename route), which cost the user
 * a full re-upload over their own connection just to fix a typo. Nicole's
 * resolution: no filename inference, no pre-auth editing at all -- "just
 * call it resume 1 and make them, or give them the option to rename."
 * Renaming now lives entirely in child E's preferences flow (ticket
 * 7dff538, PATCH /resumes/:id), which has a session.
 *
 * Hardcoded rather than read from the server's response for the same
 * reason the server itself no longer derives anything here: this page IS
 * always the first, pre-auth upload (a resume row is inserted with
 * `user_id` NULL and only linked to a user later, in the OAuth callback,
 * so "which number is this" is otherwise unanswerable at this point) --
 * see apps/api/src/resumes/routes.ts's own DEFAULT_FIRST_RESUME_NAME,
 * which this literal must keep matching.
 */
const DEFAULT_FIRST_RESUME_NAME = "Resume 1";

export default function SplashPage() {
  const [uploadState, setUploadState] = useState<UploadState>("idle");
  const [fileName, setFileName] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [signInError] = useState<string | null>(readSignInError);
  const [gateState, setGateState] = useState<SplashGateState>("checking");

  // Runs once, on mount, before anything below is ever shown -- see
  // SplashGateState's comment and the module comment above for why this
  // starts "checking" rather than defaulting to "show" and correcting
  // itself afterward.
  useEffect(() => {
    let cancelled = false;

    async function checkSession() {
      // getSession() itself never rejects (see its doc comment in
      // lib/api.ts); this try/catch is the same second line of defense
      // DashboardPage already takes around that same guarantee, in case a
      // future edit breaks it -- a surprise rejection here must fall back
      // to showing onboarding, not leave the page stuck on "checking"
      // forever.
      try {
        const result = await getSession();
        if (cancelled) return;

        if (!result.ok) {
          setGateState("show");
          return;
        }

        // Optional-chained on `.data` itself, not just its fields: a 200
        // with a literal JSON `null` body is a real response the server
        // can send and parses to a JS `null`, not an object (see
        // DashboardPage's getSession() handling for the same guard).
        const hasResume = result.data?.hasResume === true;
        if (!hasResume) {
          // Not signed in (result.ok was already handled above) or signed
          // in with no resume linked yet -- either way, the existing
          // onboarding UI is the right thing to show, unchanged.
          setGateState("show");
          return;
        }

        // Ticket 5c0fd31: always the dashboard now, regardless of whether
        // this user has ever saved search preferences. Used to fork on
        // `preferencesConfigured` and send a never-configured user to
        // "/preferences" instead (ticket b2c6b89) -- Nicole's own read of
        // that flow was that anyone reaching here IS a first-time user from
        // the dashboard's point of view, and should see the dashboard
        // itself, visibly empty, rather than be routed around it.
        // DashboardPage's EmptyState (apps/web/src/pages/DashboardPage.tsx,
        // unchanged by this ticket) is the first-time entry point instead:
        // it already renders for applications.length === 0 and links to
        // "/preferences" via its own "Tell me what you're looking for" CTA.
        //
        // Deliberately does NOT call setGateState("show") on this path:
        // staying on "checking" keeps rendering the loading placeholder
        // below until App.tsx reacts to this navigate() call and swaps to
        // another page, so the onboarding UI never mounts for a visitor
        // who is being sent onward.
        navigate("/dashboard", { replace: true });
      } catch {
        if (!cancelled) setGateState("show");
      }
    }

    checkSession();

    return () => {
      cancelled = true;
    };
  }, []);

  // The gate this page enforces visually -- see the module comment above
  // for why the real enforcement lives server-side instead.
  const canSignIn = uploadState === "success";

  if (gateState === "checking") {
    // Deliberately bare, matching DashboardPage's own initial loading
    // state (ticket 6fd665c) -- this is either a brief fetch-in-flight
    // moment or about to be replaced entirely by navigate() above, so it
    // is not worth its own illustrated state.
    return (
      <main className="flex min-h-screen items-center justify-center bg-background text-foreground">
        <output className="text-sm text-muted-foreground">Loading...</output>
      </main>
    );
  }

  // Shared by both the click-to-browse path (handleFileChange, via the
  // hidden <input>) and the drag-and-drop path (handleDrop) so the
  // validation/upload behavior -- and the UI states it produces -- can't
  // drift between the two.
  async function handleFile(file: File) {
    setFileName(file.name);

    if (file.size > MAX_RESUME_SIZE_BYTES) {
      setUploadState("too-large");
      return;
    }

    setUploadState("uploading");

    try {
      const result = await uploadResume(file);
      setUploadState(result.ok ? "success" : "error");
    } catch {
      setUploadState("error");
    }
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const input = event.target;
    const file = input.files?.[0];
    if (!file) return;

    // Browsers only fire "change" when the input's value actually changes,
    // so re-selecting the exact same file (e.g. retrying after an error)
    // would otherwise silently do nothing. Clearing it here means the next
    // pick -- even of the same file -- fires change again.
    input.value = "";

    await handleFile(file);
  }

  function handleDragOver(event: DragEvent<HTMLLabelElement>) {
    // Required to allow a drop to register at all, and to stop the
    // browser's default "navigate to the dropped file" behavior.
    event.preventDefault();
    setIsDragOver(true);
  }

  function handleDragLeave(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();

    // dragleave bubbles from the label's own child <span>s, so moving the
    // cursor from the label's padding onto its inner text fires this even
    // though the pointer never actually left the drop zone. Only clear the
    // highlight when the cursor's new target is truly outside the zone --
    // otherwise the highlight flickers on every pixel of internal movement.
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;

    setIsDragOver(false);
  }

  async function handleDrop(event: DragEvent<HTMLLabelElement>) {
    event.preventDefault();
    setIsDragOver(false);

    // If multiple files are dropped at once, take only the first and
    // ignore the rest -- this mirrors the click-to-browse <input> (which
    // isn't `multiple`) rather than silently uploading several or
    // requiring extra multi-file UI the product doesn't need yet.
    const file = event.dataTransfer.files?.[0];
    if (!file) return;

    await handleFile(file);
  }

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-10 bg-background px-4 py-16 text-foreground">
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5 }}
        className="max-w-xl text-center"
      >
        <h1 className="text-4xl font-bold tracking-tight sm:text-5xl">
          Hi — I'm here to help you find a job.
        </h1>
        <p className="mt-4 text-lg text-muted-foreground">
          I'll keep track of every application for you, from first click to final offer — reading
          the replies as they land so you never have to log anything by hand.
        </p>
      </motion.div>

      {/*
        An <output>, not a <p role="status">: output's implicit ARIA role
        IS "status", so assistive tech announces it politely without the
        explicit role attribute (and Biome's a11y/useSemanticElements rule
        asks for exactly this). Rendered only when there is something to
        say, so it is never an empty announced region.
      */}
      {signInError !== null && (
        <output
          data-testid="sign-in-error"
          className="block max-w-md rounded-md border border-border bg-muted px-4 py-3 text-center text-sm"
        >
          {signInError}
        </output>
      )}

      <motion.div
        initial="hidden"
        animate="visible"
        variants={{
          hidden: {},
          visible: { transition: { staggerChildren: 0.15, delayChildren: 0.35 } },
        }}
        className="flex w-full max-w-xl flex-col gap-6"
      >
        {/*
          Resume upload comes FIRST, visually and in document order -- see
          this component's module comment for why (ticket 95e99a7): ask for
          the low-stakes thing before the high-stakes one.
        */}
        <motion.div variants={cardVariants} transition={{ duration: 0.4 }}>
          <Card className="flex h-full flex-col">
            <CardHeader>
              <CardTitle>Upload your resume</CardTitle>
              <CardDescription>
                So I can match you to roles worth your time. Nothing goes out without your say-so.
              </CardDescription>
            </CardHeader>
            <CardContent className="mt-auto">
              <label
                htmlFor="resume-upload"
                data-testid="resume-upload-dropzone"
                data-drag-over={isDragOver}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed px-4 py-8 text-center transition-colors hover:border-primary hover:bg-muted ${
                  isDragOver ? "border-primary bg-muted" : "border-border"
                }`}
              >
                <span className="text-sm font-medium">
                  {fileName ?? "Click to choose a file, or drag one here"}
                </span>
                <span className="text-xs text-muted-foreground">PDF, DOC, or DOCX, up to 10MB</span>
              </label>
              <input
                id="resume-upload"
                data-testid="resume-upload-input"
                type="file"
                accept=".pdf,.doc,.docx"
                className="sr-only"
                onChange={handleFileChange}
              />
              <p
                data-testid="resume-upload-status"
                className="mt-3 min-h-5 text-sm"
                aria-live="polite"
              >
                {uploadState === "uploading" && "Uploading..."}
                {uploadState === "success" &&
                  `Got it — ${fileName} is in. You can add more resumes later.`}
                {uploadState === "error" && "Something went wrong. Mind trying again?"}
                {uploadState === "too-large" &&
                  `${fileName} is over 10MB — try a smaller file, or a plain-text export of it.`}
              </p>

              {/*
                Epic 2876bb5 decision 2, REVISED 2026-12-09: no filename
                inference, no pre-auth editing -- just a read-only label
                naming what this upload is called. Rendered only in the
                success state -- there is nothing to name before a file
                has actually been stored, and this is exactly the "add
                more resumes later" cue's own moment, not the pre-upload
                card the rest of this component keeps as short as Nicole
                asked for. Renaming (child E, PATCH /resumes/:id) happens
                later, with a session, in the preferences flow -- not here.
              */}
              {uploadState === "success" && (
                <p className="mt-3 text-xs text-muted-foreground">
                  Saved as{" "}
                  <span data-testid="resume-name-display" className="font-medium text-foreground">
                    {DEFAULT_FIRST_RESUME_NAME}
                  </span>
                  .
                </p>
              )}
            </CardContent>
          </Card>
        </motion.div>

        <motion.div variants={cardVariants} transition={{ duration: 0.4 }}>
          <Card className="flex h-full flex-col">
            <CardHeader>
              <CardTitle>Sign in with Google</CardTitle>
              <CardDescription>
                One step: signing in with your Google account is also what lets me watch for
                rejections, interview requests and offers in your Gmail. I only ever read — never
                send, never delete — and you can disconnect whenever you like.
              </CardDescription>
            </CardHeader>
            <CardContent className="mt-auto">
              <motion.div
                whileHover={canSignIn ? { scale: 1.03 } : undefined}
                whileTap={canSignIn ? { scale: 0.97 } : undefined}
                className="inline-block"
              >
                {canSignIn ? (
                  // A plain <a>, NOT the client-side <Link>: this has to be a
                  // real top-level navigation that leaves this origin for
                  // accounts.google.com, via apps/api's redirect. Link would
                  // intercept the click and try to route it inside the SPA,
                  // which would do nothing at all.
                  <Button asChild size="lg" data-testid="google-sign-in-cta">
                    <a href={googleSignInUrl()}>Sign in with Google</a>
                  </Button>
                ) : (
                  // A real <button disabled>, not a styled-to-look-disabled
                  // <a> -- see the module comment above for why this has to
                  // be the real thing (no href to navigate to, actually
                  // inert) rather than a cosmetic approximation. Same
                  // data-testid either way, so a test (or a screen reader
                  // user re-querying after upload) finds the same control
                  // in both states.
                  <Button
                    size="lg"
                    type="button"
                    disabled
                    data-testid="google-sign-in-cta"
                    aria-describedby="google-sign-in-hint"
                  >
                    Sign in with Google
                  </Button>
                )}
              </motion.div>
              {!canSignIn && (
                <p id="google-sign-in-hint" className="mt-3 text-xs text-muted-foreground">
                  Add a resume above first — it only takes a second.
                </p>
              )}
              <p className="mt-3 text-xs text-muted-foreground">
                Read-only Gmail access. No posting, no sending, no deleting.
              </p>
            </CardContent>
          </Card>
        </motion.div>
      </motion.div>
    </main>
  );
}
