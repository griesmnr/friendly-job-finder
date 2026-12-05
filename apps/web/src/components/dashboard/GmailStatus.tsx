import { useState } from "react";

import { Button } from "@/components/ui/button";
import { type SessionGmail, disconnectGmail, googleSignInUrl } from "@/lib/api";

interface GmailStatusProps {
  /** GET /auth/session's `gmail` field -- see api.ts's SessionGmail doc comment. */
  gmail: SessionGmail;
  /**
   * Called once a disconnect call actually completes successfully (either
   * `revokedAtGoogle` outcome) so the parent can update the `gmail` it
   * passes back down here -- this component has no state of its own for
   * "are we connected", only for the disconnect action's own in-flight/
   * error/outcome status.
   */
  onDisconnected: () => void;
}

type DisconnectState =
  | { phase: "idle" }
  | { phase: "disconnecting" }
  | { phase: "done"; revokedAtGoogle: boolean }
  | { phase: "failed" };

/**
 * Ticket 3f76583: the entry point for the disconnect/reconnect flow ticket
 * 3036c3d built a backend for but never wired to any UI. Originally placed
 * inline near the dashboard's greeting/header, but ticket 3e9fd91 moved it
 * to its own Settings page (see SettingsPage.tsx) -- Nicole didn't want
 * that control so visible on the dashboard itself. It's reached from the
 * dashboard via a "Settings" nav link (see DashboardPage.tsx) rather than
 * rendering here directly.
 *
 * Three states, driven by `gmail` (not by anything this component fetches
 * itself):
 *
 *  1. `connected && readonlyGranted` -- the healthy case. Shows a
 *     Disconnect button that calls the existing disconnectGmail().
 *  2. `connected && !readonlyGranted` -- partial consent: the user signed
 *     in but unticked Gmail access on Google's consent screen. Invites
 *     them to (re)grant it via the same /auth/google flow sign-in uses
 *     (Google re-prompts for consent; it does not require signing out
 *     first).
 *  3. `!connected` -- disconnected, either from a user action just taken
 *     in this component or from some earlier session. Invites reconnect
 *     the same way as (2).
 *
 * Deliberately does NOT sign the user out on disconnect, matching the PM
 * decision recorded on both tickets: the user's data lives in this app's
 * Postgres, not Google, so ending the session over a revoked permission
 * would be punitive for no reason. "Disconnected" here only ever means
 * "tracking is paused until you reconnect."
 *
 * The `revokedAtGoogle: false` case is reported honestly rather than as a
 * clean disconnect -- see disconnectGmail()'s doc comment in api.ts and
 * apps/api/src/auth/routes.ts's POST /auth/google/disconnect for why that
 * can happen (Google not reachable, or already-undecryptable stored
 * tokens): the user's local record of the grant is gone either way, but
 * Google itself was not told, so this links out to
 * https://myaccount.google.com/permissions so they can finish the job
 * themselves rather than being told everything is clean when it might not
 * be.
 */
export function GmailStatus({ gmail, onDisconnected }: GmailStatusProps) {
  const [disconnect, setDisconnect] = useState<DisconnectState>({ phase: "idle" });

  async function handleDisconnect() {
    setDisconnect({ phase: "disconnecting" });
    const result = await disconnectGmail();
    if (!result.ok) {
      setDisconnect({ phase: "failed" });
      return;
    }
    setDisconnect({ phase: "done", revokedAtGoogle: result.revokedAtGoogle });
    onDisconnected();
  }

  if (!gmail.connected) {
    // `disconnect.phase === "done"` here means the user just disconnected
    // in this component and the parent has already reflected that back
    // down as `gmail.connected === false` -- that's the only time the
    // revokedAtGoogle-specific copy is relevant. A dashboard load that
    // starts out already disconnected (nothing clicked this session) must
    // not claim anything about what Google did or didn't confirm just now.
    const showIncompleteRevoke = disconnect.phase === "done" && !disconnect.revokedAtGoogle;

    return (
      <div
        data-testid="gmail-status"
        className="flex flex-col items-end gap-1 text-right text-sm text-muted-foreground"
      >
        {showIncompleteRevoke ? (
          <p data-testid="gmail-disconnect-incomplete" className="max-w-xs">
            Gmail is disconnected here, but we couldn't confirm Google revoked access. To finish,
            remove it yourself at{" "}
            <a
              href="https://myaccount.google.com/permissions"
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              myaccount.google.com/permissions
            </a>
            .
          </p>
        ) : (
          <p data-testid="gmail-disconnected">
            Gmail isn't connected. Tracking is paused until you reconnect.
          </p>
        )}
        <a
          href={googleSignInUrl()}
          data-testid="gmail-reconnect-link"
          className="font-medium underline-offset-4 hover:text-foreground hover:underline"
        >
          Reconnect Gmail
        </a>
      </div>
    );
  }

  if (!gmail.readonlyGranted) {
    return (
      <div
        data-testid="gmail-status"
        className="flex flex-col items-end gap-1 text-right text-sm text-muted-foreground"
      >
        <p data-testid="gmail-readonly-missing" className="max-w-xs">
          Gmail is connected, but we don't have permission to read it, so tracking is paused.
        </p>
        <a
          href={googleSignInUrl()}
          data-testid="gmail-grant-link"
          className="font-medium underline-offset-4 hover:text-foreground hover:underline"
        >
          Grant Gmail access
        </a>
      </div>
    );
  }

  return (
    <div
      data-testid="gmail-status"
      className="flex flex-col items-end gap-1 text-right text-sm text-muted-foreground"
    >
      <p data-testid="gmail-connected">Gmail connected -- tracking is active.</p>
      <Button
        variant="outline"
        size="sm"
        onClick={handleDisconnect}
        disabled={disconnect.phase === "disconnecting"}
        data-testid="gmail-disconnect-button"
      >
        {disconnect.phase === "disconnecting" ? "Disconnecting..." : "Disconnect Gmail"}
      </Button>
      {disconnect.phase === "failed" && (
        <p data-testid="gmail-disconnect-error" className="text-destructive">
          Couldn't disconnect Gmail. Try again.
        </p>
      )}
    </div>
  );
}
