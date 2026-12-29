import { motion } from "framer-motion";
import { useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  RECRUITER_OUTREACH_FIXTURES,
  type RecruiterFixture,
} from "@/lib/recruiterOutreachFixtures";
import { cn } from "@/lib/utils";

/**
 * Ticket `faa49d9` (epic `7cb2f02`, "recruiter outreach"). The pane, on
 * fixtures -- Nicole's own description of the shape she liked elsewhere:
 *
 *   > "it made a pop-up in the app and it had an email and I could scroll
 *   > side to side and it had a send button and then it was able to send
 *   > on my behalf. That was really nice."
 *
 * THIS COMPONENT HAS NO GMAIL CLIENT, NO NEW OAUTH SCOPE, AND NO NETWORK
 * CALL -- not even a stubbed one. `RECRUITER_OUTREACH_FIXTURES` is
 * hard-coded, invented data (see that file's own doc comment on why), and
 * every control here either changes local component state or does
 * nothing at all. The search/classify/storage/real-send work is the
 * point of the LATER children of epic `7cb2f02` -- this ticket exists so
 * Nicole can react to the surface before any of that is built.
 *
 * SCROLL SIDE TO SIDE, NOT A WIZARD. The cards render in one continuous
 * horizontally-scrollable, snap-aligned strip -- a real trackpad/wheel
 * scroll moves between them exactly the way Nicole described. The Prev/
 * Next buttons and the "N of 5" counter exist for discoverability and
 * keyboard/screen-reader use, not to hide that this is a scrollable list;
 * both paths drive the same `activeIndex`.
 *
 * THE SEND BUTTON IS PRESENT AND INERT, ON PURPOSE (hard constraint in
 * the ticket). It is NOT `disabled` -- it keeps the exact same weight,
 * color and placement a real send control would have, because Nicole's
 * reaction to that weight and placement is the point of this prototype.
 * What makes it inert is simpler and more absolute than a disabled
 * attribute: clicking it calls `handleSend`, which touches only this
 * component's own `acknowledgedIds` state and nothing else in the
 * codebase. There is no import here of any mail client, any `api.ts`
 * function, or `fetch` -- so there is nothing this button COULD send even
 * if its handler were wired up wrong. Clicking it swaps its own label and
 * reveals an inline note making that explicit, rather than silently doing
 * nothing (which would read as broken) or looking like a real send
 * succeeded (which would be the one dangerous failure mode here).
 * RecruiterOutreachPane.test.tsx pins both halves: no outbound call of any
 * kind happens, and the UI never claims a message was sent.
 *
 * EVERY DRAFT IS REVIEWED ON ITS OWN. There is no "send all" or
 * "approve all" control anywhere in this file -- Nicole's decision #3 on
 * the epic, deliberately departing from how the email-import report
 * works, because a sent email cannot be un-sent the way a tracker row can
 * be deleted.
 */

const FIXTURES = RECRUITER_OUTREACH_FIXTURES;

function formatLastContactDate(iso: string): string {
  // Fixed locale, not the viewer's default -- this is fixture copy, not
  // user data, and a fixed format keeps the test assertions and this
  // file's own fixture comments in agreement regardless of where this
  // runs.
  return new Date(`${iso}T00:00:00`).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function SourceBadge({ source }: { source: RecruiterFixture["source"] }) {
  return (
    <span
      data-testid="recruiter-source-badge"
      data-source={source}
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold",
        source === "in_house"
          ? "bg-sky-600/15 text-sky-600"
          : "bg-secondary text-secondary-foreground",
      )}
    >
      {source === "in_house" ? "In-house" : "Agency"}
    </span>
  );
}

function WroteLastBadge({ wroteLast }: { wroteLast: RecruiterFixture["wroteLast"] }) {
  return (
    <span
      data-testid="recruiter-wrote-last-badge"
      data-wrote-last={wroteLast}
      className="inline-flex items-center rounded-full bg-secondary px-2.5 py-0.5 text-xs font-semibold text-secondary-foreground"
    >
      {wroteLast === "them" ? "They wrote last" : "You wrote last"}
    </span>
  );
}

