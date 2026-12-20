import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * TICKET bc73c22 -- UI-ONLY SCAFFOLD, HARD-CODED FIXTURES, NO BACKEND.
 * TICKET 7b83601 -- embedded on the real dashboard (between the status
 * filter pills and the application cards) instead of a standalone page.
 * TICKET c8c57e9 -- stripped down to exactly what it will look like: two
 * buttons side by side, and the fake result underneath them. Nicole's own
 * words, looking at the previous version: "I didn't want the brown panel.
 * I didn't want the whole scaffolding warning. I wanted to see what it
 * would actually look like. And I believe it would only look like a
 * button." So: no banner, no preamble/offer copy, no section headings
 * explaining what each button previews, no scaffold-only "simulate load"
 * control -- just the two real-shaped buttons and whatever comes after
 * clicking one. THIS COMMENT is where the explanation lives now; nothing
 * on screen says "scaffold", "mock", "fake" or "preview" -- that absence
 * is itself an acceptance criterion (c8c57e9), not an accident.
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
 * This component is only ever mounted from DashboardPage.tsx, behind BOTH:
 *  - `GMAIL_UI_SCAFFOLD_ENABLED` (lib/features.ts), which ships `false` --
 *    same mechanism, same posture, as APPLYBOT_UI_ENABLED already uses for
 *    ApplyBot's hidden surfaces; and
 *  - (ticket c8c57e9, new) `lastSearchRun !== null` -- neither button
 *    renders for a user who has never run a search, even with the flag on.
 *    This is NOT a second instance of the same hiding mechanism: it is the
 *    real, permanent product gate Nicole wants a signed-in user to see --
 *    a freshly signed-up account reaches "Run search now" before it
 *    reaches anything Gmail-related, full stop. It stays true even after
 *    the flag above is eventually flipped on for real. A completed run
 *    with `newApplicationCount: 0` still counts as "has searched" -- there
 *    is no result-count condition here, only "has a completed run ever
 *    landed."
 * With the scaffold flag false (the shipped default), DashboardPage never
 * renders this section at all, regardless of `lastSearchRun` -- a real
 * user's dashboard shows nothing from this section today.
 *
 * To actually SEE it: flip `GMAIL_UI_SCAFFOLD_ENABLED` to `true` in
 * lib/features.ts, let Vite's dev server hot-reload the edit (no restart
 * needed), and make sure the account you're looking at has run a search at
 * least once -- otherwise the gate above hides it regardless of the flag.
 *
 * ==========================================================================
 * WHAT IS FAKE, NOT NAMED ON SCREEN ANYMORE BUT STILL TRUE
 * ==========================================================================
 *
 * No Gmail API call, no classifier, no network request, no database read or
 * write happens anywhere in this section -- every transition below is a
 * plain setState driven by a click (plus a short setTimeout purely to show
 * the spinner state, which a real check/scan would also pass through).
 * Nothing on screen says so in words anymore (that was the previous
 * version's "brown panel", which Nicole explicitly asked to be removed) --
 * this comment is the only place that explanation lives now.
 *
 * ==========================================================================
 * THE HONEST CASES, NOT JUST THE HAPPY ONE (ticket's own explicit ask,
 * reaffirmed by c8c57e9: "they are the point of the mock, not decoration")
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
 * - The import fixture's found-list is deliberately modest (3 items, not a
 *   dramatic round number) and explicitly reports emails that were SKIPPED
 *   for low confidence (UNMATCHED_EMAIL_COUNT) alongside the ones it would
 *   create -- c7015f7's "an import that cannot confidently identify a
 *   company or role is not created" has to be visible in the mock, not
 *   just true of the eventual backend.
 *
 * c7015f7 also records an OPEN, unanswered design question -- what happens
 * when a real import finds 200 emails, not 3, and a per-row approve/reject
 * list stops being scannable at a glance -- which this mock deliberately
 * does not resolve. Keep this section's found-list modest (3 items); do not
 * implement an answer to that question here.
 *
 * TICKET e0eaaf8 (round 2, Nicole's reaction to the dashboard as shipped by
 * c8c57e9): no more batch "add approved" button at the bottom of the found
 * list. Approving a row commits it on the spot -- the row immediately shows
 * an "Added" state (and, since an imported application has no job posting,
 * the same "Imported" badge/caption that used to live in a separate
 * done-phase summary). Rejecting a row shows "Skipped" on the spot. The
 * list stays on screen either way so Nicole can see what she just did; one
 * "Done" control clears back to the two top-level buttons. This is still
 * per-item approval, not weakened -- she decides each row individually,
 * same as before. The only thing that changed is WHEN the decision takes
 * effect (immediately) rather than WHETHER it's per-item (it still is).
 *
 * TICKET 260d8e7 (Nicole, verbatim: "if somebody has the job statuses from
 * email and they hit it and it's showing all that, I don't want them to
 * have to go to done if they don't want to see it anymore. Can that button
 * be a thing that they can hit again to collapse it?"): clicking
 * "Update job statuses from email" while its result is showing now
 * collapses that result back to buttons-only -- a second way out, purely
 * additive, alongside the import flow's existing "Done" (which this ticket
 * does not touch; see `CheckPhase`'s own comment below for what the
 * separate "collapsed" phase does and does not buy).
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
/**
 * TICKET e0eaaf8 removed the separate "done" phase (the batch-create summary
 * screen) along with the batch button -- a decided row now shows its result
 * in place, inside "found", instead of jumping to a different screen.
 */
