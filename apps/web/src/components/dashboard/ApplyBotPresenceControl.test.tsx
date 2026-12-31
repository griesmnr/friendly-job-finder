import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApplyBotPresenceControl } from "./ApplyBotPresenceControl";

/**
 * Ticket ab799e1. The hard constraint this whole file exists to pin, same
 * shape as RecruiterOutreachPane.test.tsx (ticket faa49d9, whose convention
 * this matches rather than invents a second one): the "I'm here, go ahead"
 * button must not be able to do anything outside this component, under any
 * click sequence, and the UI must never claim the press reached ApplyBot,
 * the worker, or storage of any kind.
 */

describe("ApplyBotPresenceControl", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Same convention as RecruiterOutreachPane.test.tsx: the component
    // imports no network client at all, but this is the runtime half of
    // that guarantee -- if anything in this tree ever reaches for
    // `fetch`, this test fails loudly instead of the button silently
    // going live.
    fetchSpy = vi.fn().mockImplementation(() => {
      throw new Error("ApplyBotPresenceControl must never call fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the clearance button for its job, not disabled", () => {
    render(<ApplyBotPresenceControl jobId="job-9" />);

    const button = screen.getByTestId("applybot-presence-button-job-9");
    expect(button).not.toBeDisabled();
    expect(button).toHaveTextContent("I'm here, go ahead");
    expect(screen.queryByTestId("applybot-presence-acknowledgement-job-9")).not.toBeInTheDocument();
  });

  it("pressing it makes no request and mutates nothing outside the component", () => {
    render(<ApplyBotPresenceControl jobId="job-9" />);

    const button = screen.getByTestId("applybot-presence-button-job-9");
    fireEvent.click(button);

    // No network call of any kind, from this click or the render leading
    // up to it.
    expect(fetchSpy).not.toHaveBeenCalled();

    // It is now CLEARLY inert, not silently broken: the label changes and
    // an explicit note appears saying nothing was saved or read by
    // anything outside this component.
    expect(button).toHaveTextContent("Not connected yet (prototype)");
    const note = screen.getByTestId("applybot-presence-acknowledgement-job-9");
    expect(note).toHaveTextContent(/prototype/i);
    expect(note).toHaveTextContent(/nothing was saved/i);

    // Clicking again is still a no-op, not a second "clearance".
    fireEvent.click(button);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(button).toHaveTextContent("Not connected yet (prototype)");
  });

  it("two instances for two different jobs are independent -- pressing one never affects the other", () => {
    render(
      <>
        <ApplyBotPresenceControl jobId="job-a" />
        <ApplyBotPresenceControl jobId="job-b" />
      </>,
    );

    fireEvent.click(screen.getByTestId("applybot-presence-button-job-a"));

    expect(screen.getByTestId("applybot-presence-button-job-a")).toHaveTextContent(
      "Not connected yet (prototype)",
    );
    expect(screen.getByTestId("applybot-presence-button-job-b")).toHaveTextContent(
      "I'm here, go ahead",
    );
    expect(screen.queryByTestId("applybot-presence-acknowledgement-job-b")).not.toBeInTheDocument();
  });

  it("today's source matches none of a known-dangerous-token denylist (regression tripwire, not proof)", () => {
    // NOT a proof that this file cannot be wired to anything real -- a
    // denylist can only catch the shapes it names. The opus review of
    // this ticket defeated an earlier version of this list 5 ways out of
    // 9 attempts, including via this file's own alias (`@/lib/api` never
    // matches the relative path `../../lib/api` the bundler actually
    // resolves it to) and via an `<img src=...>` pixel, neither of which
    // a token list can rule out in general. What this test DOES establish
    // is narrower and real: as of today this file imports only `react`
    // and `Button`, and this test is a tripwire that reddens on the
    // specific known-dangerous shapes below -- a signal to look hard at a
    // future diff, not a guarantee about what that diff could do.
    //
    // Same pattern as RecruiterOutreachPane.tsx's "cannot be wired to a
    // real send" test (ticket faa49d9's adversarial review, applied
    // generally in that ticket's own fix comment to
    // `fetch(|XMLHttpRequest|WebSocket|axios|EventSource|sendBeacon|@/lib/api`,
    // extended here per this ticket's own review for the shapes that
    // list could not catch: a relative-path api import, an `<img src>`
    // beacon, `window.open`, a dynamic `import()`, and a form `action=`).
    const source = readFileSync(join(import.meta.dirname, "ApplyBotPresenceControl.tsx"), "utf8");
    for (const forbidden of [
      "fetch(",
      "XMLHttpRequest",
      "WebSocket",
      "axios",
      "EventSource",
      "sendBeacon",
      "lib/api",
      "node:fs",
      "node:http",
      "userPresence",
      "AUTOMATE_ALLOWLIST",
      "applybot_jobs",
      "submit_attempted_at",
      "Image",
      "src=",
      ".src",
      "window.open",
      "import(",
      "action=",
      "navigator",
      // Added by the opus RE-review of ab799e1, each measured to kill a
      // realistic mutant this list previously let through. These are
      // STORAGE and NAVIGATION rather than network, which is the category
      // the first list missed entirely: localStorage persisting the press
      // (which ticket 6dbe783 edits this component next and might plausibly
      // reach for -- and which this ticket's scope forbids outright),
      // `document.location.href =` as the assignment form that `window.open`
      // does not cover, and a cookie, which travels to the server on any
      // same-origin request.
      "localStorage",
      "sessionStorage",
      "indexedDB",
      "document.cookie",
      "location",
    ]) {
      expect(source, `ApplyBotPresenceControl.tsx references ${forbidden}`).not.toContain(
        forbidden,
      );
    }
    // Positive control: this assertion would itself fail to mean nothing
    // if the import below weren't still present (e.g. the file got
    // emptied or renamed out from under this test).
    expect(source).toContain('from "@/components/ui/button"');
  });
});
