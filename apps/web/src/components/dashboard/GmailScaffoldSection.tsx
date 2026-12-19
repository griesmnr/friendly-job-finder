import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/**
 * TICKET bc73c22 -- UI-ONLY SCAFFOLD, HARD-CODED FIXTURES, NO BACKEND.
 * TICKET 7b83601 -- moved here from a standalone page (GmailScaffoldPage.tsx)
 * so it can be embedded directly on the dashboard, in the gap between the
 * status filter pills and the application cards. The component itself is
 * unchanged by that move: same states, same fixtures, same tests' worth of
 * behaviour -- only where it is mounted from is new. See
 * GmailScaffoldPage.tsx for the (still-existing, still-flagged) standalone
 * route that also renders this component.
 *
 * The two real features this previews -- ongoing Gmail status tracking
 * (ticket 904e7bc) and first-use email import (ticket c7015f7) -- are both
 * opus-hard, both need a live Gmail integration and an email classifier,
 * and together they are the most expensive thing left on the board. This
 * component buys the UX decision cheaply, before any of that is built:
 * Nicole can look at every state this ticket lists and judge the shape
 * before paying for the real thing.
 *
 * ==========================================================================
 * WHY THIS IS UNREACHABLE BY A REAL USER -- READ BEFORE CHANGING THE GATE
 * ==========================================================================
 *
 * This component is only ever mounted (from DashboardPage.tsx, and from
 * GmailScaffoldPage.tsx's standalone route) behind
 * `GMAIL_UI_SCAFFOLD_ENABLED` (lib/features.ts), which ships `false` --
 * same mechanism, same posture, as APPLYBOT_UI_ENABLED already uses for
 * ApplyBot's hidden surfaces. With the flag false (the shipped default):
 *  - DashboardPage never renders this section at all;
 *  - the `/dev/gmail-scaffold` route never matches anything in App.tsx's
 *    if-chain either, so that path falls through to the ordinary
 *    unknown-route fallback (SplashPage), exactly like any other
 *    nonexistent path;
 *  - nothing anywhere in the app links to `/dev/gmail-scaffold` -- it is
 *    not in the dashboard header, not in Settings, not in any nav -- so
 *    there is no click path to it even for a signed-in user who already
 *    knows the rest of the app;
 *  - a production build ships the committed `false`, so even a user who
 *    somehow guessed the URL gets the splash page, not this page, and a
 *    user looking at their real dashboard sees nothing from this section.
 * A real user cannot reach this by clicking anything this app renders, and
 * cannot reach it by guessing the URL either, because the flag -- not a
 * missing link -- is what both the dashboard section and the route check.
 *
 * To actually SEE it: flip `GMAIL_UI_SCAFFOLD_ENABLED` to `true` in
 * lib/features.ts and let Vite's dev server hot-reload the edit (no
 * restart needed), then visit /dashboard (or /dev/gmail-scaffold).
 *
 * ==========================================================================
 * WHAT IS FAKE, NAMED EXPLICITLY, SO NO ONE MISTAKES IT FOR THE REAL THING
 * ==========================================================================
 *
 * No Gmail API call, no classifier, no network request, no database read or
 * write happens anywhere in this section -- every transition below is a
 * plain setState driven by a click (plus a short setTimeout purely to show
 * the spinner state, which a real check/scan would also pass through). The
 * banner at the top says this in words too, so it cannot be mistaken for a
 * working feature even by someone who never reads this comment.
 *
 * ==========================================================================
 * THE HONEST CASES, NOT JUST THE HAPPY ONE (ticket's own explicit ask)
 * ==========================================================================
 *
 * - The status check's fixed rotation (CHECK_OUTCOMES) puts "no changes"
 *   FIRST, because 904e7bc says plainly that this is what the real check
 *   will find most of the time -- a mock that defaults to a flashy "updated
 *   1 application" on first load would teach the wrong lesson about what
 *   this screen normally looks like.
 * - One rotation entry is "unsure": an email existed but could not be
 *   confidently attributed to an application, so NOTHING changed and the
 *   line says so -- 904e7bc's "an email that cannot be confidently
 *   attributed changes nothing, and says so somewhere the user can see" is
 *   not a corner case this mock skips.
 * - `checkedAtLabel` is hard-coded to "just now" rather than computing a
 *   real relative time, and says so on the page: this mock has no stored
 *   last-checked timestamp to compute "2 minutes ago" from, which is a real
 *   piece of state the eventual backend has to persist, not a detail the UI
 *   layer can fake convincingly on its own.
 * - The import fixture's found-list is deliberately modest (3 items, not a
 *   dramatic round number) and explicitly reports emails that were SKIPPED
 *   for low confidence (UNMATCHED_EMAIL_COUNT) alongside the ones it would
 *   create -- c7015f7's "an import that cannot confidently identify a
 *   company or role is not created" has to be visible in the mock, not
 *   just true of the eventual backend.
 *
 * c7015f7 also records an OPEN, unanswered design question -- what happens
 * when a real import finds 200 emails, not 3, and a single approve-at-the-
 * bottom button stops being usable -- which this mock deliberately does not
 * resolve. Keep this section's shape (one small found-list, one button) as
 * it is; do not implement an answer to that question here.
 */

