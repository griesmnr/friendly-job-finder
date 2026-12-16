import { RESUME_FORMAT_HINT } from "@friendly-job-finder/shared";
import { motion } from "framer-motion";
import {
  type ChangeEvent,
  type DragEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getSession, googleSignInUrl, updateOnboardingResumeName, uploadResume } from "@/lib/api";
import { navigate } from "@/lib/router";

/** The visible state of the editable resume-name field's save-on-blur (ticket 5069124). */
type NameSaveState = "idle" | "saving" | "saved" | "error";

type UploadState = "idle" | "uploading" | "success" | "error";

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
 * True for the specific rejection `fetch` produces when the request it was
 * given an `AbortSignal` for gets `.abort()`ed (ticket 371974b) -- NOT for
 * every rejection. A real network failure (a dropped connection, a DNS
 * error) rejects with a different `name` and must still fall through to
 * the error state, so this checks the name specifically rather than
 * treating every catch as a cancellation.
 *
 * Checked structurally (name on an object), not via `instanceof
 * DOMException`: that constructor's relationship to `Error` isn't
 * consistent across every environment this code runs in (a real browser's
 * `fetch` vs. Node's `undici` in tests), but every spec-compliant abort
 * rejection -- in both -- carries `name === "AbortError"`.
 *
 * RECAPTIONED (review): this used to claim the branch below that reads
 * this function's result is what stops a superseded pick's abort from
 * flashing "error" -- overstated. handleFile only ever calls `.abort()`
 * AFTER bumping `requestGenerationRef`, so by the time an AbortError
 * reaches the catch block, `requestGenerationRef.current` has already
 * moved past `requestId` -- the generation check immediately below this
 * one in handleFile would drop the exact same response identically, abort
 * or not. This check is defense-in-depth, not the thing actually doing
 * the work: it returns one step earlier for the abort case specifically,
 * which matters only if a future edit ever reorders the two checks or
 * adds a path that aborts before bumping the generation. Kept for that
 * reason, not because deleting it currently breaks anything observable.
 */
function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: unknown }).name === "AbortError"
  );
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
 * The name every resume uploaded through this page gets BY DEFAULT.
 * Ticket 5069124 (epic 2876bb5 decision 2's SECOND revision) made this
 * field editable again, after an earlier editable, filename-prefilled
 * version was built and rejected on review: at the time, saving an edit
 * pre-auth had no way to avoid re-uploading the whole file, which cost
 * the user a full re-upload over their own connection just to fix a typo.
 * That constraint is gone now that apps/api exposes
 * `PATCH /onboarding/resume/name`, a pre-auth, cookie-authenticated,
 * name-only update (see that route's doc comment in
 * apps/api/src/resumes/routes.ts) -- so the upload-on-pick flow below is
 * UNCHANGED (no extra click, no staged name-before-upload step Nicole
 * already objected to), and only what happens AFTER a successful upload
 * changed: the assigned name is shown in an editable field instead of a
 * read-only one, saved through that route on blur.
 *
 * Still hardcoded rather than read from the upload response (which stays
 * `{ status: "received" }`, unchanged by this ticket): this page never
 * sends an explicit `name` field on upload, and apps/api's own default
 * for an omitted one is this exact literal -- see
 * apps/api/src/resumes/routes.ts's DEFAULT_FIRST_RESUME_NAME, which this
 * one must keep matching. It is the correct PREFILL value precisely
 * because it is what the server actually stored.
 */
const DEFAULT_FIRST_RESUME_NAME = "Resume 1";

export default function SplashPage() {
  const [uploadState, setUploadState] = useState<UploadState>("idle");
  const [fileName, setFileName] = useState<string | null>(null);
  // The filename from the MOST RECENT pick that the client-side size check
  // rejected, or null if the current pick (if any) was not rejected for
  // size. Deliberately separate from `uploadState`/`fileName` above
  // (ticket 371974b, residual 1): an oversized pick must not erase a
  // previous SUCCESSFUL upload -- see the size check in handleFile and the
  // status paragraph below, which render the success message and this one
  // side by side rather than one replacing the other. "More information is
  // better" (Nicole's standing position on density) argues for keeping the
  // success visible rather than silently losing it to a mis-click.
  const [oversizedFileName, setOversizedFileName] = useState<string | null>(null);
  // The server's own reason for refusing the most recent upload, when it
  // gave one (ticket 87295d9) -- today that means the .docx gate: a PDF,
  // a renamed PDF, a zero-byte file. Null for a failure the server did not
  // explain (a 500, a dropped connection), which still gets the generic
  // "something went wrong" line below.
  //
  // WHY THIS EXISTS AT ALL: this page is the app's pre-auth surface, so a
  // refusal here is a brand-new visitor's first interaction. Telling them
  // "Something went wrong. Mind trying again?" about a PDF that can never
  // be accepted is both untrue and an invitation to retry the one thing
  // guaranteed to fail again -- the same misleading-retry bug the 0c56e1f
  // review already found on the over-10MB path (see PreferencesPage's 413
  // branch). The `accept=".docx"` attribute on the input below is only a
  // hint a user bypasses by dragging a file in; this message is what they
  // read when they do.
  const [uploadErrorMessage, setUploadErrorMessage] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [signInError] = useState<string | null>(readSignInError);
  const [gateState, setGateState] = useState<SplashGateState>("checking");

  // The resume's reference label (ticket 5069124) -- NOT the uploaded
  // file's own name (that's `fileName` above). `resumeName` is the live
  // value of the editable input; `savedResumeName` is the last value this
  // component knows the server actually has, i.e. what a blur handler
  // diffs against to decide whether there's anything worth sending. Both
  // start at the same default the server itself assigns on an upload with
  // no explicit `name` field (which this page never sends) -- see
  // DEFAULT_FIRST_RESUME_NAME's own comment.
  const [resumeName, setResumeName] = useState(DEFAULT_FIRST_RESUME_NAME);
  const [savedResumeName, setSavedResumeName] = useState(DEFAULT_FIRST_RESUME_NAME);
  const [nameSaveState, setNameSaveState] = useState<NameSaveState>("idle");

  // A monotonically increasing generation, bumped by EVERY new upload
  // (handleFile) and every new name-save request (handleNameBlur) that
  // actually fires. Ticket 5069124's review (Fix 2) found that
  // handleNameBlur didn't guard against its own request resolving out of
  // order: picking a different file while a rename PATCH was still in
  // flight let that PATCH's stale response overwrite the NEW upload's
  // name with the OLD one (and mark it "Saved.", though the database
  // never held that value for the new row); two overlapping blurs could
  // do the same to each other regardless of upload. handleNameBlur below
  // captures the generation at the moment it starts and re-checks it
  // against this ref right after awaiting -- if a NEWER request has
  // started in the meantime (another blur's save, or a new upload),
  // this one's result describes an edit that is no longer the one on
  // screen, and is dropped rather than applied.
  //
  // handleFile bumps this ref too, for the same reason handleNameBlur
  // does: invalidating any rename PATCH still in flight from a previous
  // upload. Ticket dbfdf5a found that handleFile itself was not doing
  // the other half of the pattern -- it bumped but never captured the
  // generation to recheck after its own await, so two overlapping
  // uploads (pick file A, then file B before A's response lands) could
  // let A's stale success/failure overwrite what B's upload had just
  // set in `uploadState`/`fileName`. That race predated this ticket and
  // is identical on main; dbfdf5a closed it by making handleFile
  // capture-and-recheck around uploadResume exactly as handleNameBlur
  // already did. So, as of dbfdf5a, every async flow that touches this
  // ref -- both handleFile and handleNameBlur -- re-checks its captured
  // generation after awaiting and drops a response that lost the race.
  //
  // A ref, not state: it must be readable synchronously from inside an
  // in-flight async callback without triggering (or waiting on) a
  // re-render.
  const requestGenerationRef = useRef(0);

  // ticket 371974b. The generation counter above is correct for RENDERING
  // -- it stops a stale response from painting over a newer one -- but it
  // cannot stop a side effect that lives outside React state.
  //
  // CORRECTED (review): an earlier draft of this comment, and of the test
  // file's own header, claimed the server resolves which upload "sticks"
  // by whichever request IT finishes last -- that is not how
  // apps/api/src/resumes/routes.ts actually works, and the reviewer
  // caught it by reading that file rather than trusting this comment.
  // POST /onboarding/resume creates a FRESH anonymous row and a FRESH,
  // random correlation token on EVERY upload, unconditionally -- there is
  // no shared row for two requests to race over, and nothing server-side
  // is ever overwritten by a later request. What actually decides which
  // upload gets linked, once sign-in completes, is which response's
  // Set-Cookie the BROWSER happens to apply last to its own cookie jar --
  // a client-side race, not a server-side one. Picking resume A then
  // quickly picking resume B could show B on screen while A's response
  // (and its Set-Cookie) simply arrives at the browser after B's does,
  // leaving the cookie -- and so the eventual account link -- pointing at
  // A's row, not B's: a wrong-data bug, not a flicker.
  //
  // The fix is to never let two upload requests be in flight at once:
  // every pick aborts whatever request is currently on the wire
  // (`activeUploadControllerRef` below) and then, before firing its own
  // request, waits for that aborted request to fully settle. That wait is
  // `uploadQueueRef`, a strict FIFO chain -- NOT just "await the one
  // immediately-previous request" -- because a plain previous-request ref
  // has a gap: if a THIRD pick arrives while the second is still waiting
  // on the first's abort, the second hasn't registered itself as "active"
  // yet, so the third's abort() call lands on the first again, not the
  // second, and the second goes on to fire its own request with nothing
  // left that will ever abort it. Chaining each pick's turn onto the
  // previous one's, and having a pick check -- after its turn in the
  // queue arrives -- whether an even newer pick has superseded it in the
  // meantime (via `requestGenerationRef`, reused for this rather than
  // adding a third ref), closes that gap: a superseded pick that's still
  // queued is skipped entirely and never fires a request for anyone to
  // abort.
  //
  // This closes the wrong-link race above completely, not just narrows
  // it: B's own fetch is never even SENT until A's fetch promise has
  // settled (resolved OR rejected), so by the time B's request reaches
  // the wire, A's request can no longer deliver a response -- there is no
  // Set-Cookie from A left for the browser to apply after B's. B's cookie
  // is always the one that lands last.
  //
  // `AbortController.abort()` itself only guarantees the LOCAL fetch
  // promise rejects -- it does not wait for, or guarantee, that the
  // server stops processing the request it already received, so A's
  // upload can still run to completion server-side (apps/api has no
  // cancellation of its own) and insert A's anonymous row even though no
  // browser cookie jar will ever point at it again. That -- an ORPHAN
  // PENDING ROW under a correlation token nothing references any more --
  // is the full extent of the residual risk this ticket accepts, and it
  // is a strictly smaller gap than the wrong-link race above: it costs a
  // dead row, never a wrong account link. apps/api/src/resumes/
  // routes.ts's own comment on createAnonymousResumeUpload already
  // accepts this identical shape of gap for "uploaded, then never signed
  // in" -- this is not a new category of risk, just a new way to reach
  // the same one.
  //
  // (The `fjf_resume_token` cookie itself is written by the browser when
  // a response's headers arrive -- outside React's control, and outside
  // this component entirely. Before this ticket's serialization existed,
  // two genuinely successful uploads resolving out of arrival order could
  // leave that cookie pointing at a row this page never displayed; the
  // FIFO queue above closes that race by construction, per the paragraph
  // right above this one.)
  //
  // No unbounded hang: the fetch spec guarantees `abort()` rejects the
  // aborted request's promise promptly and LOCALLY -- it does not wait on
  // any network round trip -- so a pick waiting in this queue is only
  // ever blocked on a local promise settling, never on the server. The
  // one request that is NOT behind an abort (whichever pick is currently
  // actually running) has no client-side timeout, same as before this
  // ticket; that's a pre-existing, separate concern (an unresponsive
  // server leaves that one upload's own "Uploading..." state showing
  // indefinitely) and is not newly introduced by this queue -- and even
  // that pick can itself be aborted by a still-newer one, same as any
  // other.
  const activeUploadControllerRef = useRef<AbortController | null>(null);
  const uploadQueueRef = useRef<Promise<void>>(Promise.resolve());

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

  // Drives the Save button added by ticket dba7bb4, right beside the
  // resume-name input. Deliberately mirrors the exact no-op condition
  // handleNameBlur already uses (trimmed-empty, or unchanged from
  // savedResumeName) rather than inventing a second notion of "nothing to
  // save" -- the two must agree, or a button that looks clickable could
  // fire a request handleNameBlur would have silently skipped, and vice
  // versa.
  const trimmedResumeName = resumeName.trim();
  const hasUnsavedNameChange = trimmedResumeName !== "" && trimmedResumeName !== savedResumeName;
  // Chosen behaviour for "nothing to save" (ticket dba7bb4): DISABLED,
  // not enabled-and-harmless. handleNameBlur already no-ops in this same
  // case, so an enabled button would either have to duplicate that no-op
  // (pointless click) or fire a request the field's own blur path
  // wouldn't -- disabling keeps the button and the field making the same
  // promise. Ticket 4c74773 made "say why" a house rule for any disabled
  // Save button rather than a silent grey-out, so nameSaveButtonReason
  // below is rendered whenever this is why the button is disabled (not
  // for the separate "a save is already in flight" case, which the
  // "Saving..." label already explains -- NOR for a just-failed save:
  // handleNameBlur's catch/else branch reverts resumeName to
  // savedResumeName on failure, making hasUnsavedNameChange false for a
  // reason that has nothing to do with "nothing to save". Without this
  // exclusion (review finding, Fix A) the button would sit there
  // claiming "No changes to save." directly beneath a status line
  // saying the save just failed -- a contradiction, and exactly the
  // moment the retry affordance this ticket exists to add would most
  // be wanted. The button stays disabled either way (there genuinely
  // is nothing different from savedResumeName to send until the user
  // retypes), but it no longer states the WRONG reason why.
  const isNameSaveButtonDisabled = nameSaveState === "saving" || !hasUnsavedNameChange;
  const nameSaveButtonReason =
    !hasUnsavedNameChange && nameSaveState !== "saving" && nameSaveState !== "error"
      ? trimmedResumeName === ""
        ? "Name can't be empty."
        : "No changes to save."
      : null;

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
    // The size check runs BEFORE anything below -- including the
    // generation bump -- which is deliberate (unchanged from dbfdf5a):
    // nothing has been uploaded, so there is no new generation to bump to
    // and no request to serialize against. Ticket 371974b, residual 1:
    // this must NOT touch `uploadState`/`fileName` at all, so a previous
    // successful upload stays fully intact and on screen -- see
    // `oversizedFileName`'s own comment above for why (decided: more
    // information is better than silently losing a success to a mis-click).
    //
    // STATED EXPLICITLY (review): this also means `fileName` -- and so the
    // dropzone's own label -- no longer updates for an oversized pick made
    // from IDLE, with no previous upload to protect. On main (before this
    // ticket), `setFileName` ran before this check, so the dropzone label
    // named the rejected file even though nothing was accepted. This
    // ticket's `setFileName` call moved below the check (next statement),
    // changing that: the dropzone label now stays on its placeholder text
    // for an oversized pick from idle, same as for one that lands on top
    // of a previous success. Kept this way, deliberately, rather than
    // special-cased back to the old behavior for idle only: the dropzone
    // label's job is to say what's currently ACCEPTED, and the oversized
    // message right below it already names the rejected file -- so
    // conflating the two in the same label buys nothing and risks reading
    // as "this file was accepted" at a glance. See the sibling test for
    // this exact case.
    if (file.size > MAX_RESUME_SIZE_BYTES) {
      setOversizedFileName(file.name);
      return;
    }
    setOversizedFileName(null);

    setFileName(file.name);
    setUploadState("uploading");
    // A new pick supersedes the previous pick's refusal reason: it was
    // about a different file, and leaving it up while this one uploads
    // would read as this file having been refused too.
    setUploadErrorMessage(null);

    // Bump the shared request generation FIRST, before touching anything
    // else, and capture the new value in the same expression (ticket
    // dbfdf5a) -- exactly as handleNameBlur below does. Bumping invalidates
    // a rename PATCH that's still in flight from a PREVIOUS upload (ticket
    // 5069124 review, Fix 2). Ticket 371974b also reuses this same value as
    // the identity this pick is tracked under in the serialization queue
    // below (see `activeUploadControllerRef`/`uploadQueueRef`'s comment) --
    // one ref, not two, doing double duty: "is this pick stale" is the same
    // question whether it's asked of a queued pick or of a settled
    // response.
    const requestId = ++requestGenerationRef.current;

    // Abort whatever upload request is actually on the wire right now, if
    // any (ticket 371974b). This alone only stops THIS component from
    // waiting on that request -- it does not by itself stop a second
    // request from being sent while the first is still being processed by
    // the server. Joining the queue below is what actually prevents that.
    activeUploadControllerRef.current?.abort();

    // Join the serialization queue: this pick's own network request does
    // not start until every earlier-queued pick has both been given the
    // chance to abort and fully settled (see the long comment on
    // `uploadQueueRef` above for why a strict FIFO chain, not just "await
    // the one immediately-previous request", is required).
    const previousTurn = uploadQueueRef.current;
    let finishThisTurn = () => {};
    uploadQueueRef.current = new Promise<void>((resolve) => {
      finishThisTurn = resolve;
    });

    try {
      await previousTurn;

      // A still-newer pick may have arrived while this one was waiting
      // its turn above -- in which case THIS pick was never the one that
      // got to fire a request (whoever superseded it already aborted
      // whichever pick WAS active, and will go through this same check
      // once its own turn comes). Stepping aside here, rather than firing
      // a request anyway, is what closes the gap described in
      // `uploadQueueRef`'s comment: a request nobody will ever abort.
      if (requestGenerationRef.current !== requestId) {
        return;
      }

      // A fresh upload gets a fresh pending row and a fresh cookie (see
      // PATCH /onboarding/resume/name's own doc comment on that), so any
      // in-progress edit of a PREVIOUS upload's name -- e.g. the visitor
      // picked a different file after already renaming the first one --
      // must not carry over onto this one. Reset back to the server's own
      // default before this upload's outcome is even known; the success
      // branch below has nothing further to do here since this page never
      // sends an explicit `name`, so the default IS what gets stored.
      setResumeName(DEFAULT_FIRST_RESUME_NAME);
      setSavedResumeName(DEFAULT_FIRST_RESUME_NAME);
      setNameSaveState("idle");

      const controller = new AbortController();
      activeUploadControllerRef.current = controller;

      try {
        const result = await uploadResume(file, controller.signal);
        // GENERATION-GUARDED (ticket dbfdf5a, kept by 371974b as defense
        // in depth on top of the serialization above -- see this
        // function's and `uploadQueueRef`'s comments for why both exist).
        // If a NEWER file pick has started since this one did, this
        // response describes a file that is no longer the one on screen.
        // Applying it anyway is the exact bug the reviewer demonstrated:
        // an older upload's stale response could overwrite
        // uploadState/fileName for whichever file is newest, in either
        // direction (a late success masking a late failure, or vice
        // versa). Dropping it is silent by design, same as
        // handleNameBlur -- the newer request's own handling is what the
        // user actually sees.
        if (requestGenerationRef.current !== requestId) {
          return;
        }
        setUploadState(result.ok ? "success" : "error");
        // Generation-guarded above, so this can only ever describe the
        // CURRENT pick. `?? null` on purpose: a failure the server did not
        // explain (500, 413) must fall back to the generic line rather
        // than keep a previous refusal's reason on screen.
        setUploadErrorMessage(result.ok ? null : (result.message ?? null));
      } catch (error) {
        // This request was deliberately aborted, above, by a NEWER pick --
        // not a real failure. It must not show "error" (which would
        // flash briefly before that newer pick's own state lands) and it
        // is not stale in the sense the generation check below is for:
        // it is expected, caused by this very component, and silent by
        // design.
        if (isAbortError(error)) {
          return;
        }
        if (requestGenerationRef.current !== requestId) {
          return;
        }
        setUploadState("error");
        // fetch() itself rejected: there is no server message to show, and
        // the generic line below is the honest one.
        setUploadErrorMessage(null);
      } finally {
        if (activeUploadControllerRef.current === controller) {
          activeUploadControllerRef.current = null;
        }
      }
    } finally {
      finishThisTurn();
    }
  }

  function handleNameChange(event: ChangeEvent<HTMLInputElement>) {
    setResumeName(event.target.value);
    // Typing again after a prior save (or a prior failed save) clears
    // that stale status rather than leaving e.g. "Saved." visible next to
    // text that no longer matches what was saved.
    setNameSaveState("idle");
  }

  /**
   * Saves an edit to the resume's reference label via
   * PATCH /onboarding/resume/name (ticket 5069124) -- fired on blur, not
   * on every keystroke, so a visitor typing a new name doesn't fire one
   * request per character.
   *
   * Deliberately does nothing (no request, no error) when the field is
   * unchanged from the last known-saved value, or when it's been blurred
   * empty or whitespace-only: there's nothing to save in the first case,
   * and the second would just be rejected by the server's
   * validateResumeName anyway. Either way, an emptied field never gates
   * "Sign in with Google" -- `canSignIn` below is derived purely from
   * `uploadState`, not from anything here.
   *
   * GENERATION-GUARDED (ticket 5069124 review, Fix 2). This function
   * bumps requestGenerationRef and captures the new value as `requestId`
   * BEFORE awaiting the request, then checks the ref again right after.
   * If it no longer matches, a NEWER request -- another blur's save, or
   * a whole new upload (handleFile) -- has started since this one did,
   * so this response describes a name (or a resume) that is no longer
   * the one on screen. Applying it anyway was the exact bug the review
   * found: the field would end up showing, and "Saved." would describe,
   * a value the database never actually stored for the CURRENT resume.
   * Dropping it is silent by design -- the newer request's own handling
   * is what the user actually sees; this one has nothing left to say.
   *
   * On a genuine failure (network error, or a non-ok response) the field
   * is reverted to `savedResumeName` -- the last value this component
   * knows the server actually holds -- so the display matches the
   * "stayed as it was" wording below instead of continuing to show the
   * user's unsaved, rejected text (review Fix 5). Safe to read
   * `savedResumeName` from this closure here: reaching this branch at
   * all already proves no newer request has touched it since this one
   * started (that's exactly what the generation check above just ruled
   * out) -- that reasoning covers STALENESS, but not a second thing this
   * revert can clobber (second review, Fix 4): the visitor may have
   * already clicked back into the field and typed something new while
   * the failed request was still in flight. This revert overwrites that
   * in-progress text too (and moves the caret), even though it has
   * nothing to do with the edit that just failed. The revert is still
   * truthful about the ROW -- `savedResumeName` is what the database
   * actually holds -- so this is a UX trade, not a correctness bug;
   * tracked separately rather than fixed here (the minimal fix holds the
   * live field value in a ref and only reverts if it still equals the
   * value that was sent).
   */
  async function handleNameBlur() {
    const trimmed = resumeName.trim();
    if (trimmed === "" || trimmed === savedResumeName) {
      return;
    }

    const requestId = ++requestGenerationRef.current;
    setNameSaveState("saving");
    try {
      const result = await updateOnboardingResumeName(trimmed);
      if (requestGenerationRef.current !== requestId) {
        return;
      }
      if (result.ok) {
        setSavedResumeName(result.data.name);
        setResumeName(result.data.name);
        setNameSaveState("saved");
      } else {
        setResumeName(savedResumeName);
        setNameSaveState("error");
      }
    } catch {
      if (requestGenerationRef.current !== requestId) {
        return;
      }
      setResumeName(savedResumeName);
      setNameSaveState("error");
    }
  }

  // Enter saves immediately rather than waiting for a separate blur --
  // blurring the input (which fires handleNameBlur above) is the natural
  // effect of the focus move this causes, so this adds no second save
  // path, just a faster way to trigger the existing one.
  function handleNameKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.currentTarget.blur();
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
                {/*
                  THE ONE SHORT LINE SAYING WHY (ticket 87295d9; Nicole's
                  decision and wording on ccec216). It names the BENEFIT,
                  not the restriction, and it is one clause because
                  brevity was the condition she attached to saying why at
                  all -- do not grow this into a paragraph. The text comes
                  from @friendly-job-finder/shared so this surface, the
                  preferences page's "Add a resume", and apps/api's own
                  refusal message cannot drift apart.

                  The size cue stays on its own line rather than being
                  folded in: the over-10MB message below refers to it, and
                  merging the two would cost the agreed sentence its
                  shape.
                */}
                <span data-testid="resume-format-hint" className="text-xs text-muted-foreground">
                  {RESUME_FORMAT_HINT}
                </span>
                <span className="text-xs text-muted-foreground">Up to 10MB</span>
              </label>
              <input
                id="resume-upload"
                data-testid="resume-upload-input"
                type="file"
                // Legacy .doc dropped along with .pdf (ticket 87295d9): it
                // was offered here and yielded neither suggested titles
                // nor a match score, so the picker was promising something
                // the app never delivered. This attribute is a HINT only --
                // a drag-and-drop or a renamed file walks straight past it,
                // which is why apps/api enforces the same policy itself.
                accept=".docx"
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
                {/*
                  The server's own reason when it gave one (ticket
                  87295d9) -- see `uploadErrorMessage`'s comment for why a
                  refused .docx must not be told "something went wrong,
                  try again".
                */}
                {uploadState === "error" &&
                  (uploadErrorMessage ?? "Something went wrong. Mind trying again?")}
                {/*
                  Ticket 371974b, residual 1: an oversized pick is rendered
                  ALONGSIDE whatever `uploadState` above is already
                  showing, not instead of it -- a previous successful
                  upload (or an upload still in progress) stays fully
                  intact and visible. Decided this way, not the other way
                  (clearing the success), on Nicole's standing position
                  that more information is better and density is not a
                  concern: losing a resume that had already parsed fine,
                  just because the NEXT pick happened to be oversized, is
                  strictly worse than showing one extra line.
                */}
                {oversizedFileName !== null && (
                  <>
                    {/*
                      Review fix (ticket 371974b): this used to check only
                      `success`/`uploading`, so the `error` branch above --
                      "Something went wrong. Mind trying again?" -- got NO
                      separator before this text, and `aria-live="polite"`
                      means a screen reader read the mashed-together result
                      too (and so did a sighted user, visually). Checking
                      `!== "idle"` instead of enumerating the other three
                      states covers all of them the same way and stays
                      correct if a future state is added here that also
                      renders text above: every non-"idle" branch above
                      renders something, so a separator is owed whenever
                      one of them did, not just two of the three.
                    */}
                    {uploadState !== "idle" && " "}
                    {`${oversizedFileName} is over 10MB — try a smaller file, or a plain-text export of it.`}
                  </>
                )}
              </p>

              {/*
                Epic 2876bb5 decision 2, SECOND revision (ticket 5069124):
                the reference label IS editable here, pre-auth, without
                re-uploading anything -- see PATCH /onboarding/resume/name
                and this field's own handlers above. Rendered only in the
                success state -- there is nothing to name before a file
                has actually been stored, and this is exactly the "add
                more resumes later" cue's own moment, not the pre-upload
                card the rest of this component keeps as short as Nicole
                asked for. This is NOT the general resume-rename UI --
                that's still PATCH /resumes/:id, with a session, in the
                preferences flow (child E); this is the one pre-auth field
                for the resume a visitor just uploaded here.
              */}
              {uploadState === "success" && (
                <div className="mt-3">
                  <label htmlFor="resume-name" className="text-xs text-muted-foreground">
                    Saved as
                  </label>
                  <div className="mt-1 flex items-center gap-2">
                    <input
                      id="resume-name"
                      data-testid="resume-name-input"
                      type="text"
                      aria-label="Resume name"
                      value={resumeName}
                      onChange={handleNameChange}
                      onBlur={handleNameBlur}
                      onKeyDown={handleNameKeyDown}
                      className="block w-full rounded-md border border-border bg-background px-2 py-1 text-sm font-medium text-foreground focus:outline-none focus:ring-2 focus:ring-primary"
                    />
                    {/*
                      Ticket dba7bb4: an explicit Save control beside the
                      input, since Enter (handleNameKeyDown above, which
                      just blurs) and blur (handleNameBlur) both already
                      save but neither READS as saving to a visitor who
                      hasn't been told that. This button calls
                      handleNameBlur directly -- the SAME function, not a
                      reimplementation -- so there is exactly one save
                      path with three triggers, not two paths that could
                      drift apart.

                      onMouseDown here preventDefault()s so clicking this
                      button doesn't itself blur the input first: without
                      it, a real click fires mousedown (blurring the
                      input, which fires handleNameBlur via onBlur) and
                      THEN click (firing handleNameBlur again via
                      onClick), sending the same PATCH twice. Keeping
                      focus in the input means only the click's own call
                      fires. type="button" keeps it from doing anything
                      form-submission-shaped, though this page has no
                      <form> today.

                      Disabled/reason state is bound to the exact same
                      nameSaveState and hasUnsavedNameChange the status
                      line and the derived consts above use -- see their
                      comments for why "nothing to save" is DISABLED
                      rather than enabled-and-harmless, and why the
                      reason text only appears for that case and not
                      while a save is already in flight.
                    */}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="resume-name-save-button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={handleNameBlur}
                      disabled={isNameSaveButtonDisabled}
                      aria-describedby={
                        nameSaveButtonReason ? "resume-name-save-button-reason" : undefined
                      }
                    >
                      {nameSaveState === "saving" ? "Saving..." : "Save"}
                    </Button>
                  </div>
                  {nameSaveButtonReason && (
                    <p
                      id="resume-name-save-button-reason"
                      data-testid="resume-name-save-button-reason"
                      className="mt-1 text-xs text-muted-foreground"
                    >
                      {nameSaveButtonReason}
                    </p>
                  )}
                  <p
                    data-testid="resume-name-save-status"
                    className="mt-1 min-h-4 text-xs text-muted-foreground"
                    aria-live="polite"
                  >
                    {nameSaveState === "saving" && "Saving..."}
                    {nameSaveState === "saved" && "Saved."}
                    {nameSaveState === "error" &&
                      "Couldn't save that name — it'll stay as it was for now."}
                  </p>
                </div>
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
