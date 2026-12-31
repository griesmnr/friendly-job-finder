import { useState } from "react";

import { Button } from "@/components/ui/button";

/**
 * Ticket `ab799e1` (child of `8452607`, Nicole's decision). The per-job
 * "I'm here, go ahead" clearance -- rendered on her REAL paused ApplyBot
 * jobs in `ApplyBotNeedsInputSection`, not a demo page (she has said once
 * already that a separate page or section destroys the signal).
 *
 * `8452607` records her choice: an explicit, per-job press is the ONLY
 * thing that may ever let ApplyBot submit on her behalf -- no inferred
 * presence, no time box, no standing opt-in. But the storage column, the
 * worker's read of it, and the policy flip that would make any of this
 * real are all deliberately UNBUILT. This ticket exists only to let her
 * feel the cadence of "one press per job" before any of that is built --
 * see `8452607`'s "friction is the one property that cannot be judged from
 * a description" reasoning.
 *
 * AS OF TODAY, THIS FILE IMPORTS ONLY `react` AND `Button` -- no app API
 * client, no network fetch, no browser request object, no streaming-socket
 * connection, no third-party HTTP client, no server-sent-events source.
 * `ApplyBotPresenceControl.test.tsx` pins that with a source-text scan
 * against a list of known-dangerous tokens, the same way
 * `RecruiterOutreachPane.test.tsx` pins its send button (ticket `faa49d9`,
 * whose convention this matches rather than invents a second one). **That
 * scan is a regression tripwire, not a proof**: a denylist can only catch
 * the shapes it names, and this ticket's own review defeated an earlier
 * version of it (a relative import of the api client under a name the
 * list didn't match, an image-beacon pixel, opening a new browser window,
 * and a runtime module load) -- see the test file for the current list and
 * why each entry is there. `jobId` is accepted only so each button's
 * `data-testid` can
 * name which job it belongs to -- it is never read, sent, or stored
 * anywhere; the visible copy does not name the job. Clicking the button
 * touches
 * ONLY this component's own `useState`, which is why rendering one
 * instance per job (keyed by `job.jobId` at the call site) is enough to
 * keep every job's clearance independent: there is no shared Set, no
 * context, and nothing written outside this function's own closure. The
 * runtime `fetch` spy in the test file catches what actually fires during
 * a render-plus-click; the UI never claims the press was read by anything
 * outside the browser tab it happened in.
 *
 * NOT DISABLED, ON PURPOSE. A `disabled` button reads as broken or not-yet-
 * available; this button has the exact weight, color and placement a real
 * clearance control would have, because her reaction to that weight and
 * placement is the whole point of this prototype (`8452607`'s own
 * reasoning, echoed in this ticket). What makes it safe is not `disabled`
 * -- it is that there is nothing behind it to reach.
 *
 * NO STORAGE, NO EXPIRY. Pressing it flips local state for the lifetime of
 * this component instance and nothing else -- it does not survive a page
 * reload, a re-fetch that remounts the job list, or even React re-mounting
 * this one component for any other reason, because there is no `useEffect`
 * writing it anywhere and no prop carrying it back in. Whether a real
 * clearance should go stale after some time is Nicole's own next question
 * on `8452607`, deliberately not answered or even asked here -- there is
 * nothing here that COULD go stale, because nothing here is ever read by
 * anything but this one render.
 */
export function ApplyBotPresenceControl({ jobId }: { jobId: string }) {
  const [cleared, setCleared] = useState(false);

  return (
    <div
      data-testid={`applybot-presence-control-${jobId}`}
      className="flex flex-col gap-1.5 rounded-md border border-dashed border-border bg-muted/30 px-3 py-2"
    >
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Before ApplyBot may submit this job, it needs you to say so -- one press, this job only.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid={`applybot-presence-button-${jobId}`}
          // No `disabled` attribute -- see this file's module comment.
          // This handler touches ONLY this component's own state; it
          // never imports or calls anything that could reach a network,
          // a worker, or storage of any kind.
          onClick={() => setCleared(true)}
        >
          {cleared ? "Not connected yet (prototype)" : "I'm here, go ahead"}
        </Button>
      </div>
      {cleared ? (
        <p
          className="text-xs text-muted-foreground"
          data-testid={`applybot-presence-acknowledgement-${jobId}`}
        >
          This is a prototype. Nothing was saved, and ApplyBot was not told anything -- there is no
          presence signal yet for it to read.
        </p>
      ) : null}
    </div>
  );
}