type CheckOutcome =
  | { kind: "no_changes" }
  | { kind: "updated"; company: string; role: string; newStatusLabel: string }
  | { kind: "unsure"; unmatchedCount: number };

/**
 * Fixed rotation, not random: a scaffold used for UX review has to be
 * deterministic so the same click always shows the same next state, and so
 * a test can assert on it. "no_changes" first on purpose -- see this
 * file's own module comment on why that has to be the common case shown,
 * not an afterthought.
 */
const CHECK_OUTCOMES: readonly CheckOutcome[] = [
  { kind: "no_changes" },
  { kind: "updated", company: "Vercel", role: "Platform Engineer", newStatusLabel: "Heard back" },
  { kind: "unsure", unmatchedCount: 1 },
];

/** Purely cosmetic delay so the spinner state is actually visible to a human looking at this page. */
const FAKE_DELAY_MS = 700;

interface FoundImportItem {
  id: string;
  company: string;
  role: string;
  source: string;
  suggestedStatusLabel: string;
}

/** Modest and specific on purpose -- see this file's module comment. */
const FOUND_IMPORT_ITEMS: readonly FoundImportItem[] = [
  {
    id: "imp-1",
    company: "Stripe",
    role: "Backend Engineer",
    source: "Email from careers@stripe.com · Dec 3",
    suggestedStatusLabel: "Applied",
  },
  {
    id: "imp-2",
    company: "Notion",
    role: "Senior Software Engineer",
    source: "Email from notion-recruiting@notion.so · Dec 10",
    suggestedStatusLabel: "Heard back",
  },
  {
    id: "imp-3",
    company: "Linear",
    role: "Full-stack Engineer",
    source: "Email from hiring@linear.app · Dec 14",
    suggestedStatusLabel: "Applied",
  },
];

/** The honest "couldn't attribute confidently" count that c7015f7 requires stay visible, not silently dropped. */
const UNMATCHED_EMAIL_COUNT: number = 2;

type ImportDecision = "pending" | "approved" | "rejected";
type ImportPhase = "offer" | "scanning" | "found" | "done" | "dismissed";

function readableCheckOutcome(outcome: CheckOutcome): string {
  switch (outcome.kind) {
    case "no_changes":
      return "no changes";
    case "updated":
      return "updated 1 application";
    case "unsure":
      return `no changes (${outcome.unmatchedCount} email${outcome.unmatchedCount === 1 ? "" : "s"} couldn't be matched confidently)`;
  }
}

