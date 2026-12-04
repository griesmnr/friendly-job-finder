import { motion } from "framer-motion";
import { type ChangeEvent, type DragEvent, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { googleSignInUrl, uploadResume } from "@/lib/api";

type UploadState = "idle" | "uploading" | "success" | "error" | "too-large";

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
 * The logged-out splash screen -- the first thing any visitor sees, and now
 * the ONLY way into the app.
 *
 * It used to offer two steps, "upload your resume" then "connect your
 * email", the second of which pointed at a placeholder page. Both of those
 * are gone as a pair of equal CTAs: signing in with Google IS connecting
 * the email account (one consent screen covers identity and Gmail read
 * access), so there is exactly one primary action here.
 *
 * WHY THE RESUME UPLOAD STAYS, AND STAYS PRE-AUTH. The ticket left this as
 * a judgment call, so: it stays, demoted from "Step 1 of 2" to an
 * explicitly optional extra, because
 *
 *  * moving it behind sign-in would mean building new post-auth UI for it,
 *    and the only post-auth page is the dashboard, which this ticket is
 *    explicitly not allowed to change;
 *  * it would not become any more useful there either -- POST
 *    /onboarding/resume is still a stub that persists nothing, so there is
 *    nothing yet to attach to a user account;
 *  * and a low-commitment thing a visitor can do before handing over
 *    mailbox access is worth keeping on a page whose job is to earn that
 *    trust.
 *
 * It is no longer presented as a step on the way in, though, so the page
 * does not read as "do these two things" when only one of them signs you
 * in. The follow-up that belongs in a future ticket: once sign-in is real,
 * move the upload to just after it and actually store the file against the
 * user.
 */
export default function SplashPage() {
  const [uploadState, setUploadState] = useState<UploadState>("idle");
  const [fileName, setFileName] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [signInError] = useState<string | null>(readSignInError);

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
                whileHover={{ scale: 1.03 }}
                whileTap={{ scale: 0.97 }}
                className="inline-block"
              >
                {/*
                  A plain <a>, NOT the client-side <Link>: this has to be a
                  real top-level navigation that leaves this origin for
                  accounts.google.com, via apps/api's redirect. Link would
                  intercept the click and try to route it inside the SPA,
                  which would do nothing at all.
                */}
                <Button asChild size="lg" data-testid="google-sign-in-cta">
                  <a href={googleSignInUrl()}>Sign in with Google</a>
                </Button>
              </motion.div>
              <p className="mt-3 text-xs text-muted-foreground">
                Read-only Gmail access. No posting, no sending, no deleting.
              </p>
            </CardContent>
          </Card>
        </motion.div>

        <motion.div variants={cardVariants} transition={{ duration: 0.4 }}>
          <Card className="flex h-full flex-col">
            <CardHeader>
              <span className="text-sm font-semibold text-muted-foreground">Optional</span>
              <CardTitle>Upload your resume</CardTitle>
              <CardDescription>
                Want me to know your background before you sign in? Drop your resume here and I'll
                use it to match you with roles worth your time.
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
                {uploadState === "success" && `Got it — ${fileName} is in.`}
                {uploadState === "error" && "Something went wrong. Mind trying again?"}
                {uploadState === "too-large" &&
                  `${fileName} is over 10MB — try a smaller file, or a plain-text export of it.`}
              </p>
            </CardContent>
          </Card>
        </motion.div>
      </motion.div>
    </main>
  );
}