type ImportPhase = "idle" | "scanning" | "found";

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

/**
 * TICKET 260d8e7 -- "collapsed" is its own phase, distinct from "idle",
 * even though the two render identically (buttons only, nothing else).
 *
 * Round 1 of this ticket made that reuse mistake in the opposite
 * direction: it treated "collapsed" as "must never reach `runCheck` again",
 * on the theory that pressing the button a second time after collapsing
 * should re-show the SAME cached outcome ("re-expand"). The ticket's own
 * adversarial re-read caught that this was wrong: on a button whose job is
 * "check my email", there is no such thing as a re-expand -- a user who
 * hides a result and presses the button again is asking it to check again,
 * not to peek at the last answer. So the corrected rule is simpler:
 *
 *   - "checked" (a result is currently SHOWING) -> COLLAPSE only. This is
 *     Nicole's actual ask, and the only phase where a click must NOT run a
 *     fresh check -- `checkOutcomeIndex` and `nextOutcomeIndexRef` are
 *     both left exactly where they were (see `handleCheckButtonClick`).
 *   - "collapsed" and "idle" both mean "no result is currently showing",
 *     and a click from either runs a REAL check via `runCheck()`, which is
 *     the only place `nextOutcomeIndexRef` ever advances.
 *
 * Be honest about what "collapsed" now costs and buys. Since the click
 * behaviour was corrected, it is NOT structurally required: it carries no
 * special click behaviour (`handleCheckButtonClick` treats it exactly like
 * "idle"), the button's `disabled` only ever tests "checking", and the
 * render logic below never tests "idle" at all -- every condition there is
 * a POSITIVE test for "checking" or "checked", so there is no "second
 * condition everywhere `idle` is checked" to avoid. This ticket's
 * adversarial review proved the point by deleting the value outright and
 * collapsing to `setCheckPhase("idle")`: all 671 apps/web tests still
 * passed. An earlier draft of this comment claimed the render logic
 * required the extra phase; that claim was wrong and is corrected here.
 *
 * It is kept anyway, deliberately and at the corrected ticket's explicit
 * instruction ("Keep from 5c45284: the `collapsed` phase distinct from
 * `idle`"), because the two are only *behaviourally* identical, not
 * *semantically*: "idle" means no check has ever run in this mount, while
 * "collapsed" means one ran and the user dismissed its result. Nothing
 * reads that distinction today. If something ever needs to (a "last
 * checked" line, a "show last result" affordance, an analytics event that
 * must not count a dismissal as a fresh page), the state is already there
 * to read; if no such need arrives, this is a two-word type union entry
 * and deleting it is a one-line change.
 */
type CheckPhase = "idle" | "checking" | "checked" | "collapsed";