export function GmailScaffoldSection() {
  // ---- Status-check sub-section (previews ticket 904e7bc) ----
  const [checkPhase, setCheckPhase] = useState<"idle" | "checking" | "checked">("idle");
  const [checkTrigger, setCheckTrigger] = useState<"load" | "manual" | null>(null);
  // `null` until the first check settles -- the INDEX ACTUALLY SHOWN, kept
  // separate from `nextOutcomeIndexRef` below precisely so the first
  // settled check shows CHECK_OUTCOMES[0] ("no_changes", the honest common
  // case) rather than skipping straight to [1] -- see runCheck's own
  // comment for why a single incrementing state value can't do both jobs
  // at once.
  const [checkOutcomeIndex, setCheckOutcomeIndex] = useState<number | null>(null);
  // Which index the NEXT settled check will show -- a ref, not state,
  // because it must advance exactly once per runCheck call regardless of
  // how many times this component re-renders in between, and nothing here
  // needs it to trigger a render on its own (checkOutcomeIndex already
  // does that).
  const nextOutcomeIndexRef = useRef(0);
  const checkTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (checkTimerRef.current !== undefined) clearTimeout(checkTimerRef.current);
    };
  }, []);

  /**
   * ONE function for both the "simulate page load" control and the real-
   * shaped manual button, differing only in the trigger label -- the same
   * relationship 904e7bc's own design implies between its mount effect and
   * its button handler (and the shape this app's existing
   * handleRunSearchNow/pollSearchStatus pair already has for search). Each
   * call SHOWS `nextOutcomeIndexRef`'s current value, THEN advances it for
   * the call after that -- in that order, so the first-ever check shows
   * CHECK_OUTCOMES[0], not [1]. (A single `setState(i => i + 1)` here
   * would show the POST-increment value, skipping index 0 on the very
   * first check -- caught by this file's own tests.)
   */
  function runCheck(trigger: "load" | "manual") {
    if (checkTimerRef.current !== undefined) clearTimeout(checkTimerRef.current);
    setCheckTrigger(trigger);
    setCheckPhase("checking");
    checkTimerRef.current = setTimeout(() => {
      const index = nextOutcomeIndexRef.current;
      nextOutcomeIndexRef.current = (index + 1) % CHECK_OUTCOMES.length;
      setCheckOutcomeIndex(index);
      setCheckPhase("checked");
    }, FAKE_DELAY_MS);
  }

  const currentOutcome = checkOutcomeIndex !== null ? CHECK_OUTCOMES[checkOutcomeIndex] : null;
  const checkStatusLine =
    checkPhase === "checked" && currentOutcome !== null
      ? `Checked just now${checkTrigger === "manual" ? " (manual check)" : ""} · ${readableCheckOutcome(currentOutcome)}`
      : null;

  // ---- Email-import sub-section (previews ticket c7015f7) ----
  const [importPhase, setImportPhase] = useState<ImportPhase>("offer");
  const [importDecisions, setImportDecisions] = useState<Record<string, ImportDecision>>({});
  const [createdItemIds, setCreatedItemIds] = useState<string[]>([]);
  const importTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (importTimerRef.current !== undefined) clearTimeout(importTimerRef.current);
    };
  }, []);

  function handleScanEmail() {
    setImportPhase("scanning");
    importTimerRef.current = setTimeout(() => {
      setImportDecisions({});
      setImportPhase("found");
    }, FAKE_DELAY_MS);
  }

  function decideImportItem(id: string, next: ImportDecision) {
    setImportDecisions((previous) => ({ ...previous, [id]: next }));
  }

  const approvedCount = FOUND_IMPORT_ITEMS.filter(
    (item) => importDecisions[item.id] === "approved",
  ).length;

  function handleCreateApproved() {
    const approvedIds = FOUND_IMPORT_ITEMS.filter(
      (item) => importDecisions[item.id] === "approved",
    ).map((item) => item.id);
    setCreatedItemIds(approvedIds);
    setImportPhase("done");
  }

  return (
    <div data-testid="gmail-scaffold-section" className="flex flex-col gap-4">
      {/*
        Unmissable even without reading this file's own comment -- the
        hard requirement is that this never be mistaken for a working
        feature, by Nicole or by anyone else who stumbles onto it with the
        flag flipped on.
      */}
      <div
        data-testid="gmail-scaffold-banner"
        className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm font-medium text-amber-700 dark:text-amber-400"
      >
        SCAFFOLDING -- UI preview only (ticket bc73c22). No Gmail connection, no classifier, no
        network calls, nothing created or saved. Every number and name below is a fixture.
      </div>

      <Card data-testid="gmail-check-section">
        <CardContent className="flex flex-col gap-3 py-5">
          <CardTitle className="text-lg">Email status check</CardTitle>
          <CardDescription>
            Previews ticket 904e7bc: an on-load check with a manual button, reporting what it did
            the same way "Run search now" already does.
          </CardDescription>

          <div className="flex flex-wrap items-center gap-2">
            {/*
              The REAL-SHAPED control -- this is the button/copy the actual
              feature would ship, same idea as DashboardPage's
              "Run search now".
            */}
            <Button
              type="button"
              size="sm"
              data-testid="gmail-manual-check-button"
              disabled={checkPhase === "checking"}
              onClick={() => runCheck("manual")}
            >
              {checkPhase === "checking" && checkTrigger === "manual" && (
                <span
                  aria-hidden="true"
                  data-testid="gmail-check-spinner"
                  className="mr-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
                />
              )}
              {checkPhase === "checking" && checkTrigger === "manual"
                ? "Checking email..."
                : "Update job statuses"}
            </Button>
            {/*
              SCAFFOLD-ONLY control, clearly labelled as such -- this does
              not exist in the real design. It exists only so this preview
              page can show the LOAD-triggered path on demand instead of
              firing it uncontrollably on every mount, which would make the
              "idle" state impossible to actually look at.
            */}
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="gmail-simulate-load-button"
              disabled={checkPhase === "checking"}
              onClick={() => runCheck("load")}
            >
              {checkPhase === "checking" && checkTrigger === "load" && (
                <span
                  aria-hidden="true"
                  className="mr-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
                />
              )}
              Preview: simulate page load
            </Button>
          </div>

          {checkPhase === "idle" ? (
            <p className="text-xs text-muted-foreground" data-testid="gmail-check-idle">
              Email status hasn't been checked yet this session. On the real dashboard this starts
              automatically on page load; here, click one of the buttons above to preview it.
            </p>
          ) : null}

          {checkPhase === "checking" ? (
            <p
              className="text-sm font-medium"
              data-testid="gmail-check-checking"
              // biome-ignore lint/a11y/useSemanticElements: async-status live region, matching the same choice already made for TailoredResumeDialog's loading state.
              role="status"
            >
              {checkTrigger === "manual"
                ? "Checking email..."
                : "Checking email to update job statuses..."}
            </p>
          ) : null}

          {checkPhase === "checked" && checkStatusLine && currentOutcome ? (
            <p
              className="text-sm text-muted-foreground"
              data-testid="gmail-check-status-line"
              data-outcome={currentOutcome.kind}
            >
              {checkStatusLine}
            </p>
          ) : null}

          <p className="text-xs italic text-muted-foreground">
            This mock always says "just now" -- the real version needs a stored last-checked
            timestamp to say "2 minutes ago" later, which this UI-only ticket has nothing to persist
            it in.
          </p>
        </CardContent>
      </Card>

      <Card data-testid="gmail-import-section">
        <CardContent className="flex flex-col gap-3 py-5">
          <CardTitle className="text-lg">Import from email</CardTitle>
          <CardDescription>
            Previews ticket c7015f7: a first-use offer to scan email, a found list, and a review
            step before anything is created.
          </CardDescription>

          {importPhase === "offer" ? (
            <div data-testid="gmail-import-offer" className="flex flex-col gap-2">
              <p className="text-sm text-muted-foreground">
                Want me to look through your email for job applications you've already made, so this
                doesn't start empty?
              </p>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="gmail-import-scan-button"
                  onClick={handleScanEmail}
                >
                  Scan email for applications
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="gmail-import-dismiss-button"
                  onClick={() => setImportPhase("dismissed")}
                >
                  Not now
                </Button>
              </div>
            </div>
          ) : null}

          {importPhase === "dismissed" ? (
            <p className="text-sm text-muted-foreground" data-testid="gmail-import-dismissed">
              Okay -- you can import from email later. (Where "later" would live is a real product
              question this scaffold doesn't answer.)
            </p>
          ) : null}

          {importPhase === "scanning" ? (
            <p
              className="flex items-center gap-2 text-sm font-medium"
              data-testid="gmail-import-scanning"
              // biome-ignore lint/a11y/useSemanticElements: async-status live region, same posture as the check section above.
              role="status"
            >
              <span
                aria-hidden="true"
                className="h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
              />
              Scanning your inbox for applications...
            </p>
          ) : null}

          {importPhase === "found" ? (
            <div data-testid="gmail-import-found" className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground" data-testid="gmail-import-found-summary">
                Found {FOUND_IMPORT_ITEMS.length} possible application
                {FOUND_IMPORT_ITEMS.length === 1 ? "" : "s"} in your inbox. {UNMATCHED_EMAIL_COUNT}{" "}
                other email{UNMATCHED_EMAIL_COUNT === 1 ? "" : "s"} looked related but couldn't be
                matched confidently, so nothing was created for{" "}
                {UNMATCHED_EMAIL_COUNT === 1 ? "it" : "them"}.
              </p>
              <ul className="flex flex-col gap-2">
                {FOUND_IMPORT_ITEMS.map((item) => {
                  const decision = importDecisions[item.id] ?? "pending";
                  return (
                    <li
                      key={item.id}
                      data-testid="gmail-import-found-item"
                      data-decision={decision}
                      className={cn(
                        "rounded-md border p-3 text-sm transition-colors",
                        decision === "approved" && "border-emerald-600/60 bg-emerald-600/10",
                        decision === "rejected" && "border-border/50 bg-muted/40 opacity-60",
                      )}
                    >
                      <p className="font-medium">
                        {item.company} -- {item.role}
                      </p>
                      <p className="text-xs text-muted-foreground">{item.source}</p>
                      <p className="text-xs text-muted-foreground">
                        Would be added as: {item.suggestedStatusLabel}
                      </p>
                      <div className="mt-2 flex gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant={decision === "approved" ? "default" : "outline"}
                          data-testid="gmail-import-approve-button"
                          aria-pressed={decision === "approved"}
                          onClick={() =>
                            decideImportItem(
                              item.id,
                              decision === "approved" ? "pending" : "approved",
                            )
                          }
                        >
                          Approve
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant={decision === "rejected" ? "default" : "outline"}
                          data-testid="gmail-import-reject-button"
                          aria-pressed={decision === "rejected"}
                          onClick={() =>
                            decideImportItem(
                              item.id,
                              decision === "rejected" ? "pending" : "rejected",
                            )
                          }
                        >
                          Reject
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
              <div className="flex items-center justify-between gap-3">
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="gmail-import-approved-count"
                >
                  {approvedCount === 0
                    ? "Approve at least one to add it to your tracker."
                    : `${approvedCount} approved.`}
                </p>
                <Button
                  type="button"
                  size="sm"
                  disabled={approvedCount === 0}
                  data-testid="gmail-import-create-button"
                  onClick={handleCreateApproved}
                >
                  Add approved to your tracker
                </Button>
              </div>
            </div>
          ) : null}

          {importPhase === "done" ? (
            <div data-testid="gmail-import-done" className="flex flex-col gap-3">
              <p className="text-sm font-medium" data-testid="gmail-import-done-summary">
                Added {createdItemIds.length} application{createdItemIds.length === 1 ? "" : "s"} to
                your tracker.
              </p>
              <ul className="flex flex-col gap-2">
                {FOUND_IMPORT_ITEMS.filter((item) => createdItemIds.includes(item.id)).map(
                  (item) => (
                    <li
                      key={item.id}
                      data-testid="gmail-import-result-item"
                      className="rounded-md border p-3 text-sm"
                    >
                      <div className="flex items-center gap-2">
                        <p className="font-medium">
                          {item.company} -- {item.role}
                        </p>
                        {/*
                          THE VISIBLE DISTINCTION c7015f7 asks for: an
                          imported application is NOT the same thing as one
                          a search found, because it has no job posting --
                          which means it can't be scored or tailored until
                          one is found for it. This badge is what makes that
                          two-tier model visible on the card, not something
                          a user discovers when "Tailor resume" silently
                          does nothing.
                        */}
                        <span
                          data-testid="gmail-import-badge"
                          className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-xs font-semibold text-secondary-foreground"
                        >
                          Imported
                        </span>
                      </div>
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid="gmail-import-badge-caption"
                      >
                        No job posting found -- can't be scored or tailored yet.
                      </p>
                    </li>
                  ),
                )}
              </ul>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="self-start"
                data-testid="gmail-import-reset-button"
                onClick={() => setImportPhase("offer")}
              >
                Preview: start over
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </div>
  );
}
