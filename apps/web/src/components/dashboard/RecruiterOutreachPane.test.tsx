import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RECRUITER_OUTREACH_FIXTURES } from "@/lib/recruiterOutreachFixtures";

import { RecruiterOutreachPane } from "./RecruiterOutreachPane";

/**
 * Ticket faa49d9. The hard constraint this whole file exists to pin: the
 * send button must not be able to send anything, under any click
 * sequence, and the pane must never claim a message went out. Everything
 * else here is the fixture-state coverage the ticket's acceptance
 * criteria ask for.
 */

describe("RecruiterOutreachPane", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // The component imports no network client at all, but this is the
    // runtime half of that guarantee: if anything in this tree ever
    // reaches for `fetch`, this test fails loudly instead of the send
    // button silently going live. Same `vi.stubGlobal("fetch", ...)`
    // convention the rest of apps/web's tests use (see lib/api.test.ts).
    fetchSpy = vi.fn().mockImplementation(() => {
      throw new Error("RecruiterOutreachPane must never call fetch");
    });
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders as a dialog in the real page, not a route change", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    const dialog = screen.getByTestId("recruiter-outreach-pane");
    expect(dialog).toHaveAttribute("role", "dialog");
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(
      screen.getByRole("heading", { name: "Find and email old recruiters" }),
    ).toBeInTheDocument();
  });

  it("says plainly that it is a prototype with invented recruiters", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    expect(screen.getByTestId("recruiter-outreach-fixture-notice")).toHaveTextContent(/prototype/i);
  });

  it("renders every fixture recruiter without any code edit being required", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    for (const recruiter of RECRUITER_OUTREACH_FIXTURES) {
      const card = screen.getByTestId(`recruiter-card-${recruiter.id}`);
      expect(within(card).getByTestId("recruiter-name")).toHaveTextContent(recruiter.name);
      expect(within(card).getByTestId("recruiter-company")).toHaveTextContent(recruiter.company);
      expect(within(card).getByTestId("recruiter-role")).toHaveTextContent(recruiter.roleDiscussed);
      expect(within(card).getByTestId("recruiter-how-it-ended")).toHaveTextContent(
        recruiter.howItEnded,
      );
      expect(within(card).getByTestId("recruiter-draft")).toHaveTextContent(
        recruiter.draft.split("\n")[0] ?? "",
      );
    }
  });

  it("shows both an in-house and an agency recruiter, visibly labelled", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    const inHouseCard = screen.getByTestId("recruiter-card-dana-wertheim");
    expect(within(inHouseCard).getByTestId("recruiter-source-badge")).toHaveTextContent("In-house");

    const agencyCard = screen.getByTestId("recruiter-card-marcus-oyelaran");
    expect(within(agencyCard).getByTestId("recruiter-source-badge")).toHaveTextContent("Agency");
  });

  it("shows one where they wrote last and one where she wrote last, with different draft copy", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    const theyWroteLast = screen.getByTestId("recruiter-card-priya-chandrasekaran");
    expect(within(theyWroteLast).getByTestId("recruiter-wrote-last-badge")).toHaveTextContent(
      "They wrote last",
    );
    const theyWroteLastDraft = within(theyWroteLast).getByTestId("recruiter-draft").textContent;

    const sheWroteLast = screen.getByTestId("recruiter-card-marcus-oyelaran");
    expect(within(sheWroteLast).getByTestId("recruiter-wrote-last-badge")).toHaveTextContent(
      "You wrote last",
    );
    const sheWroteLastDraft = within(sheWroteLast).getByTestId("recruiter-draft").textContent;

    // The point Nicole asked to SEE: a lightly-acknowledge-the-gap note
    // reads differently from a fresh check-in that never mentions being
    // ignored.
    expect(theyWroteLastDraft).not.toEqual(sheWroteLastDraft);
    expect(theyWroteLastDraft?.toLowerCase()).toMatch(/sorry|quiet|follow(ed)? up|let it drop/);
    expect(sheWroteLastDraft?.toLowerCase()).not.toMatch(/sorry|ignored|went quiet on you/);
  });

  it("still lists and drafts a recruiter flagged as a possible scam, rather than hiding them", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    const flagged = screen.getByTestId("recruiter-card-trevor-banks");
    expect(within(flagged).getByTestId("recruiter-scam-flag")).toHaveTextContent(/possible scam/i);
    // Still has a name, a role, and a real draft -- the flag is advisory,
    // not a filter that removes any of this.
    expect(within(flagged).getByTestId("recruiter-name")).toHaveTextContent("Trevor Banks");
    expect(within(flagged).getByTestId("recruiter-draft").textContent?.length ?? 0).toBeGreaterThan(
      0,
    );
    expect(within(flagged).getByTestId("recruiter-send-button")).toBeInTheDocument();
  });

  it("shows name, company, role discussed, how it ended, last contact date, and who wrote last for every recruiter", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    const card = screen.getByTestId("recruiter-card-isabel-ferreira");
    expect(within(card).getByTestId("recruiter-name")).toHaveTextContent("Isabel Ferreira");
    expect(within(card).getByTestId("recruiter-company")).toHaveTextContent(
      "Vantage Workforce Group",
    );
    expect(within(card).getByTestId("recruiter-role")).toHaveTextContent("DevOps Engineer");
    expect(within(card).getByTestId("recruiter-how-it-ended")).toHaveTextContent(
      "filled internally",
    );
    expect(within(card).getByTestId("recruiter-last-contact")).toHaveTextContent("Nov 1, 2026");
    expect(within(card).getByTestId("recruiter-wrote-last-badge")).toHaveTextContent(
      "You wrote last",
    );
  });

  it("the send button cannot send anything -- clicking it never reaches the network and never claims success", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    const card = screen.getByTestId("recruiter-card-priya-chandrasekaran");
    const sendButton = within(card).getByTestId("recruiter-send-button");

    expect(sendButton).not.toBeDisabled();
    expect(sendButton).toHaveTextContent("Send");

    fireEvent.click(sendButton);

    // No network call of any kind, from this click or the render leading
    // up to it.
    expect(fetchSpy).not.toHaveBeenCalled();

    // It is now CLEARLY inert, not silently broken: the label changes and
    // an explicit note appears saying nothing was sent.
    expect(sendButton).toHaveTextContent("Not sent (prototype)");
    expect(within(card).getByTestId("recruiter-send-acknowledgement")).toHaveTextContent(
      /prototype.*nothing was sent/i,
    );

    // Clicking again is still a no-op, not a second "send".
    fireEvent.click(sendButton);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("cannot be wired to a real send: the source has no network path at all (adversarial review fix)", () => {
    // The test above only proves no network call happened DURING this
    // one render-plus-two-clicks -- it says nothing about a future edit.
    // The most likely one (wiring the real send in epic 7cb2f02's child
    // 4, and updating `handleSend` to actually call something) would
    // sail straight through that test with no failure at all, and so
    // would a send hidden behind a confirm step this test never reaches.
    //
    // Same pattern as apps/api/test/email-classifier.test.ts's "cannot be
    // reading real data" test: read the SOURCE and assert it contains no
    // network primitive and no reference to this app's own mail client or
    // Gmail integration. This fails the moment the file GAINS a network
    // path, rather than only when a specific call happens to fire -- which
    // matters here specifically because this epic deliberately sequences
    // the real send last, making this exactly the file an accidental wire-
    // up would land in.
    // FIVE SHAPES THIS LIST DOES NOT CATCH, RECORDED HERE RATHER THAN LOST
    // (ticket `ca53c77`, 2026-12-31). `ApplyBotPresenceControl.test.tsx`
    // copied this instrument for the per-job presence prototype and its
    // `opus` review then DEFEATED the copied list 5 times out of 9 attempts,
    // each a realistic way an inert component goes live without naming any
    // token above: a RELATIVE import of the api client (`../../lib/api`,
    // which `@/lib/api` never matches), an `<img src=...>` beacon,
    // `window.open`, a dynamic `import()`, and a form `action=`. That file
    // was deleted with its subject when Nicole removed the prototype, so
    // this is the only surviving home for the measurement.
    //
    // THE LIST BELOW IS DELIBERATELY NOT EXTENDED HERE -- it belongs to
    // ticket faa49d9 and widening it is that epic's call, not this comment's
    // -- so read the five above as "what a green result here still does not
    // prove", which is the same honest limit the paragraph above states.
    const source = readFileSync(join(import.meta.dirname, "RecruiterOutreachPane.tsx"), "utf8");
    for (const forbidden of ["fetch(", "@/lib/api", "gmail", "Gmail", "node:fs", "node:http"]) {
      expect(source, `RecruiterOutreachPane.tsx references ${forbidden}`).not.toContain(forbidden);
    }
    // Positive control: this assertion would itself fail to mean anything
    // if the import below weren't still present (e.g. the file got
    // emptied or renamed out from under this test).
    expect(source).toContain('from "@/lib/recruiterOutreachFixtures"');
  });

  it("every draft has its own send button -- there is no batch/approve-all control", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    expect(screen.getAllByTestId("recruiter-send-button")).toHaveLength(
      RECRUITER_OUTREACH_FIXTURES.length,
    );
    expect(screen.queryByRole("button", { name: /send all/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /approve all/i })).not.toBeInTheDocument();
  });

  it("sending one recruiter's draft does not affect any other recruiter's send button", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    const sent = screen.getByTestId("recruiter-card-priya-chandrasekaran");
    fireEvent.click(within(sent).getByTestId("recruiter-send-button"));
    expect(within(sent).getByTestId("recruiter-send-button")).toHaveTextContent(
      "Not sent (prototype)",
    );

    const untouched = screen.getByTestId("recruiter-card-marcus-oyelaran");
    expect(within(untouched).getByTestId("recruiter-send-button")).toHaveTextContent("Send");
    expect(
      within(untouched).queryByTestId("recruiter-send-acknowledgement"),
    ).not.toBeInTheDocument();
  });

  it("Prev/Next move through the fixtures and report position, without erroring in a jsdom environment", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    expect(screen.getByTestId("recruiter-outreach-position")).toHaveTextContent(
      `1 of ${RECRUITER_OUTREACH_FIXTURES.length}`,
    );
    expect(screen.getByTestId("recruiter-outreach-prev")).toBeDisabled();

    fireEvent.click(screen.getByTestId("recruiter-outreach-next"));
    expect(screen.getByTestId("recruiter-outreach-position")).toHaveTextContent(
      `2 of ${RECRUITER_OUTREACH_FIXTURES.length}`,
    );
    expect(screen.getByTestId("recruiter-outreach-prev")).not.toBeDisabled();

    fireEvent.click(screen.getByTestId("recruiter-outreach-prev"));
    expect(screen.getByTestId("recruiter-outreach-position")).toHaveTextContent(
      `1 of ${RECRUITER_OUTREACH_FIXTURES.length}`,
    );
  });

  it("Next is disabled on the last recruiter and does not run past the end", () => {
    render(<RecruiterOutreachPane onClose={vi.fn()} />);

    const next = screen.getByTestId("recruiter-outreach-next");
    for (let i = 1; i < RECRUITER_OUTREACH_FIXTURES.length; i += 1) {
      fireEvent.click(next);
    }
    expect(screen.getByTestId("recruiter-outreach-position")).toHaveTextContent(
      `${RECRUITER_OUTREACH_FIXTURES.length} of ${RECRUITER_OUTREACH_FIXTURES.length}`,
    );
    expect(next).toBeDisabled();

    fireEvent.click(next);
    expect(screen.getByTestId("recruiter-outreach-position")).toHaveTextContent(
      `${RECRUITER_OUTREACH_FIXTURES.length} of ${RECRUITER_OUTREACH_FIXTURES.length}`,
    );
  });

  it("closes via the Close button", () => {
    const onClose = vi.fn();
    render(<RecruiterOutreachPane onClose={onClose} />);

    fireEvent.click(screen.getByTestId("close-recruiter-outreach-pane"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes via clicking the backdrop, but not via clicking inside the pane", () => {
    const onClose = vi.fn();
    render(<RecruiterOutreachPane onClose={onClose} />);

    fireEvent.click(screen.getByTestId("recruiter-outreach-pane"));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("recruiter-outreach-backdrop"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // No Escape-to-close test here on purpose (adversarial review, this
  // ticket): an earlier version had an onKeyDown on the backdrop element
  // and a test that fired `keyDown` directly on that element, which
  // passed -- but in the real DOM a backdrop click handler cannot receive
  // a keydown that originates from the keyboard, because nothing inside
  // this pane is focused by default and there is no document-level
  // listener. Measured: opening the pane leaves `document.activeElement`
  // as `<body>`, dispatching Escape on `document`/`body` called `onClose`
  // zero times, and in the real DashboardPage pressing Escape after
  // opening the pane left it open. The ticket never asked for Escape to
  // close this, so the fix is removing the non-working handler and the
  // test that was only ever exercising a synthetic event the real app
  // can't produce, rather than adding a document-level listener for a
  // feature nobody asked for.
});