export function GmailScaffoldSection() {
  // ---- Status-check sub-section (previews ticket 904e7bc) ----
  const [checkPhase, setCheckPhase] = useState<CheckPhase>("idle");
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
   * SHOWS `nextOutcomeIndexRef`'s current value, THEN advances it for the
   * call after that -- in that order, so the first-ever check shows
   * CHECK_OUTCOMES[0], not [1]. (A single `setState(i => i + 1)` here
   * would show the POST-increment value, skipping index 0 on the very
   * first check -- caught by this file's own tests.)
   */
  function runCheck() {
    if (checkTimerRef.current !== undefined) clearTimeout(checkTimerRef.current);
    setCheckPhase("checking");
    checkTimerRef.current = setTimeout(() => {
      const index = nextOutcomeIndexRef.current;
      nextOutcomeIndexRef.current = (index + 1) % CHECK_OUTCOMES.length;
      setCheckOutcomeIndex(index);
      setCheckPhase("checked");
    }, FAKE_DELAY_MS);
  }

  /**
   * TICKET 260d8e7 -- THE DECISION, corrected after this ticket's own
   * adversarial re-read of its first draft (see the `CheckPhase` comment
   * above for the full story of what changed and why):
   *
   *   - "checked" (a result is currently SHOWING) -> COLLAPSE, and ONLY
   *     collapse. `checkOutcomeIndex` (what was shown) and
   *     `nextOutcomeIndexRef` (what the NEXT real check will show) are
   *     both left exactly where they were -- collapsing is a pure
   *     visibility toggle, never an event that happens to the data. This
   *     is the one case this ticket adds, and the only case where a click
   *     must NOT reach `runCheck()`.
   *   - every other non-disabled state ("idle", and "collapsed" after a
   *     dismissal) -> runs a REAL check via `runCheck()`, same as before
   *     this ticket existed. A check button that a user presses again,
   *     having hidden the last result, is being asked to check again --
   *     not to redisplay something stale. `runCheck` is still the only
   *     place `nextOutcomeIndexRef` advances, so collapsing never
   *     disturbs the rotation, but resuming from "collapsed" always does,
   *     exactly as resuming from "idle" always did.
   */
  function handleCheckButtonClick() {
    if (checkPhase === "checked") {
      setCheckPhase("collapsed");
      return;
    }
    runCheck();
  }

  const currentOutcome = checkOutcomeIndex !== null ? CHECK_OUTCOMES[checkOutcomeIndex] : null;
  const checkStatusLine =
    checkPhase === "checked" && currentOutcome !== null
      ? `Checked just now · ${readableCheckOutcome(currentOutcome)}`
      : null;

  // ---- Email-import sub-section (previews ticket c7015f7) ----
  const [importPhase, setImportPhase] = useState<ImportPhase>("idle");
  const [importDecisions, setImportDecisions] = useState<Record<string, ImportDecision>>({});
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

  /**
   * TICKET e0eaaf8: approving/rejecting a row commits that decision on the
   * spot -- no separate batch step. `importDecisions` IS the source of
   * truth for what's "added"; there is no snapshot step that copies
   * approved ids elsewhere, so toggling a row back to pending (clicking its
   * already-selected button again) un-does it.
   *
   * OPEN QUESTION, raised by this ticket's adversarial review and NOT
   * settled here: in the mock, un-approving is free, because "added" is
   * one key in this object. In the real feature (c7015f7) approving
   * CREATES an application, so the same click would have to DELETE a row
   * that now exists -- and by then it may have picked up a status from
   * 904e7bc, a posting from dedup, or the user's own edits. Approve is
   * additive; un-approve is destructive; this mock renders them as the
   * same unconfirmed toggle on the same button, and it also has no notion
   * of the window closing (navigate away and the found list is gone while
   * the created application persists). Do not read this toggle as a
   * settled claim that the real feature can un-add. It is exactly the sort
   * of thing the mock exists to surface, and it is Nicole's call.
   */
  function decideImportItem(id: string, next: ImportDecision) {
    setImportDecisions((previous) => ({ ...previous, [id]: next }));
  }

  /** Clears the found list and returns to the two top-level buttons (ticket e0eaaf8's "Done" control; also resolves f47220c). */
  function handleDoneWithImport() {
    setImportDecisions({});
    setImportPhase("idle");
  }

  return (
    <div data-testid="gmail-scaffold-section" className="flex flex-col gap-4">
      {/* The whole ask: just the two buttons, side by side, nothing explaining them. */}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="gmail-import-scan-button"
          disabled={importPhase === "scanning"}
          onClick={handleScanEmail}
        >
          {importPhase === "scanning" && (
            <span
              aria-hidden="true"
              data-testid="gmail-import-spinner"
              className="mr-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
            />
          )}
          {importPhase === "scanning" ? "Scanning your inbox..." : "Import applications from email"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="gmail-manual-check-button"
          disabled={checkPhase === "checking"}
          onClick={handleCheckButtonClick}
        >
          {checkPhase === "checking" && (
            <span
              aria-hidden="true"
              data-testid="gmail-check-spinner"
              className="mr-2 h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
            />
          )}
          {checkPhase === "checking" ? "Checking email..." : "Update job statuses from email"}
        </Button>
      </div>

      {checkPhase === "checking" ? (
        <p
          className="text-sm font-medium"
          data-testid="gmail-check-checking"
          // biome-ignore lint/a11y/useSemanticElements: async-status live region, matching the same choice already made for TailoredResumeDialog's loading state.
          role="status"
        >
          Checking email to update job statuses...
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
                  <div className="flex items-center gap-2">
                    <p className="font-medium">
                      {item.company} -- {item.role}
                    </p>
                    {decision === "approved" ? (
                      // THE VISIBLE DISTINCTION c7015f7 asks for: an
                      // imported application is NOT the same thing as one
                      // a search found, because it has no job posting --
                      // which means it can't be scored or tailored until
                      // one is found for it. This badge is what makes that
                      // two-tier model visible on the card, not something
                      // a user discovers when "Tailor resume" silently
                      // does nothing. TICKET e0eaaf8 moved this from a
                      // separate done-phase summary onto the row itself,
                      // since the row now shows its own result in place.
                      <span
                        data-testid="gmail-import-badge"
                        className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-xs font-semibold text-secondary-foreground"
                      >
                        Imported
                      </span>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted-foreground">{item.source}</p>
                  {decision === "pending" ? (
                    <p className="text-xs text-muted-foreground">
                      Would be added as: {item.suggestedStatusLabel}
                    </p>
                  ) : decision === "approved" ? (
                    <>
                      <p
                        className="text-xs font-medium text-emerald-700 dark:text-emerald-400"
                        data-testid="gmail-import-item-status"
                        data-status="added"
                      >
                        Added as {item.suggestedStatusLabel}.
                      </p>
                      <p
                        className="text-xs text-muted-foreground"
                        data-testid="gmail-import-badge-caption"
                      >
                        No job posting found -- can't be scored or tailored yet.
                      </p>
                    </>
                  ) : (
                    <p
                      className="text-xs font-medium text-muted-foreground"
                      data-testid="gmail-import-item-status"
                      data-status="skipped"
                    >
                      Skipped.
                    </p>
                  )}
                  <div className="mt-2 flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={decision === "approved" ? "default" : "outline"}
                      data-testid="gmail-import-approve-button"
                      aria-pressed={decision === "approved"}
                      onClick={() =>
                        decideImportItem(item.id, decision === "approved" ? "pending" : "approved")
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
                        decideImportItem(item.id, decision === "rejected" ? "pending" : "rejected")
                      }
                    >
                      Reject
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
          {/*
            TICKET e0eaaf8: no batch "create" button here anymore --
            approving/rejecting a row above already took effect. "Done" is
            never disabled (unlike the deleted create button, which was
            disabled at zero approvals): this control's only job is to
            clear the list once Nicole is finished looking at what she just
            did, which costs nothing even with rows still pending. This is
            also what resolves ticket f47220c (no back-out from `found`).
          */}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="self-start"
            data-testid="gmail-import-done-button"
            onClick={handleDoneWithImport}
          >
            Done
          </Button>
        </div>
      ) : null}
    </div>
  );
}
