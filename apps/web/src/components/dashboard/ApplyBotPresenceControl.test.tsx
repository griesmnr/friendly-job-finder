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
    expect(
      screen.queryByTestId("applybot-presence-acknowledgement-job-b"),
    ).not.toBeInTheDocument();
  });

  it("cannot be wired to anything real: the source has no network path, no api import, and no reference to userPresence/the allowlist/worker internals", () => {
    // Same pattern as RecruiterOutreachPane.tsx's "cannot be wired to a
    // real send" test (ticket faa49d9's adversarial review, applied
    // generally in that ticket's own fix comment to
    // `fetch(|XMLHttpRequest|WebSocket|axios|EventSource|sendBeacon|@/lib/api`).
    // This fails the moment the file GAINS a network path or starts
    // reaching toward the real presence design (8452607), rather than
    // only when a specific call happens to fire during one test's clicks.
    const source = readFileSync(join(import.meta.dirname, "ApplyBotPresenceControl.tsx"), "utf8");
    for (const forbidden of [
      "fetch(",
      "XMLHttpRequest",
      "WebSocket",
      "axios",
      "EventSource",
      "sendBeacon",
      "@/lib/api",
      "node:http",
      "userPresence",
      "AUTOMATE_ALLOWLIST",
      "applybot_jobs",
      "submit_attempted_at",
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