function RecruiterCard({
  recruiter,
  acknowledged,
  onSend,
}: {
  recruiter: RecruiterFixture;
  acknowledged: boolean;
  onSend: () => void;
}) {
  return (
    <div
      data-testid={`recruiter-card-${recruiter.id}`}
      className="flex w-full shrink-0 snap-start flex-col gap-3 overflow-hidden p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-base font-semibold" data-testid="recruiter-name">
            {recruiter.name}
          </p>
          <p className="truncate text-sm text-muted-foreground" data-testid="recruiter-company">
            {recruiter.company}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <SourceBadge source={recruiter.source} />
          <WroteLastBadge wroteLast={recruiter.wroteLast} />
        </div>
      </div>

      {recruiter.possibleScam ? (
        // Flag only, never hide (Nicole's decision #4) -- this still
        // renders beside a fully normal card and draft, not instead of
        // one.
        <div
          data-testid="recruiter-scam-flag"
          className="rounded-md border border-amber-600/40 bg-amber-600/10 p-2.5 text-xs text-amber-600"
        >
          <span className="font-semibold">Possible scam -- still listed, still drafted: </span>
          {recruiter.possibleScam.reason}
        </div>
      ) : null}

      <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-xs uppercase tracking-wide text-muted-foreground">Role discussed</dt>
          <dd data-testid="recruiter-role">{recruiter.roleDiscussed}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wide text-muted-foreground">Last contact</dt>
          <dd data-testid="recruiter-last-contact">
            {formatLastContactDate(recruiter.lastContactDate)}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-xs uppercase tracking-wide text-muted-foreground">How it ended</dt>
          <dd data-testid="recruiter-how-it-ended">{recruiter.howItEnded}</dd>
        </div>
      </dl>

      <div className="flex min-h-0 flex-1 flex-col">
        <p className="mb-1 text-xs uppercase tracking-wide text-muted-foreground">Draft</p>
        <div
          data-testid="recruiter-draft"
          className="max-h-40 flex-1 overflow-y-auto whitespace-pre-wrap rounded-md border bg-muted/40 p-3 text-sm"
        >
          {recruiter.draft}
        </div>
      </div>

      <div className="flex items-center gap-3 border-t pt-3">
        <Button
          type="button"
          variant="default"
          data-testid="recruiter-send-button"
          // No `disabled` attribute on purpose -- see this file's module
          // comment. `onSend` is the ENTIRE handler; it never imports or
          // calls anything that could reach a network.
          onClick={onSend}
        >
          {acknowledged ? "Not sent (prototype)" : "Send"}
        </Button>
        {acknowledged ? (
          <p className="text-xs text-muted-foreground" data-testid="recruiter-send-acknowledgement">
            This is a prototype. Nothing was sent, and no message was written to anyone.
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function RecruiterOutreachPane({ onClose }: { onClose: () => void }) {
  const titleId = useId();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [acknowledgedIds, setAcknowledgedIds] = useState<ReadonlySet<string>>(() => new Set());

  function goTo(nextIndex: number) {
    const clamped = Math.max(0, Math.min(FIXTURES.length - 1, nextIndex));
    setActiveIndex(clamped);
    const panel = scrollRef.current;
    const card = panel?.children[clamped];
    if (card instanceof HTMLElement && typeof card.scrollIntoView === "function") {
      // jsdom (this file's tests) either no-ops this or throws on the
      // options object depending on version -- either way there is
      // nothing to recover from, so swallow it rather than let a test
      // environment quirk crash a real click handler.
      try {
        card.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
      } catch {
        // Intentionally ignored -- see comment above.
      }
    }
  }

  function handleSend(id: string) {
    setAcknowledgedIds((current) => {
      if (current.has(id)) return current;
      const next = new Set(current);
      next.add(id);
      return next;
    });
  }

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: this backdrop's onClick is a mouse-only convenience (click outside the dialog to dismiss); there is no keyboard equivalent to wire up here deliberately -- an earlier version tried an onKeyDown for Escape, but it could never fire in the real DOM (nothing in this pane is focused by default, and there's no document-level listener), so it was removed rather than left as a non-working handler. Keyboard users close via the Close button inside the dialog, which is a real, focusable, tabbable control.
    <div
      data-testid="recruiter-outreach-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.15 }}
        // biome-ignore lint/a11y/useSemanticElements: same reasoning as TailoredResumeDialog's own dialog -- a native <dialog> needs imperative showModal()/close() calls that fit this mount/unmount + click-outside-to-close component poorly.
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="recruiter-outreach-pane"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border bg-card text-card-foreground shadow-lg"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b p-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-lg font-semibold">
              Find and email old recruiters
            </h2>
            <p
              className="mt-0.5 text-xs text-muted-foreground"
              data-testid="recruiter-outreach-fixture-notice"
            >
              Prototype -- these five are made up, not pulled from your real email. Nothing here can
              send anything.
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="close-recruiter-outreach-pane"
            onClick={onClose}
          >
            Close
          </Button>
        </div>

        <div className="flex items-center justify-between gap-2 border-b px-2 py-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="recruiter-outreach-prev"
            onClick={() => goTo(activeIndex - 1)}
            disabled={activeIndex === 0}
          >
            {"‹"} Prev
          </Button>
          <span className="text-xs text-muted-foreground" data-testid="recruiter-outreach-position">
            {activeIndex + 1} of {FIXTURES.length}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="recruiter-outreach-next"
            onClick={() => goTo(activeIndex + 1)}
            disabled={activeIndex === FIXTURES.length - 1}
          >
            Next {"›"}
          </Button>
        </div>

        <div
          ref={scrollRef}
          data-testid="recruiter-outreach-scroll"
          className="flex flex-1 snap-x snap-mandatory overflow-x-auto scroll-smooth"
        >
          {FIXTURES.map((recruiter) => (
            <RecruiterCard
              key={recruiter.id}
              recruiter={recruiter}
              acknowledged={acknowledgedIds.has(recruiter.id)}
              onSend={() => handleSend(recruiter.id)}
            />
          ))}
        </div>
      </motion.div>
    </div>
  );
}
